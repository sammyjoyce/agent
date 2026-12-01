import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { HumanLayerBridge } from "../src/humanlayer/bridge.js";
import type { LaunchIds } from "../src/humanlayer/launches.js";
import { transcript, UserNoticeEntry } from "../src/transcript.js";
import { until } from "./fixtures/until.js";
import { HumanLayerMock, USER_ID } from "./humanlayer-mock.js";

const ids = (suffix: string): LaunchIds => ({ task_id: `01a00000-0000-7000-8000-0000000000${suffix}1`,
  session_id: `01a00000-0000-7000-8000-0000000000${suffix}2`, event_id: `01a00000-0000-7000-8000-0000000000${suffix}3` });
const approvalId = (suffix: string) => `01a00000-0000-7000-8000-0000000000${suffix}9`;

/** A coordinator on one state directory: a Pi harness and a started bridge. Opening it again is a restart. */
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "agent-humanlayer-announce-"));
  const mock = await HumanLayerMock.start();
  const file = join(directory, "config", "humanlayer-session.json");
  await mkdir(join(directory, "config"), { mode: 0o700 });
  await writeFile(file, JSON.stringify(mock.sessionFile()), { mode: 0o600 });
  let open: { session: Harness; bridge: HumanLayerBridge } | undefined;
  const stop = async () => {
    if (open === undefined) return;
    open.bridge.close(); await open.session.close(BACKGROUND_CONTEXT); open = undefined;
  };
  const start = async () => {
    await stop();
    const session = await Harness.open(await SqliteStorage.open(await openNodeSqliteDatabase(join(directory, "session.sqlite"))),
      { models: createModels(), registry: createRegistry(), identity: { attribution: null } }, BACKGROUND_CONTEXT);
    const bridge = new HumanLayerBridge(session, mock.handoff(file), { workosOrigin: mock.origin, retryDelayMs: () => 0, defaultHost: "desktop",
      feeds: { pollIntervalMs: 20, errorBackoffMs: () => 1, retryMs: 20, liveTimeoutMs: 2_000, fetchTimeoutMs: 2_000 } });
    open = { session, bridge };
    await bridge.start();
    await until(() => bridge.ready, "The shapes did not reach their first snapshot");
    return open;
  };
  t.after(async () => { await stop(); await mock.close(); await rm(directory, { recursive: true, force: true }); });
  return { mock, start, stop };
}

/** HumanLayer's notices in Main, oldest first, as `source_entry_id` (the transition key) and text. */
async function notices(session: Harness): Promise<{ key: string; text: string }[]> {
  const root = await session.root(BACKGROUND_CONTEXT);
  const page = await root.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
  return page.items.flatMap((entry) => UserNoticeEntry.is(entry) && entry.data.source_entry_id.startsWith("humanlayer:") && !entry.data.source_entry_id.startsWith("humanlayer:sign")
    ? [{ key: entry.data.source_entry_id.slice("humanlayer:".length), text: entry.data.text ?? "" }] : []);
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
/** Each task's Active Work row names its project and host, so its notices can too. */
function named(bridge: HumanLayerBridge, ...tasks: LaunchIds[]): boolean {
  return tasks.every(({ task_id }) => bridge.activeWork().some((row) => row.source?.type === "humanlayer" && row.source.task_id === task_id
    && row.source.project_name !== undefined && row.host === "desktop"));
}

test("a pending approval is announced once with its command; a restart replays the snapshot without a second notice, and an approval that arrived while down is announced", async (t) => {
  const { mock, start, stop } = await fixture(t);
  let { session, bridge } = await start();
  const first = await bridge.launch({ project: "web-app", request: "Fix the flaky test", workflow: "freeform", host: "desktop" }, ids("a"));
  assert.ok(first.status === "launched");
  await until(() => named(bridge, ids("a")), "The task did not reach Active Work with its project and host");
  mock.put("approvals", { id: approvalId("a"), session_id: ids("a").session_id, task_id: ids("a").task_id, status: "pending", tool_name: "Bash",
    tool_input: { command: "npm test -- --runInBand", description: "Run the tests" }, created_at: String(Date.now()) });
  mock.patch("sessions", ids("a").session_id, { status: "needs_approval" });

  await until(async () => (await notices(session)).length === 1, "The approval was not announced");
  const [notice] = await notices(session);
  assert.equal(notice?.key, `approval:${approvalId("a")}`);
  assert.equal(notice?.text, `HumanLayer needs your approval: Bash in web-app · "Fix the flaky test" on desktop\n\`\`\`\nnpm test -- --runInBand\n\`\`\`\n` +
    `Say "approve it" or "deny it". Approval ${approvalId("a")}`);
  const root = await session.root(BACKGROUND_CONTEXT);
  const entry = (await root.entries({ order: "descending" }, 1, undefined, BACKGROUND_CONTEXT)).items[0];
  assert.ok(entry !== undefined && UserNoticeEntry.is(entry));
  assert.deepEqual(transcript(entry).map((message) => [message.role, message.text]), [["notice", notice.text]], "Main shows it as a notice, which is what Beep Boop pushes");
  const record = await bridge.ledger.get(`humanlayer:approval:${approvalId("a")}`);
  assert.deepEqual([record?.announced, record?.acts], [true, []]);
  assert.match(record?.audit_id ?? "", /^aud_/);

  // Down: the coordinator stops, a second approval arrives, and the first still waits.
  await stop();
  mock.put("approvals", { id: approvalId("b"), session_id: ids("a").session_id, task_id: ids("a").task_id, status: "pending", tool_name: "Bash",
    tool_input: { command: "git push origin HEAD" }, created_at: String(Date.now()) });

  ({ session, bridge } = await start());
  await until(async () => (await notices(session)).length === 2, "The approval that arrived while down was not announced");
  await settle();
  assert.deepEqual((await notices(session)).map((item) => item.key), [`approval:${approvalId("a")}`, `approval:${approvalId("b")}`],
    "The replayed snapshot announces only what Main was not told");
  assert.match((await notices(session))[1]?.text ?? "", /\ngit push origin HEAD\n/);
  assert.equal((await bridge.ledger.get(`humanlayer:approval:${approvalId("a")}`))?.audit_id, record?.audit_id, "The record outlives the restart");

  // An approval answered while nobody followed is not news; a restart then adds nothing.
  await stop();
  mock.patch("approvals", approvalId("b"), { status: "approved" });
  mock.put("approvals", { id: approvalId("c"), session_id: ids("a").session_id, task_id: ids("a").task_id, status: "approved", tool_name: "Bash",
    tool_input: { command: "npm run lint" }, created_at: String(Date.now()) });
  ({ session } = await start());
  await settle();
  assert.equal((await notices(session)).length, 2);
});

test("a review, a failed session and a completion are announced once each, and nothing from before the first follow", async (t) => {
  const { mock, start, stop } = await fixture(t);
  // Before this coordinator ever followed HumanLayer: a failed session and a finished task.
  const before = String(Date.now() - 60_000);
  for (const [suffix, status] of [["d", "failed"], ["e", "ready_for_input"]] as const) {
    mock.put("tasks", { id: ids(suffix).task_id, name: `Old ${status}`, slug: `old-${suffix}`, project_id: "01a00000-0000-7000-8000-00000000000a",
      workflow_type: "freeform", archived: false, is_draft: false, resource_owner_user_id: USER_ID, slack_notifications_muted: true, created_at: before, updated_at: before });
    mock.put("sessions", { id: ids(suffix).session_id, task_id: ids(suffix).task_id, host_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status, title: null,
      permissions_mode: "auto", error_message: status === "failed" ? "Old failure" : null, archived: false, num_events: 3, created_at: before, updated_at: before });
  }
  let { session, bridge } = await start();

  const now = () => String(Date.now() + 1_000);
  const review = await bridge.launch({ project: "web-app", request: "Work out the overnight drop", workflow: "outline_only", host: "desktop" }, ids("a"));
  const failing = await bridge.launch({ project: "web-app", request: "Bump the parser", workflow: "freeform", host: "desktop" }, ids("b"));
  const finishing = await bridge.launch({ project: "web-app", request: "Fix the README typo", workflow: "freeform", host: "desktop" }, ids("c"));
  assert.ok(review.status === "launched" && failing.status === "launched" && finishing.status === "launched");
  await until(() => named(bridge, ids("a"), ids("b"), ids("c")), "The tasks did not reach Active Work with their project and host");
  mock.put("artifacts", { id: "01a00000-0000-7000-8000-0000000000a8", task_id: ids("a").task_id, file_name: "02-research.md", content_hash: "h1",
    frontmatter: { type: "research" }, is_deleted: false, last_updated_at: now() });
  mock.patch("sessions", ids("a").session_id, { status: "ready_for_input", updated_at: now() });
  mock.patch("sessions", ids("b").session_id, { status: "failed", error_message: "The coding agent exited with 1", updated_at: now() });
  mock.patch("sessions", ids("c").session_id, { status: "running", updated_at: now() });
  mock.patch("sessions", ids("c").session_id, { status: "ready_for_input", updated_at: now() });

  await until(async () => (await notices(session)).length === 3, "The review, failure and completion were not each announced");
  await settle();
  const told = new Map((await notices(session)).map(({ key, text }) => [key, text]));
  const completedC = `task:${ids("c").task_id}:completed:${ids("c").session_id}:1`, failedB = `session:${ids("b").session_id}:failed:1`;
  assert.deepEqual([...told.keys()].sort(), [`artifact:01a00000-0000-7000-8000-0000000000a8:h1`, failedB, completedC].sort(),
    "The older failure and completion stay quiet");
  assert.equal(told.get("artifact:01a00000-0000-7000-8000-0000000000a8:h1"),
    `Research ready for review in web-app · "Work out the overnight drop": 02-research.md. Ask me to summarize it here, or open https://humanlayer.example.invalid/tasks/${ids("a").task_id}`);
  assert.equal(told.get(failedB),
    `A HumanLayer session failed in web-app · "Bump the parser" on desktop: The coding agent exited with 1. Open https://humanlayer.example.invalid/tasks/${ids("b").task_id}`);
  assert.equal(told.get(completedC),
    `web-app · "Fix the README typo" is done in HumanLayer: its session on desktop is idle with nothing waiting on you. https://humanlayer.example.invalid/tasks/${ids("c").task_id}`);

  // A rewritten research document is news again; the same one written again is not.
  mock.patch("sessions", ids("a").session_id, { status: "running", updated_at: now() });
  mock.patch("artifacts", "01a00000-0000-7000-8000-0000000000a8", { content_hash: "h2", last_updated_at: now() });
  mock.patch("sessions", ids("a").session_id, { status: "ready_for_input", updated_at: now() });
  await until(async () => (await notices(session)).length === 4, "The rewritten document was not announced");
  // The structured task's pull request opens on its next turn: that completes it, once.
  mock.pullRequests.set(ids("a").task_id, { branches: [{ repoFullName: "example/web-app", branch: "work-out", isCurrent: true, installed: true, sessionIds: [],
    pullRequest: { number: 9, url: "https://github.example.invalid/example/web-app/pull/9", state: "open" } }] });
  mock.patch("sessions", ids("a").session_id, { status: "running", updated_at: now() });
  mock.patch("sessions", ids("a").session_id, { status: "ready_for_input", updated_at: now() });
  await until(async () => (await notices(session)).some(({ key }) => key.startsWith(`task:${ids("a").task_id}:completed:`)), "The opened pull request did not complete the task");
  assert.match((await notices(session)).at(-1)?.text ?? "", /"Work out the overnight drop" is done in HumanLayer: a pull request is open/);

  ({ session, bridge } = await start());
  await settle();
  assert.equal((await notices(session)).length, 5, "A restart announces nothing again");
  await stop();
});

test("each run of a continued task announces its own completion and failure once, and a restart repeats none", async (t) => {
  const { mock, start, stop } = await fixture(t);
  let { session, bridge } = await start();
  const launched = await bridge.launch({ project: "web-app", request: "Fix the README typo", workflow: "freeform", host: "desktop" }, ids("a"));
  assert.ok(launched.status === "launched");
  await until(() => named(bridge, ids("a")), "The task did not reach Active Work with its project and host");
  const later = () => String(Date.now() + 1_000);
  /** The session's agent runs a turn: it starts, writes events, and ends in `status`. */
  const run = (status: string, extra: Record<string, unknown> = {}) => {
    const current = mock.sessions.get(ids("a").session_id);
    mock.patch("sessions", ids("a").session_id, { status: "running", updated_at: later() });
    mock.patch("sessions", ids("a").session_id, { status, num_events: Number(current?.num_events) + 3, updated_at: later(), ...extra });
  };
  const keys = async () => (await notices(session)).map(({ key }) => key);

  run("ready_for_input");
  await until(async () => (await keys()).length === 1, "The first run's completion was not announced");
  // The user continues the task from chat; the same session runs again and finishes again.
  assert.equal((await bridge.continueTask({ task_id: ids("a").task_id, message: "Also fix the footer", intent: "send" },
    { message_id: "01a00000-0000-7000-8000-0000000000a5", event_id: "01a00000-0000-7000-8000-0000000000a6" })).status, "continued");
  run("ready_for_input");
  await until(async () => (await keys()).length === 2, "The continued run's completion was silent");
  // Continued again, it fails; continued once more, it fails again: two failures, each announced.
  await bridge.continueTask({ task_id: ids("a").task_id, message: "Run the tests", intent: "send" },
    { message_id: "01a00000-0000-7000-8000-0000000000a7", event_id: "01a00000-0000-7000-8000-0000000000a8" });
  run("failed", { error_message: "The tests failed" });
  await until(async () => (await keys()).length === 3, "The first failure was not announced");
  await bridge.continueTask({ task_id: ids("a").task_id, message: "Try again", intent: "send" },
    { message_id: "01a00000-0000-7000-8000-0000000000b5", event_id: "01a00000-0000-7000-8000-0000000000b6" });
  run("failed", { error_message: "The tests failed again" });
  await until(async () => (await keys()).length === 4, "The second failure of the same session was silent");
  await settle();
  const told = await keys();
  assert.deepEqual(told.map((key) => key.replace(ids("a").task_id, "T").replace(ids("a").session_id, "S")),
    ["task:T:completed:S:4", "task:T:completed:S:8", "session:S:failed:12", "session:S:failed:16"]);

  ({ session } = await start());
  await settle();
  assert.deepEqual(await keys(), told, "A restart announces no run again");
  await stop();
});
