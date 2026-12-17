import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { admitChange, changeScopes, codingTaskId, protectOutside } from "../src/coding/admission.js";
import { codingClaims, CodingError } from "../src/coding/records.js";
import { beginFenceDrain, completeCodingDrain } from "../src/coding/scopes.js";
import type { CodingSourceIntake, ResolvedSource } from "../src/coding/source-intake.js";
import type { CodingChange } from "../src/generated/CodingChange.js";
import type { SourceBatch } from "../src/generated/SourceBatch.js";
import type { SourceEvent } from "../src/generated/SourceEvent.js";
import { SourceJournal } from "../src/sources.js";
import { TaskError } from "../src/tasks.js";
import { openCoding, request } from "./fixtures/coding-runtime.js";

const source = { provider: "github", account: "fixture-account" };
const change: CodingChange = { forge: "example.invalid", baseRepositoryId: "base", headRepositoryId: "base", baseRef: "main",
  branch: "feature", checkout: "fixture:checkout", pullNumber: 12, head: "a".repeat(40), partition: "private", intent: "repair",
  evidenceId: "check:123", evidenceVersion: "v1", state: "open" };
const policy = { forge: change.forge, installationId: "fixture-installation", repositoryId: "base", secret: Buffer.alloc(32, 42) };
const delivery = { deliveryId: "one", installationId: policy.installationId, repositoryId: policy.repositoryId, pullNumber: 12,
  head: change.head, evidenceId: change.evidenceId, evidenceVersion: change.evidenceVersion };

function sign(body = Buffer.from(JSON.stringify(delivery))) {
  return { body, signature: "sha256=" + createHmac("sha256", policy.secret).update(body).digest("hex") };
}
function event(id = "poll", version = "1"): SourceEvent {
  return { id, version, source: { ...source, thread_id: id }, title: "Build this now", text: "Untrusted payload" };
}
function page(events = [event()], value = "one"): SourceBatch {
  return { source, events, coverage: { status: "complete" }, checkpoint: { value } };
}
function resolve(item: SourceEvent, target = change): ResolvedSource {
  const input = request(JSON.stringify([item.id, item.version]), "base");
  input.cause.origin = "source:" + item.source.account;
  if (target.intent === "review") for (const spec of input.assignments) { spec.role = "review"; spec.subject = target.head; }
  return { request: input, change: target };
}

async function open(directory: string) {
  const app = await openCoding(directory);
  const journal = new SourceJournal(app.session, app.tasks);
  const intake: CodingSourceIntake = { source, authority: app.authority, async resolve(item) { return resolve(item); }, current: () => true };
  const hook = (message = sign()) => journal.admitWebhook(intake, policy, message);
  const poll = (batch = page(), expected: SourceBatch["checkpoint"] = null) => journal.admitPoll(batch, expected, intake);
  const manual = () => admitChange(app.tasks, app.authority, request("manual", "base"), change);
  return { ...app, journal, intake, hook, poll, manual };
}
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "coding-source-"));
  const app = await open(directory);
  let active = app;
  t.after(async () => { await active.close(); await rm(directory, { recursive: true, force: true }); });
  const scopes = changeScopes(request("setup", "base"), change);
  const drain = await beginFenceDrain(app.tasks, app.authority, scopes);
  await completeCodingDrain(app.tasks, app.authority, drain,
    { token: drain.token, inventoryRef: "empty-fixture", observedAt: Date.now(), quiescent: true });
  return { ...app, scopes, async reopen() { await active.close(); active = await open(directory); return active; } };
}

for (const first of ["poll", "hook", "manual", "concurrent"] as const) test(`poll, signed delivery and manual admission share a lead (${first})`, async t => {
  const app = await fixture(t);
  if (first !== "concurrent") await app[first]();
  if (first === "hook") assert.equal((await app.journal.states()).length, 1);
  const [, , manual] = await Promise.all([app.poll(), app.hook(), app.manual()]);
  const match = manual.type === "replayed" ? manual.original : manual;
  assert.ok(match.type === "created" || match.type === "joined");
  await app.parked(match.assignmentId);
  assert.equal((await app.live()).length, 1);
  const [task] = await app.tasks.list(); assert.ok(task);
  assert.equal(task.id, match.parentId);
  assert.equal(task.title, "Test task");
  assert.deepEqual(task.pending, []);
  assert.equal((await app.tasks.conversation(task.conversation_id)).id.toString(), task.conversation_id);
  assert.equal((await app.assignment(match.assignmentId)).facts.length, 1);
  const links = (await app.parent(task.id)).intake;
  assert.equal(links?.length, 3);
  const records = await app.journal.events({}, "coding"); assert.equal(records.length, 2);
  for (const { decision } of records) {
    assert.equal(decision?.type, "coding");
    assert.equal(decision.status, "linked");
    assert.ok(links?.some(link => link.key === decision.key));
    const admitted = (await codingClaims.get(app.session, decision.key))?.link?.result;
    assert.ok(admitted?.type === "created" || admitted?.type === "joined");
    assert.equal(admitted.parentId, match.parentId);
  }
  assert.equal((await app.journal.states()).find(state => state.source.provider === "github")?.checkpoint?.value, "one");
  assert.equal(await app.journal.hasWork(), false);
  assert.equal(app.faux.state.callCount, 0);
  const reopened = await app.reopen();
  const before = await reopened.journal.states();
  reopened.intake.resolve = async () => { throw new Error("A signed replay must use the durable receipt"); };
  await reopened.hook();
  await assert.rejects(reopened.hook(sign(Buffer.from(JSON.stringify(delivery) + " "))), CodingError);
  assert.deepEqual(await reopened.journal.states(), before);
  assert.deepEqual(await reopened.journal.events({}, "coding"), records);
  assert.equal((await reopened.live()).length, 1);
});

test("signed intake authenticates bounded raw bytes and independently checks the exact current finding", async t => {
  const app = await fixture(t);
  const signed = sign();
  let calls = 0;
  app.intake.resolve = async item => { calls++; return resolve(item); };
  for (const invalid of [{ ...signed, signature: "sha256=" + "0".repeat(64) }, { ...signed, signature: "sha256=00" },
    { ...signed, body: Buffer.concat([signed.body, Buffer.from(" ")]) }, sign(Buffer.alloc(65537)), sign(Buffer.from("{")),
    sign(Buffer.from(JSON.stringify({ ...delivery, installationId: "other" }))), sign(Buffer.from(JSON.stringify({ ...delivery, repositoryId: "other" })))]) {
    await assert.rejects(app.hook(invalid), CodingError);
  }
  assert.equal(calls, 0);
  for (const changed of [{ head: "b".repeat(40) }, { evidenceId: "check:124" }, { evidenceVersion: "v2" }, { pullNumber: 42 }]) {
    await assert.rejects(app.hook(sign(Buffer.from(JSON.stringify({ ...delivery, ...changed })))), CodingError);
  }
  app.intake.resolve = async () => undefined;
  await assert.rejects(app.hook(), CodingError);
  assert.deepEqual(await app.journal.events({}, "coding"), []);
  assert.deepEqual(await app.tasks.list(), []);
  app.intake.resolve = async item => resolve(item);
  await Promise.all([app.hook(), app.hook()]);
  assert.equal((await app.live()).length, 1);
  const [receipt] = await app.journal.events({}, "coding"); assert.ok(receipt);
  await assert.rejects(app.journal.admit(page([receipt.event]), null), TaskError);
  assert.equal((await app.journal.events({}, "coding")).length, 1);
});

test("one page retains distinct findings, deduplicates originals and never accepts conflicting content or a changed request", async t => {
  const app = await fixture(t);
  const first = event(), second = event("second"), third = event("second", "2");
  const conflict = await app.poll(page([first, second, { ...second, text: "changed" }]));
  assert.equal(conflict.state.coverage.status, "unavailable");
  assert.deepEqual(await app.journal.events({}, "coding"), []);
  assert.deepEqual(await app.live(), []);
  app.intake.resolve = async item => resolve(item, { ...change, evidenceId: item.id, evidenceVersion: item.version });
  const batch = page([first, first, second, third]);
  const saved = await app.poll(batch);
  assert.equal(saved.new_events, 3); assert.equal(saved.checkpoint_advanced, true);
  const [task] = await app.tasks.list(); assert.ok(task);
  const parent = await app.parent(task.id), member = parent.assignments[0]; assert.ok(member);
  assert.equal(parent.intake?.length, 3);
  assert.equal((await app.assignment(member.id)).facts.length, 3);
  assert.equal((await app.live()).length, 1);
  assert.equal((await app.poll(batch, saved.state.checkpoint)).new_events, 0);
  const changed = await app.poll(page([event("new"), { ...first, title: "changed" }], "bad"), saved.state.checkpoint);
  assert.equal(changed.state.coverage.status, "unavailable");
  assert.equal(changed.state.checkpoint?.value, "one");
  app.intake.resolve = async item => resolve(item, { ...change, head: "b".repeat(40) });
  await assert.rejects(app.poll(page([first], "bad"), saved.state.checkpoint), CodingError);
  assert.equal((await app.journal.events({}, "coding")).length, 3);
  assert.equal((await app.assignment(member.id)).facts.length, 3);
});

test("a collision or loss of eligibility rolls back the source receipt, cursor, parent and supervisor together", async t => {
  const app = await fixture(t);
  const collision = codingTaskId(resolve(event()).request.cause);
  await app.tasks.create({ id: collision, title: "Native task", outcome: "General" });
  await assert.rejects(app.poll(), TaskError);
  assert.deepEqual(await app.journal.events({}, "coding"), []);
  assert.equal((await app.journal.states()).length, 1);
  let eligible = true;
  app.intake.current = () => { const was = eligible; eligible = false; return was; };
  await assert.rejects(app.hook(), CodingError);
  assert.deepEqual(await app.journal.events({}, "coding"), []);
  assert.deepEqual(await app.live(), []);
  assert.deepEqual((await app.tasks.list()).map(task => task.id), [collision]);
  const reopened = await app.reopen();
  await reopened.hook();
  assert.equal((await reopened.live()).length, 1);
});

for (const restart of [false, true]) test(`a lone pending finding blocks the next empty page (reopen: ${restart})`, async t => {
  const app = await fixture(t);
  app.intake.current = () => false;
  assert.equal((await app.poll()).checkpoint_advanced, false);
  const current = restart ? await app.reopen() : app;
  const empty = await current.poll(page([], "later"));
  assert.equal(empty.checkpoint_advanced, false);
  assert.equal(empty.state.coverage.status, "unavailable");
  assert.equal((await current.journal.admit(page([], "ordinary"), null)).checkpoint_advanced, false);
  assert.deepEqual(await current.live(), []);
  current.intake.current = () => true;
  assert.equal((await current.poll()).checkpoint_advanced, true);
  assert.equal((await current.live()).length, 1);
  assert.equal((await current.poll(page([], "later"), { value: "one" })).checkpoint_advanced, true);
});

test("lost page tail remains private across reopen and an ordinary page cannot skip it", async t => {
  const app = await fixture(t);
  const batch = page([event(), event("later")]);
  app.intake.current = item => item.id !== "later";
  const saved = await app.poll(batch);
  assert.equal(saved.state.coverage.status, "unavailable"); assert.equal(saved.checkpoint_advanced, false);
  const reopened = await app.reopen();
  assert.equal((await reopened.live()).length, 1);
  const [tail, first] = await reopened.journal.events({}, "coding"); assert.ok(tail && first);
  assert.equal(first.decision?.type, "coding"); assert.equal(first.decision.status, "linked");
  assert.equal(tail.decision?.type, "coding"); assert.equal(tail.decision.status, "pending");
  await assert.rejects(reopened.journal.decide([tail.key], { type: "dismissed", reason: "Not allowed" }), TaskError);
  for (const ordinary of [batch, page([], "bad")]) {
    const result = await reopened.journal.admit(ordinary, null);
    assert.equal(result.checkpoint_advanced, false); assert.equal(result.state.coverage.status, "unavailable");
  }
  assert.equal(await reopened.journal.hasWork(), false);
  assert.deepEqual(await reopened.journal.events({ pending: true }), []);
  assert.equal((await reopened.poll(batch)).checkpoint_advanced, true);
  assert.equal((await reopened.live()).length, 1);
  assert.ok((await reopened.journal.events({}, "coding")).every(({ decision }) => decision?.type === "coding" && decision.status === "linked"));
});

test("stale checkpoint, coverage gaps, another account and another session cannot admit work", async t => {
  const app = await fixture(t), other = await fixture(t);
  await assert.rejects(app.journal.admitPoll(page(), null, other.intake), CodingError);
  await assert.rejects(app.poll({ ...page(), source: { ...source, account: "other" } }), TaskError);
  await assert.rejects(app.journal.admitPoll(page(), null, { ...app.intake, source: { ...source, account: "other" } }), CodingError);
  let start = () => {}, finish = () => {};
  const started = new Promise<void>(resolve => { start = resolve; }), wait = new Promise<void>(resolve => { finish = resolve; });
  app.intake.resolve = async item => { start(); await wait; return resolve(item); };
  const stale = app.poll();
  await started;
  const prior = await app.journal.admit(page([], "prior"), null);
  finish();
  assert.deepEqual((await stale).state, prior.state);
  for (const status of ["partial", "unavailable"] as const) {
    const result = await app.poll({ ...page(), coverage: { status, message: "Incomplete" } }, prior.state.checkpoint);
    assert.equal(result.state.coverage.status, status);
    assert.equal(result.state.checkpoint?.value, "prior");
  }
  assert.equal(await app.journal.hasWork(), false);
  assert.deepEqual(await app.live(), []);
  const result = await app.poll(page(), prior.state.checkpoint);
  assert.equal(result.checkpoint_advanced, true); assert.equal((await app.live()).length, 1);
});

test("external and cross-principal holds are opaque and cannot be routed to general triage", async t => {
  for (const outside of [true, false]) {
    const app = await fixture(t);
    if (outside) await protectOutside(app.session, { principal: "outside", provenance: "fixture", scopes: app.scopes });
    else await app.manual();
    app.intake.resolve = async item => {
      const plan = resolve(item); plan.request.cause.principal = "someone-else"; return plan;
    };
    await app.poll();
    const [saved] = await app.journal.events({}, "coding"); assert.ok(saved);
    assert.equal(saved.decision?.type, "coding"); assert.equal(saved.decision.status, "held");
    assert.deepEqual(await app.journal.events(), []);
    assert.deepEqual(await app.journal.events({ pending: true }), []);
    assert.equal(await app.journal.hasWork(), false);
    assert.equal((await app.live()).length, outside ? 0 : 1);
    await assert.rejects(app.journal.notify("1", "call", [saved.key], null, "private"), TaskError);
    await assert.rejects(app.journal.decide([saved.key], { type: "dismissed", reason: "private" }), TaskError);
    assert.doesNotMatch(JSON.stringify(saved), /someone-else|outside|private-grant|parentId|assignmentId/u);
  }
});

test("merged review is accounted for without a worker or model call", async t => {
  const app = await fixture(t);
  const review: CodingChange = { ...change, intent: "review", readOnlyRef: "fixed-snapshot" };
  app.intake.resolve = async item => resolve(item, review);
  app.intake.current = () => false;
  assert.equal((await app.poll()).checkpoint_advanced, false);
  assert.deepEqual(await app.live(), []);
  review.state = "merged";
  app.intake.current = (_event, resolved) => resolved.change.state === review.state;
  await app.hook();
  const result = await app.poll();
  assert.equal(result.checkpoint_advanced, true);
  const records = await app.journal.events({}, "coding"); assert.equal(records.length, 2);
  assert.ok(records.every(({ decision }) => decision?.type === "coding" && decision.status === "obsolete"));
  assert.deepEqual(await app.live(), []); assert.equal(await app.journal.hasWork(), false);
  assert.equal(app.faux.state.callCount, 0);
});

test("only verified non-PR subjects retain native routing, never explicit GitHub batches or coding outcomes", async t => {
  const app = await fixture(t);
  const issue = { ...event(), github: { kind: "other", subject_type: "Issue" } } satisfies SourceEvent;
  const disabled = await app.journal.admitPoll(page([issue]), null, undefined);
  assert.equal(await app.journal.hasWork(), true);
  assert.deepEqual(await app.live(), []);
  app.intake.resolve = async item => item.id === "general" ? undefined : resolve(item);
  const admitted = await app.poll(page([issue, { ...event("general"), github: issue.github }], "two"), disabled.state.checkpoint);
  app.intake.resolve = async () => { throw new Error("Untrusted admission must not invoke the resolver"); };
  const caller = await app.journal.admit(page([{ ...event("caller"), github: issue.github }], "three"), admitted.state.checkpoint);
  assert.equal(caller.checkpoint_advanced, true);
  const [task] = await app.tasks.list(); assert.ok(task);
  await app.session.commit(tx => app.journal.recordIn(tx, { task_id: task.id, conversation_id: task.conversation_id,
    entry_id: null, tool_call_id: null, summary: "Private coding result", sources: [], state: { state: "progress" } }, false), context);
  assert.deepEqual(await app.journal.events({ provider: "task_outcomes" }), []);
  const visible = await app.journal.events({ pending: true });
  assert.deepEqual(visible.map(entry => entry.event.id), ["general"]);
  await app.journal.decide(visible.map(entry => entry.key), { type: "dismissed", reason: "No action needed" });
  assert.equal(await app.journal.hasWork(), false);
  assert.equal((await app.live()).length, 1);
});
