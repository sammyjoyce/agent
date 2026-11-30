import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, Harness, ROOT_CONVERSATION_ID, type Extension, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { HumanLayerBridge } from "../src/humanlayer/bridge.js";
import { DIRECT_REQUEST_LAUNCHES, taskName, taskSlug, type LaunchIds } from "../src/humanlayer/launches.js";
import { createHumanLayerTools, CODING_TASK_TOOLS } from "../src/humanlayer/tools.js";
import { createToolsets, TOOL_ROLES } from "../src/toolsets.js";
import { Executions } from "../src/tools.js";
import { DESKTOP_HOST_ID, HumanLayerMock, LAPTOP_HOST_ID, OTHER_USER_ID, PROJECTS, USER_ID } from "./humanlayer-mock.js";

const CREATE = "/rpc/api/v1/tasks/v2/create", UPDATE = "/rpc/api/v1/tasks/update";
const SOURCES_GET = "/rpc/api/v1/projects/v2/repositorySources/get", SOURCES_UPSERT = "/rpc/api/v1/projects/v2/repositorySources/upsert";
const ids = (suffix: string): LaunchIds => ({ task_id: `01a00000-0000-7000-8000-0000000000${suffix}1`,
  session_id: `01a00000-0000-7000-8000-0000000000${suffix}2`, event_id: `01a00000-0000-7000-8000-0000000000${suffix}3` });

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "agent-humanlayer-launch-"));
  const mock = await HumanLayerMock.start();
  const file = join(directory, "config", "humanlayer-session.json");
  await mkdir(join(directory, "config"), { mode: 0o700 });
  await writeFile(file, JSON.stringify(mock.sessionFile()), { mode: 0o600 });
  const session = await Harness.open(await SqliteStorage.open(await openNodeSqliteDatabase(join(directory, "session.sqlite"))),
    { models: createModels(), registry: createRegistry(), identity: { attribution: null } }, BACKGROUND_CONTEXT);
  // Sign-ins stay pending against the mock's WorkOS, never the real one.
  mock.pendingPolls = Number.MAX_SAFE_INTEGER;
  const bridge = new HumanLayerBridge(session, mock.handoff(file), { workosOrigin: mock.origin, retryDelayMs: () => 0, defaultHost: "desktop" });
  t.after(async () => { bridge.close(); await session.close(BACKGROUND_CONTEXT); await mock.close(); await rm(directory, { recursive: true, force: true }); });
  return { mock, bridge, session, file };
}
type Sent = Record<string, unknown> & { firstSession: Record<string, unknown>; repositories: Record<string, unknown>[] };

test("a clear fix is a freeform task that starts implementing in auto, on the named host, with Slack muted", async (t) => {
  const { mock, bridge } = await fixture(t);
  const request = "Fix the typo in the web-app README\nIt says 'teh'.";
  const launched = await bridge.launch({ project: "web-app", request, workflow: "freeform", host: "Desktop" }, ids("a"));
  assert.equal(launched.status, "launched");
  assert.ok(launched.status === "launched");
  assert.deepEqual({ ...launched }, { status: "launched", task_id: ids("a").task_id, session_id: ids("a").session_id, project: "web-app",
    host: "desktop", workflow: "freeform", deep_link: `https://humanlayer.example.invalid/tasks/${ids("a").task_id}`, slack_notifications_muted: true });

  const [create] = mock.called(CREATE);
  const sent = create?.body as Sent;
  const name = "Fix the typo in the web-app README", slug = taskSlug(name, ids("a").task_id);
  assert.equal(slug, "fix-the-typo-in-the-web-app-readme-00a1");
  assert.deepEqual({ taskId: sent.taskId, workspaceId: sent.workspaceId, sessionId: sent.sessionId, eventId: sent.eventId, projectId: sent.projectId,
    name: sent.name, slug: sent.slug, taskContent: sent.taskContent, ticketDescription: sent.ticketDescription, workflowType: sent.workflowType },
  { taskId: ids("a").task_id, workspaceId: ids("a").task_id, sessionId: ids("a").session_id, eventId: ids("a").event_id, projectId: PROJECTS[0]?.id,
    name, slug, taskContent: request, ticketDescription: request, workflowType: "freeform" });
  for (const flag of ["autoAdvanceQuestionsToResearch", "autoAdvanceResearchToDesign", "autoAdvancePlanToWorktree",
    "autoAdvanceWorktreeToImplementation", "autoAdvanceImplementationToPr"]) assert.equal(sent[flag], false, flag);
  assert.deepEqual(sent.repositories, PROJECTS[0]?.repositories.map((repository) => ({ ...repository, branch: slug })),
    "The project's repositories go back unchanged, each on the task's branch");
  assert.deepEqual(sent.firstSession, { id: ids("a").session_id, eventId: ids("a").event_id, title: name, text: request,
    hostId: DESKTOP_HOST_ID, codingAgent: "claude", provider: "anthropic", model: "opus", permissionsMode: "auto", intent: "implementation" });
  assert.deepEqual(mock.called(UPDATE).map((update) => update.body), [{ taskId: ids("a").task_id, slackNotificationsMuted: true }]);
  assert.equal(mock.tasks.get(ids("a").task_id)?.slack_notifications_muted, true);

  // A replay sends the same IDs; HumanLayer answers already-exists and nothing new is made.
  const replayed = await bridge.launch({ project: "web-app", request, workflow: "freeform", host: "Desktop" }, ids("a"));
  assert.equal(replayed.status, "launched");
  assert.equal(mock.tasks.size, 1);

  const status = await bridge.status(ids("a").task_id);
  assert.ok(status.status === "found");
  assert.deepEqual(status.tasks[0]?.sessions, [{ session_id: ids("a").session_id, status: "ready_for_launch", host: "desktop",
    title: name, permissions_mode: "auto", error: null }]);
  assert.equal(status.tasks[0]?.slack_notifications_muted, true);
  assert.deepEqual(await bridge.status("01a00000-0000-7000-8000-0000000000ff"), { status: "not_found", task_id: "01a00000-0000-7000-8000-0000000000ff" });
});

test("larger work is an outline_only task whose first session researches in auto, reading the request from task.md", async (t) => {
  const { mock, bridge } = await fixture(t);
  const request = "Work out why the remote browser drops its session overnight";
  const launched = await bridge.launch({ project: "WEB-APP", request, workflow: "outline_only", host: "desktop" }, ids("b"));
  assert.ok(launched.status === "launched");
  assert.equal(launched.workflow, "outline_only");
  const sent = mock.called(CREATE)[0]?.body as Sent;
  const slug = taskSlug(taskName(request), ids("b").task_id);
  assert.equal(sent.workflowType, "outline_only");
  assert.equal(sent.taskContent, request);
  assert.deepEqual({ text: sent.firstSession.text, title: sent.firstSession.title, intent: sent.firstSession.intent, permissionsMode: sent.firstSession.permissionsMode },
    { text: `use the rpi:create-research skill for .humanlayer/tasks/${slug}`, title: `research: ${request}`, intent: "research", permissionsMode: "auto" });
  assert.deepEqual(DIRECT_REQUEST_LAUNCHES, {
    freeform: { workflowType: "freeform", intent: "implementation", permissionsMode: "auto" },
    outline_only: { workflowType: "outline_only", intent: "research", permissionsMode: "auto" },
  });
});

test("an ambiguous or unknown project, or an offline host, is a question and creates nothing", async (t) => {
  const { mock, bridge } = await fixture(t);
  const ambiguous = await bridge.launch({ project: "agent", request: "Fix the failing test", workflow: "freeform", host: "desktop" }, ids("c"));
  assert.ok(ambiguous.status === "needs_choice");
  assert.equal(ambiguous.reason, "ambiguous_project");
  assert.deepEqual(ambiguous.projects.map((project) => project.name), ["workspace", "chat-bot"]);
  const unknown = await bridge.launch({ project: "zeppelin", request: "Fix the failing test", workflow: "freeform", host: "desktop" }, ids("c"));
  assert.ok(unknown.status === "needs_choice");
  assert.equal(unknown.reason, "unknown_project");
  assert.deepEqual(unknown.projects.map((project) => project.name), ["web-app", "workspace", "chat-bot"], "Archived projects are not offered");
  assert.match(unknown.question, /does not create projects/);
  const asleep = await bridge.launch({ project: "chat-bot", request: "Run the iOS checks", workflow: "freeform", host: "laptop" }, ids("c"));
  assert.deepEqual(asleep, { status: "host_offline", host: "laptop", online_hosts: ["desktop"],
    question: "laptop is not online in HumanLayer. Launch on another host, or wait until laptop is back?" });
  assert.equal(mock.called(CREATE).length, 0);
  assert.equal(mock.called(UPDATE).length, 0);

  // A project named by one of its repositories, when only one project holds it, is found.
  mock.hosts = mock.hosts.map((host) => host.host_id === LAPTOP_HOST_ID ? { ...host, status: "online", seen_ago_ms: 0 } : host);
  const found = await bridge.launch({ project: "server", request: "Run the iOS checks", workflow: "freeform", host: LAPTOP_HOST_ID }, ids("d"));
  assert.ok(found.status === "launched");
  assert.equal(found.project, "workspace");
  assert.equal(found.host, "laptop", "A host named by its ID is found too");
  assert.equal((mock.called(CREATE)[0]?.body as Sent).firstSession.hostId, LAPTOP_HOST_ID);
});

test("the tools answer only main and side chats, reuse their IDs on replay, and turn an expired sign-in into a code to show", async (t) => {
  const { mock, bridge, session, file } = await fixture(t);
  const local = new HumanLayerBridge(session, mock.handoff(file));
  assert.equal(local.defaultHost, hostname(), "Without a request naming one, a task runs on this coordinator's machine, as HumanLayer names it");
  local.close();
  const executions = new Executions();
  const binding = { cwd: "/", hosts: [], call: async () => { throw new Error("no host call is expected"); } };
  executions.bind(ROOT_CONVERSATION_ID.toString(), binding);
  executions.bind("41", { ...binding, role: "worker" });
  executions.bind("42", { ...binding, role: "sidechat" });
  const tools = createHumanLayerTools(bridge, executions);
  assert.deepEqual((tools.tools ?? []).map((tool) => tool.name), [...CODING_TASK_TOOLS]);
  const memos = new Map<string, unknown>();
  const run = async (name: string, conversation: string, args: Record<string, unknown>) => {
    const tool = (tools.tools ?? []).find((candidate) => candidate.name === name);
    assert.ok(tool);
    const api = { conversationId: { toString: () => conversation },
      memo: async (key: string, candidate: unknown) => { if (!memos.has(key)) memos.set(key, candidate); return memos.get(key); } } as unknown as ToolExecutionApi;
    const result = await tool.execute(args as never, api, BACKGROUND_CONTEXT as Context);
    const part = result.output?.[0];
    return { isError: result.isError === true, value: JSON.parse(part !== undefined && part.type === "text" ? part.text : "null") as Record<string, unknown> };
  };
  await assert.rejects(run("coding_task_launch", "41", { project: "web-app", request: "Fix the typo" }), /main conversation or a side chat/);
  await assert.rejects(run("coding_task_status", "41", {}), /main conversation or a side chat/);
  assert.equal(mock.requests.length, 0, "A delegated task reaches nothing");

  const first = await run("coding_task_launch", ROOT_CONVERSATION_ID.toString(), { project: "web-app", request: "Fix the typo in the web-app README" });
  assert.equal(first.isError, false);
  assert.deepEqual([first.value.status, first.value.project, first.value.host, first.value.workflow], ["launched", "web-app", "desktop", "freeform"]);
  const again = await run("coding_task_launch", ROOT_CONVERSATION_ID.toString(), { project: "web-app", request: "Fix the typo in the web-app README" });
  assert.equal(again.value.task_id, first.value.task_id, "The memoized IDs make a replay find the same task");
  assert.equal(mock.tasks.size, 1);
  const status = await run("coding_task_status", "42", {});
  assert.deepEqual((status.value.tasks as { task_id: string }[]).map((task) => task.task_id), [first.value.task_id]);
  assert.deepEqual(status.value.humanlayer, { state: "ok" });

  for (const token of mock.accessTokens) mock.accessTokens.delete(token);
  mock.refreshRefused = true;
  const expired = await run("coding_task_status", ROOT_CONVERSATION_ID.toString(), {});
  assert.equal(expired.isError, true);
  assert.equal(expired.value.status, "sign_in_needed");
  assert.match(String(expired.value.sign_in_url), /^https:\/\/auth\.example\.invalid\/activate/);
  assert.equal(typeof expired.value.code, "string");
});

test("only an assistant coordinator offers Coding task tools, and only to main and side chats", () => {
  const empty = (name: string): Extension => defineExtension({ name });
  const humanlayerTools = empty("humanlayer-coding-tasks");
  // Placeholder extensions: only which toolsets select the Coding task tools is under test.
  const base = { guidance: empty("guidance"),
    tools: { host: empty("host"), main: empty("main"), worker: empty("worker"), agent: empty("agent"), legacy: empty("legacy") },
    sourceTools: { main: empty("source-main"), worker: empty("source-worker") },
    resourceTools: { main: empty("resource-main"), worker: empty("resource-worker") },
    browserTools: empty("browser"), jobTools: empty("jobs"), goalTools: empty("goals"), humanlayerTools } as unknown as Parameters<typeof createToolsets>[0];
  const assistant = createToolsets({ ...base, profile: "assistant" });
  for (const role of TOOL_ROLES) assert.equal(assistant[role].includes(humanlayerTools), role === "main" || role === "sidechat", role);
  for (const toolsets of [createToolsets({ ...base, profile: "full" }), createToolsets(base), createToolsets({ ...base, profile: "assistant", humanlayerTools: undefined })]) {
    for (const role of TOOL_ROLES) assert.equal(toolsets[role].includes(humanlayerTools), false, role);
  }
});

test("a first launch on a host that never placed the project's repositories saves the unknown ones as managed clones and keeps saved checkouts", async (t) => {
  const { mock, bridge } = await fixture(t);
  const first = await bridge.launch({ project: "workspace", request: "Wire the server to the agent", workflow: "freeform", host: "desktop" }, ids("e"));
  assert.ok(first.status === "launched", JSON.stringify(first));
  assert.deepEqual(first.new_managed_clones, ["github.example.invalid/example/agent", "github.example.invalid/example/server"]);
  assert.deepEqual(mock.called(SOURCES_UPSERT).map((request) => request.body), [{ projectId: PROJECTS[1]?.id, hostId: DESKTOP_HOST_ID, sources: {
    "github.example.invalid/example/agent": { kind: "managed_clone" }, "github.example.invalid/example/server": { kind: "managed_clone" },
    "github.example.invalid/example/web-app": { kind: "filesystem", path: "~/code/web-app" } } }]);
  const order = mock.requests.map((request) => request.path);
  assert.ok(order.indexOf(SOURCES_UPSERT) < order.indexOf(CREATE), "The sources are saved before the task is created");

  const second = await bridge.launch({ project: "workspace", request: "Add a health check", workflow: "freeform", host: "desktop" }, ids("f"));
  assert.ok(second.status === "launched");
  assert.equal(second.new_managed_clones, undefined);
  assert.equal(mock.called(SOURCES_GET).length, 2);
  assert.equal(mock.called(SOURCES_UPSERT).length, 1, "A host that knows every repository is left as it is");
});

test("a host whose last heartbeat is 30 seconds old is not online, though HumanLayer has not marked it offline yet", async (t) => {
  const { mock, bridge } = await fixture(t);
  const seen = (ago: number) => { mock.hosts = mock.hosts.map((host) => host.host_id === DESKTOP_HOST_ID ? { ...host, seen_ago_ms: ago } : host); };
  seen(31_000);
  const stale = await bridge.launch({ project: "web-app", request: "Fix the typo", workflow: "freeform", host: "desktop" }, ids("a"));
  assert.deepEqual(stale, { status: "host_offline", host: "desktop", online_hosts: [],
    question: "desktop is not online in HumanLayer. Launch on another host, or wait until desktop is back?" });
  assert.equal(mock.called(CREATE).length, 0);
  seen(25_000);
  assert.equal((await bridge.launch({ project: "web-app", request: "Fix the typo", workflow: "freeform", host: "desktop" }, ids("a"))).status, "launched");
});

test("a host that reported no name is skipped by name and found by its ID, and breaks neither launch nor status", async (t) => {
  const { mock, bridge } = await fixture(t);
  const unnamed = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  mock.hosts = [...mock.hosts, { host_id: unnamed, user_id: USER_ID, host_name: null, status: "online", seen_ago_ms: 0 },
    { host_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", user_id: OTHER_USER_ID, host_name: null, status: "online", seen_ago_ms: 0 }];
  const named = await bridge.launch({ project: "web-app", request: "Fix the typo", workflow: "freeform", host: "desktop" }, ids("a"));
  assert.ok(named.status === "launched", JSON.stringify(named));
  assert.equal(named.host, "desktop");
  const byId = await bridge.launch({ project: "chat-bot", request: "Answer faster", workflow: "freeform", host: unnamed }, ids("b"));
  assert.ok(byId.status === "launched", JSON.stringify(byId));
  assert.equal(byId.host, unnamed);
  const asleep = await bridge.launch({ project: "chat-bot", request: "Answer faster", workflow: "freeform", host: "laptop" }, ids("c"));
  assert.ok(asleep.status === "host_offline");
  assert.deepEqual(asleep.online_hosts, [unnamed, "desktop"]);
  const status = await bridge.status(undefined);
  assert.ok(status.status === "found");
  assert.deepEqual(status.tasks.flatMap((task) => task.sessions.map((session) => session.host)).sort(), ["desktop", unnamed].sort());
  assert.equal(bridge.health().state, "ok");
});

test("a task ID that is not a UUID is not found without asking HumanLayer, whose filter would fail with a 500", async (t) => {
  const { mock, bridge } = await fixture(t);
  assert.deepEqual(await bridge.status("fix-the-typo-00a1"), { status: "not_found", task_id: "fix-the-typo-00a1" });
  assert.equal(mock.called("/rpc/api/v1/sync/v2/tasks").length, 0);
  assert.equal(bridge.health().state, "ok");
});
