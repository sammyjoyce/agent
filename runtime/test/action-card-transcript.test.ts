import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { ActionCard } from "../src/generated/ActionCard.js";
import type { HistoryMessage } from "../src/generated/HistoryMessage.js";
import type { RuntimeCommand } from "../src/generated/RuntimeCommand.js";
import type { RuntimeEvent } from "../src/generated/RuntimeEvent.js";
import { DEFAULT_MODEL } from "../src/models.js";
import { validEvent } from "../src/protocol.js";
import { UserNoticeEntry } from "../src/transcript.js";
import { until } from "./fixtures/until.js";
import { DESKTOP_HOST_ID, HumanLayerMock, USER_ID } from "./humanlayer-mock.js";

const TASK_ID = "01a00000-0000-7000-8000-0000000000a1";
const SESSION_ID = "01a00000-0000-7000-8000-0000000000a2";
const approvalId = (suffix: string) => `01a00000-0000-7000-8000-0000000000${suffix}9`;

/**
 * The real runtime, started as Rust starts an assistant coordinator, with its
 * HumanLayer bridge on the in-process mock and a saved sign-in. It speaks the
 * NDJSON protocol on stdin and stdout, so these tests see exactly what a
 * client sees.
 */
async function coordinator(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "agent-action-card-"));
  const mock = await HumanLayerMock.start();
  const file = join(directory, "config", "humanlayer-session.json");
  await mkdir(join(directory, "config"), { mode: 0o700 });
  await writeFile(file, JSON.stringify(mock.sessionFile()), { mode: 0o600 });
  const state = join(directory, "state");
  await mkdir(state, { mode: 0o700 });
  const now = String(Date.now());
  mock.put("tasks", { id: TASK_ID, name: "Fix the flaky test", slug: "fix-the-flaky-test", project_id: "01a00000-0000-7000-8000-00000000000a",
    workflow_type: "freeform", archived: false, is_draft: false, resource_owner_user_id: USER_ID, slack_notifications_muted: true, created_at: now, updated_at: now });
  mock.put("sessions", { id: SESSION_ID, task_id: TASK_ID, host_id: DESKTOP_HOST_ID, status: "needs_approval", title: null, permissions_mode: "accept_edits",
    error_message: null, archived: false, num_events: 3, created_at: now, updated_at: now });
  const inherited = { ...process.env };
  delete inherited.AGENT_PROFILE; delete inherited.AGENT_HUMANLAYER_CONFIG; delete inherited.AGENT_APNS_CONFIG;
  const child = spawn(process.execPath, ["--no-warnings", fileURLToPath(new URL("../src/bridge.js", import.meta.url)), state],
    { stdio: ["pipe", "pipe", "pipe"], env: { ...inherited, OPENAI_API_KEY: "", AGENT_PROFILE: "assistant", AGENT_HUMANLAYER_CONFIG: JSON.stringify(mock.handoff(file)) } });
  const frames: RuntimeEvent[] = [];
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const frame: unknown = JSON.parse(line);
    assert.ok(validEvent(frame), "Every frame the runtime writes is valid: " + line);
    frames.push(frame);
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  t.after(async () => { child.kill("SIGKILL"); await closed; await mock.close(); await rm(directory, { recursive: true, force: true }); });
  const send = (id: number, command: RuntimeCommand) => { child.stdin.write(JSON.stringify({ version: 1, id, command }) + "\n"); };
  const done = (id: number) => frames.some((frame) => frame.id === id && frame.event.type === "done");
  send(1, { type: "configure_coordinator", bootstrap: { node: null, settings: { model: DEFAULT_MODEL, instructions: "", context_repositories: [], sources: [] } } });
  await until(() => done(1), "The coordinator was not configured: " + errors, 10_000);

  /** Every message row a request's frames carried, from history pages and live messages alike, in order. */
  const messages = (id: number): HistoryMessage[] => frames.filter((frame) => frame.id === id).flatMap((frame) =>
    frame.event.type === "history" ? frame.event.messages : frame.event.type === "message" ? [frame.event.message] : []);
  const cards = (id: number, approval: string): ActionCard[] => messages(id).flatMap((message) =>
    message.action_card !== undefined && message.text.includes(approval) ? [message.action_card] : []);
  /** A request that ends with `done`, and its frames. */
  let next = 100;
  const request = async (command: RuntimeCommand) => {
    const id = next++;
    send(id, command);
    await until(() => done(id), `Request ${command.type} did not finish: ${errors}`, 10_000);
    return frames.filter((frame) => frame.id === id).map((frame) => frame.event);
  };
  const history = async () => (await request({ type: "read_history", task_id: null, agent_id: null, cursor: null }))
    .flatMap((event) => event.type === "history" ? event.messages : []);
  /** Ends the runtime as Rust does at shutdown: stdin closes, and it exits once its work drains. */
  const stop = async () => { send(9_999, { type: "detach_main" }); child.stdin.end(); await closed; };
  return { mock, send, frames, messages, cards, request, history, state, stop, errors: () => errors };
}

function pending(mock: HumanLayerMock, suffix: string, command: string): void {
  mock.put("approvals", { id: approvalId(suffix), session_id: SESSION_ID, task_id: TASK_ID, status: "pending", tool_name: "Bash", tool_input: { command },
    created_at: String(Date.now()), comment: null });
}

test("an approval's notice carries its card, joined at render; a tap resolves it with no model turn, and each change re-sends the notice with a higher revision", async (t) => {
  const { mock, send, cards, messages, request, history, state, stop, errors } = await coordinator(t);
  // A client that merges cards asks for their updates. An older phone and an older terminal do not, and see each notice once.
  send(2, { type: "observe_main", input_ids: [], action_cards: true });
  send(3, { type: "observe_main", input_ids: [] });
  send(4, { type: "attach_conversation", conversation_id: ROOT_CONVERSATION_ID.toString(), input_ids: [] });
  send(5, { type: "attach_conversation", conversation_id: ROOT_CONVERSATION_ID.toString(), input_ids: [], action_cards: true });
  pending(mock, "a", "npm test -- --runInBand");
  await until(() => cards(2, approvalId("a")).some((card) => card.state === "paused"), "The observer did not see the paused card: " + errors(), 10_000);
  const [shown] = cards(2, approvalId("a"));
  assert.ok(shown !== undefined);
  // The project's name is in the title once Beep Boop has read it, which may be after the approval arrived.
  assert.match(shown.title, /^Bash in (web-app · )?"Fix the flaky test"$/);
  assert.deepEqual({ ...shown, audit_id: "", title: "" }, { audit_id: "", revision: 1, action_kind: "humanlayer_approval", state: "paused", title: "",
    summary: "npm test -- --runInBand", host: "desktop", reversal: { type: "no_undo" }, decisions: ["approve", "deny"] }, "The live notice carries its card");
  const auditId = shown.audit_id;
  const notice = messages(2).find((message) => message.action_card?.audit_id === auditId);
  assert.ok(notice !== undefined);
  const text = notice.text;
  assert.match(text, new RegExp(`HumanLayer needs your approval: Bash in .*Fix the flaky test.*\\nnpm test -- --runInBand\\n.*Approval ${approvalId("a")}`, "s"),
    "The notice text a client without cards shows is unchanged");

  // History joins the same card at render time.
  const before = (await history()).find((message) => message.action_card?.audit_id === auditId);
  assert.deepEqual([before?.text, before?.action_card?.state, before?.action_card?.revision], [text, "paused", 1]);

  // A decision with no person behind it, as an actor's program or a local socket sends, resolves nothing.
  const anonymous = await request({ type: "resolve_action_card", audit_id: auditId, decision: "approve" });
  const refusal = anonymous.find((event) => event.type === "failure");
  assert.match(refusal?.type === "failure" ? refusal.message : "", /Only a person at a client can decide an action card/);
  assert.deepEqual([mock.approvals.get(approvalId("a"))?.status, mock.called("/rpc/api/v1/approvals/resolve").length], ["pending", 0]);

  // The phone's tap: no turn, no model; the reply is the card's notice with the card completed.
  const tapped = await request({ type: "resolve_action_card", audit_id: auditId, decision: "approve", origin: "ios" });
  const answered = tapped.find((event) => event.type === "message");
  assert.ok(answered?.type === "message", JSON.stringify(tapped));
  assert.deepEqual([answered.message.text, answered.message.action_card?.state, answered.message.action_card?.revision, answered.message.action_card?.delivery_status,
    answered.message.action_card?.decisions], [text, "completed", 3, "Approved from the iPhone or iPad app", []]);
  assert.equal(mock.approvals.get(approvalId("a"))?.status, "approved");
  assert.equal(mock.approvals.get(approvalId("a"))?.comment, `Beep Boop audit {"audit_id":"${auditId}","origin":"ios","device":"the iPhone or iPad app"}`);
  assert.equal(tapped.some((event) => event.type === "activity" || event.type === "answer"), false, "A tap runs no model turn");

  // Every observer hears each change as the same notice with a higher revision, and merges it in place.
  await until(() => cards(2, approvalId("a")).some((card) => card.revision === 3), "The observer did not hear the completed card");
  // The live notice and the engine's own re-send both carry revision 1; a client keeps the first and drops the copy.
  const revisions = cards(2, approvalId("a")).map((card) => [card.revision, card.state] as const);
  assert.ok(revisions.every(([revision], index) => index === 0 || revision >= (revisions[index - 1]?.[0] ?? 0)), JSON.stringify(revisions));
  assert.deepEqual([...new Map(revisions).entries()], [[1, "paused"], [2, "executing"], [3, "completed"]]);
  assert.ok(messages(2).filter((message) => message.action_card?.audit_id === auditId).every((message) => message.entry_id === notice.entry_id && message.text === text),
    "Each update names the same immutable entry");

  // The terminal that asked follows the card too; the observer and terminal that did not got the notice once.
  await until(() => messages(5).some((message) => message.action_card?.audit_id === auditId && message.action_card.revision === 3),
    "The attached terminal did not hear the completed card");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const noticeEntry = notice.entry_id;
  for (const older of [3, 4]) {
    const copies: HistoryMessage[] = messages(older).filter((message) => message.entry_id === noticeEntry);
    assert.deepEqual(copies.map((message) => message.text), [text], `View ${older} without card updates sees the notice once`);
  }

  const after = (await history()).find((message) => message.action_card?.audit_id === auditId);
  assert.deepEqual([after?.text, after?.action_card?.state, after?.action_card?.revision], [text, "completed", 3]);
  const twice = await request({ type: "resolve_action_card", audit_id: auditId, decision: "deny", origin: "ios" });
  assert.ok(twice.some((event) => event.type === "failure" && /settled already/.test(event.message)), JSON.stringify(twice));
  assert.equal(mock.called("/rpc/api/v1/approvals/resolve").length, 1);

  // The entry itself never changed: it holds the audit ID and nothing of the card's state.
  await stop();
  const session = await Harness.open(await SqliteStorage.open(await openNodeSqliteDatabase(join(state, "session.sqlite"))),
    { models: createModels(), registry: createRegistry(), identity: { attribution: null } }, BACKGROUND_CONTEXT);
  t.after(() => session.close(BACKGROUND_CONTEXT));
  const root = await session.root(BACKGROUND_CONTEXT);
  assert.equal(root.id, ROOT_CONVERSATION_ID);
  const entry = (await root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT)).items.find((item) => UserNoticeEntry.is(item) && item.data.audit_id === auditId);
  assert.ok(entry !== undefined && UserNoticeEntry.is(entry));
  assert.deepEqual(Object.keys(entry.data).sort(), ["audit_id", "notice_details", "source_conversation_id", "source_entry_id", "task_id", "text"]);
  assert.equal(entry.data.text, text);
});

test("a denial reaches HumanLayer and leaves the session waiting; an approval answered in HumanLayer's own window turns its card without a tap", async (t) => {
  const { mock, send, cards, request, errors } = await coordinator(t);
  send(2, { type: "observe_main", input_ids: [], action_cards: true });
  pending(mock, "b", "npm run deploy");
  pending(mock, "c", "npm run lint");
  await until(() => cards(2, approvalId("b")).length > 0 && cards(2, approvalId("c")).length > 0, "The cards were not shown: " + errors(), 10_000);
  const deny = cards(2, approvalId("b"))[0]?.audit_id ?? "";
  const tapped = await request({ type: "resolve_action_card", audit_id: deny, decision: "deny", origin: "ios" });
  const denied = tapped.find((event) => event.type === "message");
  assert.deepEqual(denied?.type === "message" ? [denied.message.action_card?.state, denied.message.action_card?.delivery_status] : tapped,
    ["cancelled", "Denied from the iPhone or iPad app"]);
  assert.equal(mock.approvals.get(approvalId("b"))?.status, "denied");
  assert.equal(mock.sessions.get(SESSION_ID)?.status, "needs_approval", "One approval still waits, so the session does too");

  // Answered in HumanLayer: the shapes deliver it, and the card follows with no tap.
  mock.patch("approvals", approvalId("c"), { status: "approved", comment: null, responded_at: String(Date.now()) });
  await until(() => cards(2, approvalId("c")).some((card) => card.state === "completed"), "The card did not follow HumanLayer: " + errors(), 10_000);
  const settled = cards(2, approvalId("c")).at(-1);
  assert.deepEqual([settled?.state, settled?.delivery_status, settled?.revision, settled?.decisions], ["completed", "Approved in HumanLayer", 2, []]);
  assert.equal(mock.called("/rpc/api/v1/approvals/resolve").length, 1, "Only the denial was sent");
});
