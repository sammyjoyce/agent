import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID, type Tx } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { actionCard, ActionEngine, ActionNotSent, INTERRUPTED, type ActionAdapter, type EffectContext, type EffectOutcome } from "../src/actions/engine.js";
import { ActionLedger, type LedgerRecord, type NoticeRef } from "../src/actions/ledger.js";
import type { ActionCardState } from "../src/generated/ActionCardState.js";
import { UserNoticeEntry } from "../src/transcript.js";

/** What the invented action does when it runs: finish, fail, prove it did nothing, or find its target decided the other way. */
type Args = { name: string; immediate?: boolean; effect?: "done" | "error" | "not_sent" | "declined_elsewhere" | "hang" | "undoable";
  decline?: "declined" | "went_ahead" | "not_sent" | "hang" };

/**
 * An adapter for an invented action. It counts every effect it performs, so
 * a test can tell an effect that ran from one that was refused before it
 * could. `hold` keeps an effect running until the test lets it go.
 */
function inventedAdapter(verbs: { go: "approve" | "confirm"; stop: "deny" | "cancel" }) {
  const effects: { name: string; kind: "execute" | "decline" | "undo"; origin: string }[] = [];
  const gates: (() => void)[] = [];
  const held = () => new Promise<void>((resolve) => { gates.push(resolve); });
  const adapter: ActionAdapter<Args> = {
    kind: "humanlayer_approval",
    verbs,
    describe: (args) => ({ title: `Invented ${args.name}`, summary: `Does ${args.name}`, host: "desk",
      ...(args.name.startsWith("risky") ? { voice_refusal: "Decide this one on a screen." } : {}) }),
    policy: (args) => args.immediate === true ? "immediate" : "confirm",
    detail: (args) => `invented: ${args.name}`,
    refusal: (args, decision, origin) => origin === "carplay" && decision === verbs.go && args.name.startsWith("risky") ? "Decide this one on a screen." : undefined,
    async execute(args, context: EffectContext): Promise<EffectOutcome> {
      effects.push({ name: args.name, kind: "execute", origin: context.origin });
      switch (args.effect ?? "done") {
        case "error": throw new Error("The invented service did not answer");
        case "not_sent": throw new ActionNotSent("The invented service refused the request outright");
        case "declined_elsewhere": return { state: "cancelled", delivery: "Declined elsewhere first" };
        case "hang": await held(); return { delivery: "Done late" };
        case "undoable": return { delivery: "Saved", receipt: { saved: args.name }, reversal: { type: "undo", label: "Delete it" } };
        default: return { delivery: `Done from ${context.device}` };
      }
    },
    async decline(args, context) {
      effects.push({ name: args.name, kind: "decline", origin: context.origin });
      switch (args.decline ?? "declined") {
        case "went_ahead": return { state: "completed", delivery: "It went ahead elsewhere first" };
        case "not_sent": throw new ActionNotSent("The invented service refused the decline");
        case "hang": await held(); return { delivery: "Declined late" };
        default: return { delivery: `Declined from ${context.device}` };
      }
    },
    async undo(args, receipt, context) {
      effects.push({ name: String(receipt?.saved ?? args.name), kind: "undo", origin: context.origin });
    },
  };
  return { adapter, effects, release: () => { for (const gate of gates.splice(0)) gate(); } };
}

async function fixture(t: TestContext, verbs: { go: "approve" | "confirm"; stop: "deny" | "cancel" } = { go: "confirm", stop: "cancel" }) {
  const directory = await mkdtemp(join(tmpdir(), "agent-action-engine-"));
  const invented = inventedAdapter(verbs);
  let open: { session: Harness; engine: ActionEngine; changes: LedgerRecord[] } | undefined;
  const stop = async () => { if (open !== undefined) { await open.session.close(BACKGROUND_CONTEXT); open = undefined; } };
  const start = async () => {
    await stop();
    const session = await Harness.open(await SqliteStorage.open(await openNodeSqliteDatabase(join(directory, "session.sqlite"))),
      { models: createModels(), registry: createRegistry(), identity: { attribution: null } }, BACKGROUND_CONTEXT);
    await session.root(BACKGROUND_CONTEXT);
    const engine = new ActionEngine(new ActionLedger(session));
    engine.register(invented.adapter);
    const changes: LedgerRecord[] = [];
    engine.watch((record) => changes.push(record));
    open = { session, engine, changes };
    return open;
  };
  t.after(async () => { invented.release(); await stop(); await rm(directory, { recursive: true, force: true }); });
  return { ...invented, start, stop };
}

/** A notice in Main that names its card, as the HumanLayer bridge writes one. */
function publish(name: string) {
  return async (tx: Tx, auditId: string): Promise<NoticeRef> => {
    const entry = await tx.appendEntry(UserNoticeEntry, ROOT_CONVERSATION_ID, { data: { task_id: null, source_conversation_id: "invented",
      source_entry_id: `invented:${name}`, text: `Invented ${name} waits on you`, audit_id: auditId } });
    return { entry_id: entry.id, conversation_id: ROOT_CONVERSATION_ID.toString() };
  };
}
const tap = { kind: "tap" } as const;
const states = (changes: readonly LedgerRecord[], auditId: string) =>
  changes.filter((record) => record.audit_id === auditId).map((record) => [record.action?.state, record.action?.revision] as [ActionCardState | undefined, number | undefined]);

test("a proposal waits paused with its notice, once per key, and a tap runs it: paused -> executing -> completed, one revision each", async (t) => {
  const { start, effects } = await fixture(t);
  const { session, engine, changes } = await start();
  const proposed = await engine.propose("humanlayer_approval", { name: "a" }, { key: "invented:a", publish: publish("a") });
  assert.equal(proposed.opened, true);
  const auditId = proposed.record.audit_id;
  assert.match(auditId, /^aud_[0-9a-f]{32}$/);
  assert.deepEqual(actionCard(proposed.record), { audit_id: auditId, revision: 1, action_kind: "humanlayer_approval", state: "paused", title: "Invented a",
    summary: "Does a", host: "desk", reversal: { type: "no_undo" }, decisions: ["confirm", "cancel"] });
  const again = await engine.propose("humanlayer_approval", { name: "a" }, { key: "invented:a", publish: publish("a") });
  assert.deepEqual([again.opened, again.record.audit_id], [false, auditId], "Proposing a key again changes nothing");
  const root = await session.root(BACKGROUND_CONTEXT);
  const notices = (await root.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items.filter((entry) => UserNoticeEntry.is(entry));
  assert.equal(notices.length, 1, "One notice per key");
  assert.equal(notices[0]?.id, proposed.record.notice?.entry_id);

  const resolved = await engine.resolve(auditId, "confirm", { origin: "ios", confirmation: tap });
  assert.equal(resolved.status, "resolved", JSON.stringify(resolved));
  assert.deepEqual(actionCard(resolved.status === "resolved" ? resolved.record : proposed.record), { audit_id: auditId, revision: 3,
    action_kind: "humanlayer_approval", state: "completed", title: "Invented a", summary: "Does a", host: "desk",
    delivery_status: "Done from the iPhone or iPad app", reversal: { type: "no_undo" }, decisions: [] });
  assert.deepEqual(states(changes, auditId), [["paused", 1], ["executing", 2], ["completed", 3]], "Watchers hear each change once, after it commits");
  assert.deepEqual(effects, [{ name: "a", kind: "execute", origin: "ios" }]);
  const record = await engine.ledger.action(auditId);
  assert.deepEqual(record?.acts.map(({ action, origin, device, conversation_id, call_id, detail }) => ({ action, origin, device, conversation_id, call_id, detail })),
    [{ action: "confirm", origin: "ios", device: "the iPhone or iPad app", conversation_id: ROOT_CONVERSATION_ID.toString(), call_id: "tap", detail: "invented: a" }]);

  const twice = await engine.resolve(auditId, "confirm", { origin: "ios", confirmation: tap });
  assert.deepEqual([twice.status, twice.status === "refused" ? twice.refusal : undefined], ["refused", "not_allowed"]);
  assert.equal(effects.length, 1, "A settled card runs nothing again");
});

test("a decision without a person, of the wrong kind, from a turn that never saw the card, or refused by voice changes nothing", async (t) => {
  const { start, effects } = await fixture(t);
  const { engine } = await start();
  const { record } = await engine.propose("humanlayer_approval", { name: "risky-b" }, { key: "invented:b", publish: publish("b") });
  const refusal = async (decision: "confirm" | "cancel" | "approve" | "undo", decider: Parameters<ActionEngine["resolve"]>[2]) => {
    const result = await engine.resolve(record.audit_id, decision, decider);
    assert.equal(result.status, "refused", JSON.stringify(result));
    return result.status === "refused" ? result.refusal : undefined;
  };
  assert.equal(await refusal("confirm", { origin: null, confirmation: tap }), "not_human", "No origin is no one");
  assert.equal(await refusal("approve", { origin: "ios", confirmation: tap }), "not_allowed", "This card takes confirm or cancel");
  assert.equal(await refusal("undo", { origin: "ios", confirmation: tap }), "not_allowed");
  const notice = record.notice?.entry_id ?? 0;
  assert.equal(await refusal("confirm", { origin: "ios", confirmation: { kind: "turn", input_entry_id: notice, conversation_id: "1", call_id: "call_x" } }), "not_shown",
    "A message that did not follow the notice cannot decide it");
  assert.equal(await refusal("confirm", { origin: "carplay", confirmation: { kind: "turn", input_entry_id: notice + 1, conversation_id: "1", call_id: "call_y" } }), "voice");
  assert.equal(await refusal("confirm", { origin: "carplay", confirmation: tap }), "voice", "The adapter's voice rule holds for any confirmation");
  assert.equal(effects.length, 0);
  assert.equal((await engine.ledger.action(record.audit_id))?.action?.state, "paused");

  // A driver may still stop it, and a later message of the user's may decide it.
  const declined = await engine.resolve(record.audit_id, "cancel", { origin: "carplay", confirmation: { kind: "turn", input_entry_id: notice + 1, conversation_id: "1", call_id: "call_z" } });
  assert.equal(declined.status === "resolved" ? declined.record.action?.state : declined.status, "cancelled");
  assert.equal(declined.status === "resolved" ? declined.record.action?.delivery_status : undefined, "Declined from CarPlay");
});

test("stop declines, and a decline that finds it went ahead ends completed; a decline that was not sent leaves it waiting", async (t) => {
  const { start, effects } = await fixture(t, { go: "approve", stop: "deny" });
  const { engine, changes } = await start();
  const one = (await engine.propose("humanlayer_approval", { name: "c" }, { key: "invented:c", publish: publish("c") })).record.audit_id;
  const denied = await engine.resolve(one, "deny", { origin: "cli", confirmation: tap, note: "Not now" });
  assert.deepEqual(states(changes, one), [["paused", 1], ["cancelled", 2]], "A stop goes straight from paused to cancelled");
  assert.equal(denied.status === "resolved" ? denied.record.action?.delivery_status : undefined, "Declined from the beep-boop command line");

  const two = (await engine.propose("humanlayer_approval", { name: "d", decline: "went_ahead" }, { key: "invented:d", publish: publish("d") })).record.audit_id;
  const late = await engine.resolve(two, "deny", { origin: "ios", confirmation: tap });
  assert.deepEqual(states(changes, two), [["paused", 1], ["completed", 2]]);
  assert.equal(late.status === "resolved" ? late.record.action?.delivery_status : undefined, "It went ahead elsewhere first");

  const three = (await engine.propose("humanlayer_approval", { name: "e", decline: "not_sent" }, { key: "invented:e", publish: publish("e") })).record.audit_id;
  const unsent = await engine.resolve(three, "deny", { origin: "ios", confirmation: tap });
  assert.deepEqual([unsent.status, unsent.status === "refused" ? unsent.refusal : undefined], ["refused", "not_sent"]);
  assert.equal((await engine.ledger.action(three))?.action?.state, "paused", "Nothing changed, so it waits");
  assert.deepEqual(effects.map((effect) => `${effect.kind} ${effect.name}`), ["decline c", "decline d", "decline e"]);
});

test("go ends failed when the outcome is unknown, paused again when nothing was sent, and cancelled when its target was declined first", async (t) => {
  const { start, effects } = await fixture(t);
  const { engine, changes } = await start();
  const propose = async (name: string, effect: Args["effect"]) =>
    (await engine.propose("humanlayer_approval", { name, ...(effect === undefined ? {} : { effect }) }, { key: `invented:${name}`, publish: publish(name) })).record.audit_id;

  const unknown = await propose("f", "error");
  const failed = await engine.resolve(unknown, "confirm", { origin: "ios", confirmation: tap });
  assert.deepEqual(states(changes, unknown), [["paused", 1], ["executing", 2], ["failed", 3]]);
  const failedCard = failed.status === "resolved" ? actionCard(failed.record) : undefined;
  assert.deepEqual([failedCard?.state, failedCard?.delivery_status, failedCard?.decisions], ["failed", "The invented service did not answer", []]);

  const unsent = await propose("g", "not_sent");
  const back = await engine.resolve(unsent, "confirm", { origin: "ios", confirmation: tap });
  assert.deepEqual([back.status, back.status === "refused" ? back.refusal : undefined], ["refused", "not_sent"]);
  assert.deepEqual(states(changes, unsent), [["paused", 1], ["executing", 2], ["paused", 3]], "Proven unsent, it waits for a decision again");
  assert.deepEqual(actionCard((await engine.ledger.action(unsent))!)?.decisions, ["confirm", "cancel"]);

  const elsewhere = await propose("h", "declined_elsewhere");
  await engine.resolve(elsewhere, "confirm", { origin: "ios", confirmation: tap });
  assert.deepEqual(states(changes, elsewhere), [["paused", 1], ["executing", 2], ["cancelled", 3]]);
  assert.equal(effects.length, 3);

  // A failed card waits on its target to say what happened, and nothing repeats its effect meanwhile.
  const unsettled = async () => new Set((await engine.ledger.openActions()).map((record) => record.audit_id));
  assert.deepEqual(await unsettled(), new Set([unknown, unsent]), "A failed card stays unsettled, as a waiting one does");
  assert.equal(await engine.reconcile(unsent, { state: "paused", delivery: "x" }).then((record) => record?.action?.revision), 3,
    "Only a failed card reconciles");
  const reopened = await engine.reconcile(unknown, { state: "paused", delivery: "The service still waits on you" });
  assert.deepEqual(states(changes, unknown), [["paused", 1], ["executing", 2], ["failed", 3], ["paused", 4]]);
  assert.deepEqual([reopened?.action?.delivery_status, reopened?.action?.error, actionCard(reopened!)?.decisions],
    ["The service still waits on you", undefined, ["confirm", "cancel"]], "The target says it never happened, so it waits again");
  assert.equal(effects.length, 3, "Reconciling runs nothing");
  const failedAgain = await propose("i", "error");
  await engine.resolve(failedAgain, "confirm", { origin: "ios", confirmation: tap });
  const matched = await engine.reconcile(failedAgain, { state: "completed", delivery: "Done after all" });
  assert.deepEqual([matched?.action?.state, matched?.action?.delivery_status, matched?.action?.revision], ["completed", "Done after all", 4]);
  assert.deepEqual(await unsettled(), new Set([unknown, unsent]), "A card that ended leaves the unsettled set");
});

test("an immediate action runs on proposal; a reversible one is undone once; a waiting one settles from outside, and nothing settles a decided one", async (t) => {
  const { start, effects } = await fixture(t);
  const { engine, changes } = await start();
  const saved = await engine.propose("humanlayer_approval", { name: "draft", immediate: true, effect: "undoable" }, { key: "invented:draft", publish: publish("draft"), origin: "siri" });
  const draft = saved.record.audit_id;
  assert.deepEqual(states(changes, draft), [["executing", 1], ["completed", 2]], "Immediate: proposed executing, then completed");
  assert.deepEqual(actionCard(saved.record)?.decisions, ["undo"]);
  assert.deepEqual(actionCard(saved.record)?.reversal, { type: "undo", label: "Delete it" });
  const undone = await engine.resolve(draft, "undo", { origin: "ios", confirmation: tap });
  assert.equal(undone.status === "resolved" ? undone.record.action?.state : undone.status, "undone");
  assert.deepEqual(effects.map((effect) => `${effect.kind} ${effect.name} ${effect.origin}`), ["execute draft siri", "undo draft ios"]);
  assert.equal((await engine.resolve(draft, "undo", { origin: "ios", confirmation: tap })).status, "refused", "Undone once");

  const waiting = (await engine.propose("humanlayer_approval", { name: "i" }, { key: "invented:i", publish: publish("i") })).record.audit_id;
  const settled = await engine.settle(waiting, { state: "completed", delivery: "Approved elsewhere" });
  assert.deepEqual([settled?.action?.state, settled?.action?.delivery_status, settled?.action?.revision], ["completed", "Approved elsewhere", 2]);
  const again = await engine.settle(waiting, { state: "cancelled", delivery: "Denied elsewhere" });
  assert.deepEqual([again?.action?.state, again?.action?.revision], ["completed", 2], "A settled card does not settle twice");
  assert.equal((await engine.resolve(waiting, "confirm", { origin: "ios", confirmation: tap })).status, "refused");
});

test("one decision at a time: a second while the first runs is refused, a card does not settle under it, and a start fails what it finds executing", async (t) => {
  const { start, stop, effects, release } = await fixture(t);
  let { engine } = await start();
  // While a decline is under way the card still reads paused, so the lock is what refuses a second decision.
  const declining = (await engine.propose("humanlayer_approval", { name: "late", decline: "hang" }, { key: "invented:late", publish: publish("late") })).record.audit_id;
  const decline = engine.resolve(declining, "cancel", { origin: "ios", confirmation: tap });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const raced = await engine.resolve(declining, "confirm", { origin: "cli", confirmation: tap });
  assert.equal(raced.status === "refused" ? raced.refusal : raced.status, "busy");
  assert.equal(await engine.settle(declining, { state: "completed", delivery: "Approved elsewhere" }), undefined, "A decision under way owns the card");
  release();
  const declined = await decline;
  assert.deepEqual(declined.status === "resolved" ? [declined.record.action?.state, declined.record.action?.delivery_status] : [], ["cancelled", "Declined late"]);

  const auditId = (await engine.propose("humanlayer_approval", { name: "slow", effect: "hang" }, { key: "invented:slow", publish: publish("slow") })).record.audit_id;
  const first = engine.resolve(auditId, "confirm", { origin: "ios", confirmation: tap });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await engine.ledger.action(auditId))?.action?.state, "executing");
  const second = await engine.resolve(auditId, "cancel", { origin: "cli", confirmation: tap });
  assert.equal(second.status === "refused" ? second.refusal : second.status, "not_allowed", "An executing card takes no decision");
  assert.equal(await engine.settle(auditId, { state: "cancelled", delivery: "Denied elsewhere" }), undefined, "A decision under way owns the card");

  // The coordinator stops mid-effect. The next start cannot know whether the effect happened, so the card fails and nothing runs again.
  await stop();
  release();
  await first.catch(() => undefined);
  ({ engine } = await start());
  const failed = await engine.recover();
  assert.equal(failed, 1);
  const record = await engine.ledger.action(auditId);
  assert.deepEqual([record?.action?.state, record?.action?.error, actionCard(record!)?.delivery_status], ["failed", INTERRUPTED, INTERRUPTED]);
  assert.equal(await engine.recover(), 0, "Recovery is once");
  assert.equal(effects.filter((effect) => effect.name === "slow").length, 1, "The effect is never repeated");
  assert.deepEqual((await engine.ledger.openActions()).map((open) => [open.audit_id, open.action?.state]), [[auditId, "failed"]],
    "The interrupted card waits on its target to say what happened");
});
