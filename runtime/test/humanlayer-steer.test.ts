import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { HumanLayerBridge } from "../src/humanlayer/bridge.js";
import { UserNoticeEntry } from "../src/transcript.js";
import type { LaunchIds } from "../src/humanlayer/launches.js";
import { createHumanLayerTools } from "../src/humanlayer/tools.js";
import { Executions } from "../src/tools.js";
import { until } from "./fixtures/until.js";
import { HumanLayerMock, USER_ID } from "./humanlayer-mock.js";

const ids = (suffix: string): LaunchIds => ({ task_id: `01a00000-0000-7000-8000-0000000000${suffix}1`,
  session_id: `01a00000-0000-7000-8000-0000000000${suffix}2`, event_id: `01a00000-0000-7000-8000-0000000000${suffix}3` });
const SYNC_TASKS = "/rpc/api/v1/sync/v2/tasks";
const PULL_REQUESTS = "/rpc/api/v1/integrations/github/pullRequests/listPullRequestBranches";

async function fixture(t: TestContext, options: { signedIn?: boolean; now?: () => number; retryMs?: number } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "agent-humanlayer-steer-"));
  const mock = await HumanLayerMock.start();
  const file = join(directory, "config", "humanlayer-session.json");
  await mkdir(join(directory, "config"), { mode: 0o700 });
  if (options.signedIn !== false) await writeFile(file, JSON.stringify(mock.sessionFile()), { mode: 0o600 });
  const session = await Harness.open(await SqliteStorage.open(await openNodeSqliteDatabase(join(directory, "session.sqlite"))),
    { models: createModels(), registry: createRegistry(), identity: { attribution: null } }, BACKGROUND_CONTEXT);
  mock.pendingPolls = Number.MAX_SAFE_INTEGER;
  const bridge = new HumanLayerBridge(session, mock.handoff(file), { workosOrigin: mock.origin, retryDelayMs: () => 0, defaultHost: "desktop",
    ...(options.now === undefined ? {} : { now: options.now }),
    feeds: { pollIntervalMs: 20, errorBackoffMs: () => 1, retryMs: options.retryMs ?? 20, liveTimeoutMs: 2_000, fetchTimeoutMs: 2_000 } });
  t.after(async () => { bridge.close(); await mock.close(); await session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); });
  return { mock, bridge, session };
}

async function signInNotices(session: Harness): Promise<string[]> {
  const root = await session.root(BACKGROUND_CONTEXT);
  const page = await root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
  return page.items.flatMap((entry) => UserNoticeEntry.is(entry) && typeof entry.data.text === "string" && entry.data.text.includes("needs a sign-in")
    ? [entry.data.text] : []);
}

function tools(bridge: HumanLayerBridge) {
  const executions = new Executions();
  const binding = { cwd: "/", hosts: [], call: async () => { throw new Error("no host call is expected"); } };
  executions.bind(ROOT_CONVERSATION_ID.toString(), binding);
  executions.bind("41", { ...binding, role: "worker" });
  const extension = createHumanLayerTools(bridge, executions);
  const memos = new Map<string, unknown>();
  return async (name: string, args: Record<string, unknown>, conversation = ROOT_CONVERSATION_ID.toString()) => {
    const tool = (extension.tools ?? []).find((candidate) => candidate.name === name);
    assert.ok(tool, name);
    const api = { conversationId: { toString: () => conversation },
      memo: async (key: string, candidate: unknown) => { if (!memos.has(key)) memos.set(key, candidate); return memos.get(key); } } as unknown as ToolExecutionApi;
    const result = await tool.execute(args as never, api, BACKGROUND_CONTEXT as Context);
    const part = result.output?.[0];
    return { isError: result.isError === true, value: JSON.parse(part !== undefined && part.type === "text" ? part.text : "null") as Record<string, unknown> };
  };
}

test("a started bridge follows HumanLayer live: a task appears in Active Work, its row follows its session, and an idle freeform task leaves", async (t) => {
  const { mock, bridge } = await fixture(t);
  let changes = 0;
  bridge.watch(() => { changes += 1; });
  await bridge.start();
  await until(() => bridge.ready, "The shapes did not reach their first snapshot");
  assert.deepEqual(bridge.activeWork(), []);

  const launched = await bridge.launch({ project: "web-app", request: "Fix the typo in the web-app README", workflow: "freeform", host: "desktop" }, ids("a"));
  assert.ok(launched.status === "launched");
  const named = () => {
    const [only, ...others] = bridge.activeWork();
    return others.length === 0 && only?.source?.type === "humanlayer" && only.source.project_name !== undefined;
  };
  await until(named, "The launched task did not reach Active Work with its project named");
  const [row] = bridge.activeWork();
  assert.deepEqual(row, { id: `humanlayer:${ids("a").task_id}`, conversation_id: `humanlayer:${ids("a").task_id}`, title: "Fix the typo in the web-app README",
    status: "running", is_job: false, host: "desktop", detail: "Starting", started_at: row?.started_at,
    source: { type: "humanlayer", task_id: ids("a").task_id, deep_link: `https://humanlayer.example.invalid/tasks/${ids("a").task_id}`, workflow: "freeform",
      project_name: "web-app" } });
  assert.ok(changes > 0, "Watchers hear of the new row");

  mock.patch("sessions", ids("a").session_id, { status: "running" });
  await until(() => bridge.activeWork()[0]?.detail === undefined, "The row did not follow the session to running");
  mock.put("approvals", { id: "01a00000-0000-7000-8000-0000000000a9", session_id: ids("a").session_id, task_id: ids("a").task_id, status: "pending",
    tool_name: "Bash", tool_input: { command: "npm test" }, created_at: String(Date.now()) });
  mock.patch("sessions", ids("a").session_id, { status: "needs_approval" });
  await until(() => bridge.activeWork()[0]?.status === "waiting_owner", "A pending approval did not make the task need the owner");
  assert.equal(bridge.activeWork()[0]?.detail, "Approval pending: Bash: npm test");

  mock.patch("approvals", "01a00000-0000-7000-8000-0000000000a9", { status: "approved" });
  mock.patch("sessions", ids("a").session_id, { status: "ready_for_input" });
  await until(() => bridge.activeWork().length === 0, "An idle freeform task with nothing pending did not leave");
  assert.deepEqual(bridge.health(), { state: "ok" });

  // Status answers from the followed rows, without asking HumanLayer.
  const asked = mock.called(SYNC_TASKS).length;
  const status = await bridge.status(ids("a").task_id);
  assert.ok(status.status === "found");
  assert.deepEqual(status.tasks[0]?.active_work, { status: "done", detail: "Idle with nothing waiting on the owner" });
  assert.equal(status.tasks[0]?.sessions[0]?.status, "ready_for_input");
  assert.equal(mock.called(SYNC_TASKS).length, asked);
});

test("a structured task's pull requests are read when its session goes idle, and an open one takes the task out of Active Work", async (t) => {
  const { mock, bridge } = await fixture(t);
  await bridge.start();
  await until(() => bridge.ready, "The shapes did not reach their first snapshot");
  const launched = await bridge.launch({ project: "web-app", request: "Work out the overnight drop", workflow: "outline_only", host: "desktop" }, ids("b"));
  assert.ok(launched.status === "launched");
  await until(() => bridge.activeWork()[0]?.status === "running", "The task did not appear");
  assert.equal(mock.called(PULL_REQUESTS).length, 0, "A running task is not asked about");

  mock.put("artifacts", { id: "01a00000-0000-7000-8000-0000000000b8", task_id: ids("b").task_id, file_name: "02-research.md", content_hash: "h",
    frontmatter: { type: "research" }, is_deleted: false, last_updated_at: String(Date.now() + 1_000) });
  mock.patch("sessions", ids("b").session_id, { status: "ready_for_input", updated_at: String(Date.now()) });
  await until(() => mock.called(PULL_REQUESTS).length === 1, "The idle task's pull requests were not read");
  assert.deepEqual(mock.called(PULL_REQUESTS)[0]?.body, { taskId: ids("b").task_id });
  await until(() => bridge.activeWork()[0]?.detail === "Research ready for review", "The idle task did not ask for its review");
  assert.equal(bridge.activeWork()[0]?.status, "waiting_owner");

  // HumanLayer writes the idle session again after ready_for_input (its next-step extraction); that is the same idle spell.
  mock.patch("sessions", ids("b").session_id, { updated_at: String(Date.now() + 5) });
  await until(() => bridge.projection.sessionsOf(ids("b").task_id)[0]?.updated_at === mock.sessions.get(ids("b").session_id)?.updated_at,
    "The write did not reach the bridge");
  assert.deepEqual(bridge.projection.pullRequestLookups(USER_ID, Date.now()), [], "A write to an idle session asks nothing new");

  // The task runs again, opens a pull request and goes idle: that new spell is read, and the open pull request takes it out.
  mock.pullRequests.set(ids("b").task_id, { branches: [{ repoFullName: "example/web-app", branch: "work-out-the-overnight-drop", isCurrent: true,
    installed: true, sessionIds: [ids("b").session_id], pullRequest: { id: "pr", number: 7, url: "https://github.example.invalid/example/web-app/pull/7",
      state: "open", isDraft: false }, earlierPullRequests: [] }] });
  mock.patch("sessions", ids("b").session_id, { status: "running" });
  await until(() => bridge.activeWork()[0]?.status === "running", "The task did not run again");
  mock.patch("sessions", ids("b").session_id, { status: "ready_for_input", updated_at: String(Date.now() + 10) });
  await until(() => bridge.activeWork().length === 0, "An open pull request did not take the task out");
  assert.equal(mock.called(PULL_REQUESTS).length, 2, "Each idle spell is read once");

  // Later writes to the finished session keep the answer: the task stays out and nothing is asked again.
  for (const offset of [20, 30]) {
    const updated = String(Date.now() + offset);
    mock.patch("sessions", ids("b").session_id, { updated_at: updated });
    await until(() => bridge.projection.sessionsOf(ids("b").task_id)[0]?.updated_at === updated, "The write did not reach the bridge");
    assert.deepEqual(bridge.activeWork(), [], "A finished task does not flicker back");
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(mock.called(PULL_REQUESTS).length, 2, "Writes to an idle session cost no pull request reads");
});

test("continue, interrupt, artifacts and upload steer a task from main chat, and refuse a delegated task", async (t) => {
  const { mock, bridge } = await fixture(t);
  const run = tools(bridge);
  await bridge.launch({ project: "web-app", request: "Fix the typo in the web-app README", workflow: "freeform", host: "desktop" }, ids("c"));
  const task = ids("c").task_id, sessionId = ids("c").session_id;
  await assert.rejects(run("coding_task_continue", { task_id: task, message: "Also fix the footer" }, "41"), /main conversation or a side chat/);
  assert.equal(mock.called("/rpc/api/v1/sessions/v2/continue").length, 0);

  // Not following yet: each tool reads what it needs on the call.
  mock.patch("sessions", sessionId, { status: "running" });
  const queued = await run("coding_task_continue", { task_id: task, message: "Also fix the footer" });
  assert.deepEqual(queued.value, { status: "queued", task_id: task, session_id: sessionId });
  const [sent] = mock.called("/rpc/api/v1/sessions/v2/continue");
  assert.deepEqual([sent?.body.sessionId, sent?.body.text, sent?.body.intent], [sessionId, "Also fix the footer", "send"]);
  assert.equal(typeof sent?.body.messageId, "string");
  const replayed = await run("coding_task_continue", { task_id: task, message: "Also fix the footer" });
  assert.equal(replayed.value.status, "queued");
  assert.equal(mock.called("/rpc/api/v1/sessions/v2/continue")[1]?.body.messageId, sent?.body.messageId, "A recovered call sends the same message ID");

  // HumanLayer delivers an interrupt's `message` as a new prompt once the interrupt lands, so the tool takes none,
  // and a note a model passes anyway goes nowhere: "stop it" leaves it stopped.
  const interruptTool = createHumanLayerTools(bridge, new Executions()).tools?.find((tool) => tool.name === "coding_task_interrupt");
  assert.deepEqual(Object.keys((interruptTool?.parameters as { properties: Record<string, unknown> }).properties).sort(), ["session_id", "task_id"]);
  const stopped = await run("coding_task_interrupt", { task_id: task, message: "Stop, the footer can wait" });
  assert.deepEqual(stopped.value, { status: "interrupted", task_id: task, session_id: sessionId });
  assert.deepEqual(mock.called("/rpc/api/v1/sessions/interrupt").map((request) => request.body), [{ sessionId }]);
  assert.equal(mock.sessions.get(sessionId)?.status, "interrupt_requested");
  mock.daemonReports(sessionId, "interrupted");
  assert.equal(mock.sessions.get(sessionId)?.status, "interrupted", "The interrupted session stays stopped");
  assert.deepEqual((await run("coding_task_interrupt", { task_id: task })).value, { status: "not_running", task_id: task });
  assert.deepEqual((await run("coding_task_continue", { task_id: "not-a-task", message: "Hello" })).value, { status: "not_found", task_id: "not-a-task" });

  // Following: the newest RPI document is shown whole, a named file is shown, and a stored file is linked.
  await bridge.start();
  await until(() => bridge.ready, "The shapes did not reach their first snapshot");
  const artifact = (id: string, fileName: string, type: string | undefined, at: number) => {
    mock.put("artifacts", { id, task_id: task, file_name: fileName, content_hash: "h", frontmatter: type === undefined ? {} : { type }, is_deleted: false,
      last_updated_at: String(at) });
  };
  artifact("01a00000-0000-7000-8000-0000000000c5", "task.md", undefined, 1_000);
  artifact("01a00000-0000-7000-8000-0000000000c6", "03-plan.md", "plan", 2_000);
  artifact("01a00000-0000-7000-8000-0000000000c7", "uploads/photo.png", undefined, 3_000);
  mock.artifactContent.set(`${task}/03-plan.md`, "# Plan\nFix the typo, then the footer.");
  mock.artifactContent.set(`${task}/task.md`, "Fix the typo");
  mock.artifactContent.set(`${task}/uploads/photo.png`, "binary"); mock.objectStorage.add(`${task}/uploads/photo.png`);
  await until(async () => ((await run("coding_task_artifacts", { task_id: task })).value.artifacts as unknown[]).length === 3, "The artifacts did not arrive");
  const latest = await run("coding_task_artifacts", { task_id: task });
  assert.deepEqual((latest.value.artifacts as { file_name: string }[]).map((item) => item.file_name), ["uploads/photo.png", "03-plan.md", "task.md"]);
  assert.deepEqual(latest.value.shown, { file_name: "03-plan.md", type: "plan", content: "# Plan\nFix the typo, then the footer.", truncated: false });
  assert.deepEqual((await run("coding_task_artifacts", { task_id: task, file_name: "task.md" })).value.shown,
    { file_name: "task.md", content: "Fix the typo", truncated: false });
  assert.deepEqual((await run("coding_task_artifacts", { task_id: task, file_name: "uploads/photo.png" })).value.shown,
    { file_name: "uploads/photo.png", stored_as_file: true, deep_link: `https://humanlayer.example.invalid/tasks/${task}` });
  assert.deepEqual((await run("coding_task_artifacts", { task_id: task, file_name: "missing.md" })).value, { status: "not_found", task_id: task, file_name: "missing.md" });

  const uploaded = await run("coding_task_upload", { task_id: task, file_name: "uploads/notes.md", content: "The footer link is wrong too." });
  assert.equal(uploaded.value.status, "uploaded");
  assert.equal(uploaded.value.created, true);
  assert.equal(mock.artifactContent.get(`${task}/uploads/notes.md`), "The footer link is wrong too.");
  const [upsert] = mock.called("/rpc/api/v1/artifacts/upsert");
  assert.equal(upsert?.body.id, uploaded.value.artifact_id, "The artifact ID is chosen before the request, so a replay rewrites the same artifact");
  assert.deepEqual((await run("coding_task_upload", { task_id: "notes", file_name: "uploads/notes.md", content: "Text" })).value,
    { status: "not_found", task_id: "notes" });
  assert.equal(mock.called("/rpc/api/v1/artifacts/upsert").length, 1, "A task ID that is not a UUID never reaches HumanLayer");

  // An upload named like the task's plan lands beside it under uploads/, and the plan keeps its text and frontmatter.
  const beside = await run("coding_task_upload", { task_id: task, file_name: "03-plan.md", content: "My own notes on the plan" });
  assert.deepEqual([beside.value.status, beside.value.file_name], ["uploaded", "uploads/03-plan.md"]);
  assert.equal(mock.artifactContent.get(`${task}/03-plan.md`), "# Plan\nFix the typo, then the footer.");
  assert.deepEqual(mock.artifacts.get("01a00000-0000-7000-8000-0000000000c6")?.frontmatter, { type: "plan" });
  assert.equal(mock.artifactContent.get(`${task}/uploads/03-plan.md`), "My own notes on the plan");
  for (const name of ["../03-plan.md", "/etc/notes.md", "uploads/../03-plan.md", "notes/"]) {
    assert.equal((await run("coding_task_upload", { task_id: task, file_name: name, content: "Text" })).value.status, "refused", name);
  }
  assert.equal(mock.called("/rpc/api/v1/artifacts/upsert").length, 2, "A name that is not a plain relative path never reaches HumanLayer");

  // While idle, a follow-up resumes the session.
  const resumed = await run("coding_task_continue", { task_id: task, message: "Now push it", intent: "send" });
  assert.equal(resumed.value.status, "continued");
  assert.equal(mock.sessions.get(sessionId)?.status, "resuming");
});

test("an expired sign-in is a needs-you alert row with the code until the user signs in", async (t) => {
  const { mock, bridge } = await fixture(t, { signedIn: false });
  await bridge.start();
  const [alert, ...rest] = bridge.activeWork();
  assert.deepEqual(rest, []);
  assert.equal(alert?.status, "waiting_owner");
  assert.deepEqual(alert?.source, { type: "system_alert", kind: "humanlayer_auth_expired" });
  assert.match(alert?.detail ?? "", /^Open https:\/\/auth\.example\.invalid\/activate\?user_code=\S+ and confirm the code /);

  mock.pendingPolls = 0;
  await until(() => bridge.activeWork().every((row) => row.source?.type !== "system_alert") && bridge.ready,
    "Signing in did not clear the alert and start following");
  assert.equal(bridge.health().state, "ok");
  assert.ok(mock.shapeRequests("/v2/tasks").every((request) => request.authorization?.startsWith("Bearer ")));
  assert.ok(mock.hosts.some((host) => host.user_id === USER_ID));
});

test("a sign-in code that expires unconfirmed is dropped, and the next feed that finds the sign-in spent gets a new one, one notice per code", async (t) => {
  let clock = Date.now();
  // The feeds' first retry, which finds the sign-in spent, comes 3 s after start; the clock moves well before it.
  const { mock, bridge, session } = await fixture(t, { signedIn: false, now: () => clock, retryMs: 3_000 });
  await bridge.start();
  const first = bridge.health().sign_in;
  assert.ok(first !== undefined);
  assert.match(bridge.activeWork()[0]?.detail ?? "", /and confirm the code /);

  // The code outlives its expiry unconfirmed: the alert stops offering it at once, and the report drops it when WorkOS says so.
  clock += (mock.deviceCodeSeconds + 1) * 1000;
  assert.equal(bridge.activeWork()[0]?.detail, "Ask Beep Boop for a new HumanLayer sign-in code", "A dead code is not offered");
  // The feeds, still signed out, find the sign-in spent with no live code waiting, and one new code is asked for.
  await until(() => mock.called("/user_management/authorize/device").length === 2, "No new code was asked for", 10_000);
  await until(() => (bridge.health().sign_in?.expires_at ?? 0) > clock, "The new code is not the one shown");
  assert.notEqual(bridge.health().sign_in?.expires_at, first.expires_at);
  assert.match(bridge.activeWork()[0]?.detail ?? "", /and confirm the code /);
  await until(async () => (await signInNotices(session)).length === 2, "Each code is posted once");
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.equal(mock.called("/user_management/authorize/device").length, 2, "Six feeds share one new code");
  assert.equal((await signInNotices(session)).length, 2);
});
