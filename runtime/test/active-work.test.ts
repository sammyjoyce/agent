import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerHttp2Session, type ServerHttp2Stream } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { buildActiveWork } from "../src/active-work.js";
import type { ActiveWorkItem } from "../src/generated/ActiveWorkItem.js";
import type { TaskAgentRecord } from "../src/generated/TaskAgentRecord.js";
import type { TaskGraphActor } from "../src/generated/TaskGraphActor.js";
import type { TaskGraphNode } from "../src/generated/TaskGraphNode.js";
import type { TaskGraphSnapshot } from "../src/generated/TaskGraphSnapshot.js";
import type { TaskRecord } from "../src/generated/TaskRecord.js";
import { Notifications } from "../src/notifications.js";
import { watchConversationWorking } from "../src/main_observation.js";
import { readTaskGraph, watchTaskGraph } from "../src/task-graph.js";
import { openBridgeHarness } from "./bridge-harness.js";
import { heldCall, host, open, type App } from "./delegation.js";
import { until } from "./fixtures/until.js";
import { fixtureModel } from "./model.js";

test("bridge observe_main with task_graph:true and watch_task_graph emit snapshots and detach cleanly", { timeout: 25_000 }, async (t) => {
  const bridge = await openBridgeHarness(t, {});
  try {
    bridge.send(3, { type: "observe_main", input_ids: [], task_graph: true });
    await bridge.waitFor("observe_main ready and task_graph", () =>
      bridge.frames.some((frame) => frame.id === 3 && frame.event.type === "main_ready")
      && bridge.frames.some((frame) => frame.id === 3 && frame.event.type === "task_graph"));
    bridge.send(3, { type: "detach_main" });
    const observeEvents = await bridge.collect(3);
    assert.ok(observeEvents.some((event) => event.type === "main_ready" && event.active_work === true));
    assert.ok(observeEvents.some((event) => event.type === "task_graph"));

    bridge.send(4, { type: "watch_task_graph" });
    await bridge.waitFor("watch_task_graph snapshot", () => bridge.frames.some((frame) => frame.id === 4 && frame.event.type === "task_graph"));
    bridge.send(4, { type: "detach_task_graph" });
    const watchEvents = await bridge.collect(4);
    assert.ok(watchEvents.some((event) => event.type === "task_graph"));
    assert.equal(watchEvents.at(-1)?.type, "done");
  } finally {
    await bridge.close();
  }
});

const MAIN = ROOT_CONVERSATION_ID.toString();
const actors = new Map<string, TaskGraphActor>([[MAIN, { type: "main" }]]);
const RETRY_AT = Date.UTC(2100, 0, 1);
const streaming: TaskGraphNode["state"] = { status: "running", phase: "request" };

function liveNode(id: number, conversationId: string, kind: TaskGraphNode["kind"], state: TaskGraphNode["state"],
  rest: Partial<TaskGraphNode> = {}): TaskGraphNode {
  return { id, conversation_id: conversationId, owner: null, background: false, abort_requested: false, state, blocked: null,
    conversations: [], kind, started_at: 1000 + id, ...rest };
}
const backgroundNode = (id: number, conversationId: string, name: string, state: TaskGraphNode["state"]) =>
  liveNode(id, conversationId, { type: "other", name }, state, { background: true });
const turnNode = (id: number, conversationId: string, state: TaskGraphNode["state"] = streaming) => liveNode(id, conversationId, { type: "generation" }, state);
const sleepingPushSender = backgroundNode(21, MAIN, "agent.notifications", { status: "sleeping", phase: "deliver", until: RETRY_AT });
const shown = (work: readonly ActiveWorkItem[]) => work.map((item) => [item.title, item.status, item.started_at]);

function taskRecord(id: string, conversationId: string, title: string, rest: Partial<TaskRecord> = {}): TaskRecord {
  return { id, conversation_id: conversationId, title, outcome: "Finish the invented work", summary: "", model: null, state: { state: "open" },
    worker: { state: "unassigned" }, sources: [], pending: [], agents: [], started_at: 900, updated_at: 900, ...rest };
}

const backgroundNodesOfMain: Array<[string, TaskGraphNode]> = [
  ["the push sender while it sends", backgroundNode(21, MAIN, "agent.notifications", { status: "running", phase: "deliver" })],
  ["the push sender asleep until its retry", sleepingPushSender],
  ["the placement of a held notice", backgroundNode(21, MAIN, "agent.notice_context.place", { status: "running", phase: "place" })],
  ["the scheduler", backgroundNode(21, MAIN, "agent.background", { status: "running", phase: "execute" })],
  ["a compaction that outlives its turn", backgroundNode(21, MAIN, "pi.compaction", { status: "running", phase: "summarize" })],
];
for (const [label, node] of backgroundNodesOfMain) {
  test(`${label} alone in the main conversation gives no active work row`, () => {
    assert.deepEqual(buildActiveWork([node], [], actors), []);
  });
}

const turnsOfMain: Array<[string, TaskGraphNode[], ActiveWorkItem["status"]]> = [
  ["streams", [turnNode(30, MAIN)], "running"],
  ["calls a tool", [turnNode(30, MAIN, { status: "waiting", phase: "tools", on: [31], policy: "all_settled" }),
    liveNode(31, MAIN, { type: "tool", name: "exec" }, { status: "running", phase: "run" }, { owner: 30 })], "running"],
  ["waits for a compaction it needs", [turnNode(30, MAIN, { status: "waiting", phase: "prepare", on: [31], policy: "all_settled" }),
    liveNode(31, MAIN, { type: "other", name: "pi.compaction" }, { status: "running", phase: "summarize" }, { owner: 30 })], "running"],
  ["sleeps until it retries the model", [turnNode(30, MAIN, { status: "sleeping", phase: "retry", until: RETRY_AT })], "waiting_external"],
];
for (const [label, turn, status] of turnsOfMain) {
  test(`a turn of the main chat that ${label} gives the Main row, timed from the turn and not from an older push sender`, () => {
    assert.deepEqual(shown(buildActiveWork([sleepingPushSender, ...turn], [], actors)), [["Main", status, 1030]]);
  });
}

test("a node of the main conversation that is not a background node gives the Main row, whatever its kind", () => {
  const manualCompaction = liveNode(30, MAIN, { type: "other", name: "pi.compaction" }, { status: "running", phase: "summarize" });
  assert.deepEqual(shown(buildActiveWork([sleepingPushSender, manualCompaction], [], actors)), [["Main", "running", 1030]]);
});

test("a background compaction in the conversation of a task that waits for the owner leaves the task waiting", () => {
  const task = taskRecord("task-fee", "40", "Fee approval",
    { summary: "Approve the invented fee?", state: { state: "waiting", actor: "Owner", next_check: null, target: "owner" } });
  const work = buildActiveWork([backgroundNode(41, "40", "pi.compaction", { status: "running", phase: "summarize" })], [task], actors);
  assert.deepEqual(shown(work), [["Fee approval", "waiting_owner", 900]]);
});

test("a current owner question stays visible beside a running child", () => {
  const child: TaskAgentRecord = { id: "review", conversation_id: "41", title: "Review", outcome: "Check the fee", summary: "",
    model: null, state: { state: "open" }, worker: { state: "unassigned" }, pending: [], updated_at: 900 };
  const task = taskRecord("task-fee", "40", "Fee approval", { agents: [child], summary: "Approve the fee?",
    state: { state: "waiting", actor: "Owner", next_check: null, target: "owner" } });
  const [row] = buildActiveWork([turnNode(42, "41")], [task], actors);
  assert.equal(row?.status, "waiting_owner");
  assert.equal(row.detail, "Approve the fee?");
  assert.equal(row.children?.[0]?.status, "running");
});

test("a job's turn beside an older background compaction and the scheduler gives one row, the job, timed from the turn", () => {
  const job = taskRecord("task-count", "50", "Nightly count", { sources: [{ provider: "scheduled_jobs", account: "local", thread_id: "nightly-count" }] });
  const work = buildActiveWork([
    backgroundNode(11, MAIN, "agent.background", { status: "running", phase: "execute" }),
    backgroundNode(51, "50", "pi.compaction", { status: "sleeping", phase: "retry", until: RETRY_AT }),
    turnNode(52, "50"),
  ], [job], actors);
  assert.deepEqual(work.map((item) => [item.title, item.status, item.is_job, item.started_at]), [["Nightly count", "running", true, 1052]]);
});

test("a background compaction alone gives no row for a child agent, its idle task or a conversation of no task", () => {
  const agent: TaskAgentRecord = { id: "review", conversation_id: "71", title: "Review", outcome: "Review the invented change", summary: "",
    model: null, state: { state: "open" }, worker: { state: "unassigned" }, pending: [], updated_at: 900 };
  const work = buildActiveWork([
    backgroundNode(72, "71", "pi.compaction", { status: "running", phase: "summarize" }),
    backgroundNode(81, "80", "pi.compaction", { status: "running", phase: "summarize" }),
  ], [taskRecord("task-board", "70", "Board review", { agents: [agent] })], actors);
  assert.deepEqual(work, []);
});

const NOW = Date.UTC(2026, 11, 15, 12);
const DAY = 24 * 60 * 60 * 1000;
const waitingOnOwner = (since?: number): TaskRecord["state"] =>
  ({ state: "waiting", actor: "Owner", next_check: null, target: "owner", ...(since === undefined ? {} : { since }) });

test("only a row that waits on the owner carries its wait, which turns stale at seven days", () => {
  const work = buildActiveWork([turnNode(61, "60")], [
    taskRecord("task-fresh", "40", "Fee approval", { state: waitingOnOwner(NOW - 7 * DAY + 1) }),
    taskRecord("task-week", "50", "Lease renewal", { state: waitingOnOwner(NOW - 7 * DAY) }),
    taskRecord("task-ci", "70", "CI build", { state: { state: "waiting", actor: "CI", next_check: null, target: "external", since: NOW - 14 * DAY } }),
    taskRecord("task-busy", "60", "Board review", { state: waitingOnOwner(NOW - 14 * DAY) }),
  ], actors, undefined, NOW);
  assert.deepEqual(work.map((item) => [item.title, item.status, item.owner_wait]), [
    ["Board review", "running", undefined],
    ["Fee approval", "waiting_owner", { since: NOW - 7 * DAY + 1, stale: false }],
    ["Lease renewal", "waiting_owner", { since: NOW - 7 * DAY, stale: true }],
    ["CI build", "waiting_external", undefined],
  ]);
});

test("fresh owner waits sort above stale ones and the newest wait comes first in each, whenever their tasks started", () => {
  const work = buildActiveWork([], [
    taskRecord("task-a", "40", "Oldest stale", { started_at: 100, state: waitingOnOwner(NOW - 30 * DAY) }),
    taskRecord("task-b", "41", "Newer stale", { started_at: 200, state: waitingOnOwner(NOW - 8 * DAY) }),
    taskRecord("task-c", "42", "Older fresh", { started_at: 50, state: waitingOnOwner(NOW - 3 * DAY) }),
    taskRecord("task-d", "43", "Newest fresh", { started_at: 10, state: waitingOnOwner(NOW - 60_000) }),
  ], actors, undefined, NOW);
  assert.deepEqual(work.map((item) => item.title), ["Newest fresh", "Older fresh", "Newer stale", "Oldest stale"]);
  assert.deepEqual(work.map((item) => item.started_at), [10, 50, 200, 100], "Each row keeps the start older clients show");
});

test("a task record saved before waits recorded their start still projects, from its last update", () => {
  const legacy = taskRecord("task-legacy", "40", "Lease renewal", { updated_at: NOW - 10 * DAY, state: waitingOnOwner() });
  assert.deepEqual(buildActiveWork([], [legacy], actors, undefined, NOW).map((item) => [item.status, item.owner_wait]),
    [["waiting_owner", { since: NOW - 10 * DAY, stale: true }]]);
});

test("a quiet Needs you observer moves the request to older requests at seven days without another commit", { timeout: 10_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-owner-wait-watch-"));
  await chmod(dir, 0o700);
  const app = await open(dir);
  try {
    const task = await app.tasks.create({ title: "Lease renewal", outcome: "Review the lease" });
    // A standby clock one second behind the writer refreshes once before the deadline.
    await app.tasks.update(task.id, (record) => { record.state = waitingOnOwner(NOW + 1000); });
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
    const seen: boolean[] = [];
    let notify: () => void;
    let fail: (error: unknown) => void;
    const stale = new Promise<void>((resolve, reject) => { notify = resolve; fail = reject; });
    const detach = await watchTaskGraph(app.tasks, (graph) => {
      const wait = graph.work.find((row) => row.task_id === task.id)?.owner_wait;
      if (wait !== undefined) seen.push(wait.stale);
      if (wait?.stale) notify();
    }, (error) => fail(error));
    try {
      assert.deepEqual(seen, [false]);
      t.mock.timers.tick(7 * DAY);
      await readTaskGraph(app.tasks);
      assert.deepEqual(seen, [false]);
      t.mock.timers.tick(1000);
      await stale;
      assert.deepEqual(seen, [false, true]);
    } finally {
      t.mock.timers.reset();
      await detach();
    }
  } finally {
    await app.session.close(BACKGROUND_CONTEXT);
    await rm(dir, { recursive: true, force: true });
  }
});

test("bridge dismiss_owner_waits answers for each request, and a watch_task_graph observer gets a snapshot without the dismissed row", { timeout: 30_000 }, async (t) => {
  const seeded: TaskRecord[] = [];
  const bridge = await openBridgeHarness(t, {}, async (directory) => {
    const app = await open(directory);
    try {
      for (const [title, summary] of [["Fee approval", "Approve the invented fee?"], ["Lease renewal", "Sign the invented lease?"]] as const) {
        const task = await app.tasks.create({ title, outcome: title });
        seeded.push(await app.tasks.update(task.id, (record) => { record.summary = summary; record.state = waitingOnOwner(); }));
        await new Promise<void>((resolve) => setTimeout(resolve, 3));
      }
    } finally { await app.session.close(BACKGROUND_CONTEXT); }
  });
  const [fee, lease] = seeded;
  assert.ok(fee !== undefined && lease !== undefined);
  const snapshots = () => bridge.frames.flatMap((frame) => frame.id === 3 && frame.event.type === "task_graph" ? [frame.event.graph.work] : []);
  const waits = (work: readonly ActiveWorkItem[]) => work.map((item) => [item.task_id, item.owner_wait?.since]);
  try {
    bridge.send(3, { type: "watch_task_graph" });
    await bridge.waitFor("a snapshot with both requests", () => snapshots().length > 0);
    assert.deepEqual(waits(snapshots().at(-1) ?? []), [[lease.id, lease.updated_at], [fee.id, fee.updated_at]], "The newer request comes first");

    bridge.send(4, { type: "dismiss_owner_waits", origin: "ios", reason: "Paid by hand",
      waits: [{ task_id: fee.id, since: fee.updated_at }, { task_id: lease.id, since: lease.updated_at - 1 }] });
    const answered = await bridge.collect(4);
    assert.deepEqual(answered, [{ type: "owner_waits_dismissed", results: [{ task_id: fee.id, outcome: "dismissed" }, { task_id: lease.id, outcome: "changed" }] },
      { type: "done" }]);
    await bridge.waitFor("a snapshot without the dismissed request", () => JSON.stringify(waits(snapshots().at(-1) ?? [])) === JSON.stringify([[lease.id, lease.updated_at]]));

    bridge.send(5, { type: "read_task", task_id: fee.id });
    const read = (await bridge.collect(5)).find((event) => event.type === "task");
    assert.ok(read?.type === "task" && read.task.state.state === "resolved");
    assert.deepEqual(read.task.state.dismissal?.actor, { type: "owner", origin: "ios" });

    bridge.send(6, { type: "dismiss_owner_waits", sender_conversation_id: "987654", waits: [{ task_id: lease.id }] });
    const refused = await bridge.collect(6);
    assert.equal(refused[0]?.type, "failure", "A sender the coordinator cannot place is refused");

    bridge.send(3, { type: "detach_task_graph" });
    await bridge.collect(3);
  } finally {
    await bridge.close();
  }
});

const pushSender = (graph: TaskGraphSnapshot, status: TaskGraphNode["state"]["status"]) => graph.nodes.find((node) =>
  node.kind.type === "other" && node.kind.name === "agent.notifications" && node.state.status === status);
const mainTurn = (graph: TaskGraphSnapshot) => graph.nodes.find((node) => node.kind.type === "generation" && node.conversation_id === MAIN);
async function graphWhen(app: App, reached: (graph: TaskGraphSnapshot) => boolean, message: string): Promise<TaskGraphSnapshot> {
  let graph = await readTaskGraph(app.tasks);
  await until(async () => reached(graph = await readTaskGraph(app.tasks)), message);
  return graph;
}

test("the push sender makes no active work row while it sends or sleeps, and the Main row lasts as long as the turn", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-active-work-push-")); await chmod(directory, 0o700);
  const key = join(directory, "AuthKey.p8");
  await writeFile(key, generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  const server = createServer(), sessions = new Set<ServerHttp2Session>(), pushes: ServerHttp2Stream[] = [];
  server.on("session", (session) => { sessions.add(session); session.on("error", () => {}); session.once("close", () => sessions.delete(session)); });
  server.on("stream", (stream: ServerHttp2Stream) => { stream.on("error", () => {}); stream.resume(); stream.once("end", () => pushes.push(stream)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address !== null && typeof address === "object");
  const answer = (push: ServerHttp2Stream | undefined, status: number) => { assert.ok(push); push.respond({ ":status": status }); push.end(); };
  const app = await open(directory);
  const notifications = new Notifications(app.session, app.registry, { team_id: "TEAM000001", key_id: "KEY0000001", topic: "dev.example.Agent",
    key_file: key, environment: "sandbox" }, `http://127.0.0.1:${address.port}`);
  let releaseMain = () => {};
  try {
    const root = await app.session.root(BACKGROUND_CONTEXT);
    releaseMain = app.executions.bind(root.id.toString(), { model: fixtureModel, cwd: host.cwd, hosts: [], call: async () => ({ type: "written" }) });
    await root.configure({ model: { provider: "openai", modelId: "fixture" }, extensions: [app.tools.main] }, BACKGROUND_CONTEXT);
    assert.equal(await notifications.start(), true);
    await notifications.request({ type: "register", installation_id: "11111111-1111-4111-8111-111111111111", token: "01ab".repeat(24) });
    await app.session.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: AssistantEntry.kind, model: [fauxAssistantMessage("An invented reply")] }), BACKGROUND_CONTEXT);
    app.session.resume();

    const sending = await graphWhen(app, (graph) => pushes.length === 1 && pushSender(graph, "running") !== undefined, "The push sender must send the reply");
    assert.deepEqual(sending.work, [], "A push in flight is not work of the main chat");

    answer(pushes[0], 503);
    const asleep = await graphWhen(app, (graph) => pushSender(graph, "sleeping") !== undefined, "The push sender must sleep until its retry");
    assert.deepEqual(asleep.work, [], "A push that waits for its retry is not work of the main chat");

    const held = heldCall("An invented answer"); app.faux.setResponses([held.step]);
    const submission = await root.submit({ type: "input", content: "Count the invented stock." }, BACKGROUND_CONTEXT);
    await held.started;
    const during = await graphWhen(app, (graph) => mainTurn(graph)?.started_at !== undefined, "The turn of the main chat must be live");
    const sender = pushSender(during, "sleeping"), turn = mainTurn(during);
    assert.ok(sender?.started_at !== undefined && turn?.started_at !== undefined && sender.started_at < turn.started_at,
      "The sleeping push sender must be older than the turn");
    assert.deepEqual(shown(during.work), [["Main", "running", turn.started_at]]);

    held.release();
    assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
    const after = await graphWhen(app, (graph) => pushes.length === 2 && pushSender(graph, "running") !== undefined && mainTurn(graph) === undefined,
      "The answer of the turn must be pushed");
    assert.deepEqual(after.work, [], "The Main row must leave with the turn while the push of its answer is in flight");
    answer(pushes[1], 200);
  } finally {
    releaseMain(); notifications.close(); await app.session.close(BACKGROUND_CONTEXT);
    for (const session of sessions) session.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("watchConversationWorking tracks isRunning, emits for background turns, and defers idle when a live client owns the turn", { timeout: 25_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-watch-working-"));
  await chmod(directory, 0o700);
  const app = await open(directory);
  let releaseMain = () => {};
  let stopWorking = () => {};
  try {
    const root = await app.session.root(BACKGROUND_CONTEXT);
    releaseMain = app.executions.bind(root.id.toString(), { model: fixtureModel, cwd: host.cwd, hosts: [], call: async () => ({ type: "written" }) });
    await root.configure({ model: { provider: "openai", modelId: "fixture" }, extensions: [app.tools.main] }, BACKGROUND_CONTEXT);

    let liveOwner = false;
    const states: boolean[] = [];
    const watch = await watchConversationWorking(app.session, root, () => liveOwner, (event) => {
      if (event.type === "conversation_state") states.push(event.working);
    });
    stopWorking = () => watch.close();
    assert.equal(watch.isRunning(), false);

    const held = heldCall("Background wake answer");
    app.faux.setResponses([held.step]);
    const submission = await root.submit({ type: "input", content: "Run a background wake." }, BACKGROUND_CONTEXT);
    await held.started;
    await until(() => states.includes(true), "working: true must arrive while the turn is running");
    assert.equal(watch.isRunning(), true);
    assert.deepEqual(states, [true]);

    held.release();
    assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
    await until(() => states.length >= 2, "working: false must arrive when the background turn ends");
    assert.equal(watch.isRunning(), false);
    assert.deepEqual(states, [true, false]);

    // When a live client turn owns the conversation, watchConversationWorking must suppress
    // premature working: false on endRun so worker_idle remains the single terminal boundary.
    liveOwner = true;
    const heldLive = heldCall("Live owned answer");
    app.faux.setResponses([heldLive.step]);
    const liveSubmission = await root.submit({ type: "input", content: "Run a live owned turn." }, BACKGROUND_CONTEXT);
    await heldLive.started;
    await until(() => states.length >= 3, "working: true must arrive when the second turn starts");
    assert.equal(watch.isRunning(), true);
    heldLive.release();
    assert.equal((await liveSubmission.wait(BACKGROUND_CONTEXT)).status, "done");
    await until(() => !watch.isRunning(), "watch must report idle once the run ends");
    assert.deepEqual(states, [true, false, true]);
  } finally {
    stopWorking();
    releaseMain();
    await app.session.close(BACKGROUND_CONTEXT);
    await rm(directory, { recursive: true, force: true });
  }
});

test("observe_main emits conversation_state working:true before output and preserves busy state across back-to-back turns", { timeout: 25_000 }, async (t) => {
  const gateDir = await mkdtemp(join(tmpdir(), "agent-working-gate-"));
  const gateA = join(gateDir, "release-a");
  const gateB = join(gateDir, "release-b");
  const bridge = await openBridgeHarness(t, {
    "Check status": [{ text: "Main answer A.", after: gateA }],
    "Follow status": [{ text: "Main answer B.", after: gateB }],
  });
  try {
    bridge.send(3, { type: "observe_main", input_ids: [], task_graph: true });
    await bridge.waitFor("observe_main idle", () =>
      bridge.frames.some((frame) => frame.id === 3 && frame.event.type === "worker_idle"));
    const idleBefore = bridge.frames.filter((frame) => frame.id === 3).length;

    bridge.send(4, { type: "main_input", input_id: "main-spin-1", input: "Check status", mode: "steer" });
    await bridge.waitFor("observe_main working:true while model is still held", () =>
      bridge.frames.filter((frame) => frame.id === 3).slice(idleBefore)
        .some((frame) => frame.event.type === "conversation_state" && frame.event.working === true));
    assert.equal(
      bridge.frames.filter((frame) => frame.id === 3).slice(idleBefore).some((frame) => frame.event.type === "answer"),
      false,
      "working:true must arrive before the model emits any answer",
    );

    await writeFile(gateA, "go");
    await bridge.waitFor("first answer observed on observe_main", () =>
      bridge.frames.filter((frame) => frame.id === 3).slice(idleBefore)
        .some((frame) => frame.event.type === "answer" && frame.event.text.includes("Main answer A.")));

    // Immediately fire a second turn while the first turn is completing so any stale worker_idle
    // from turn 1 cannot clobber turn 2's working:true.
    bridge.send(5, { type: "main_input", input_id: "main-spin-2", input: "Follow status", mode: "steer" });
    await bridge.waitFor("second input placed while gateB holds turn 2", () =>
      bridge.frames.filter((frame) => frame.id === 3).slice(idleBefore)
        .some((frame) => frame.event.type === "input_placed" && frame.event.input_id === "main-spin-2"));
    const busyStatesWhileGateBHeld = bridge.frames
      .filter((frame) => frame.id === 3)
      .slice(idleBefore)
      .flatMap((frame) => {
        if (frame.event.type === "conversation_state") return [frame.event.working];
        if (frame.event.type === "worker_idle") return [false];
        return [];
      });
    assert.equal(
      busyStatesWhileGateBHeld.at(-1),
      true,
      `observe_main must stay working:true while turn 2 is held, got states: ${JSON.stringify(busyStatesWhileGateBHeld)}`,
    );

    await writeFile(gateB, "go");
    await Promise.all([bridge.collect(4), bridge.collect(5)]);
    await bridge.waitFor("observe_main post-turn idle after second answer", () => {
      const events = bridge.frames.filter((frame) => frame.id === 3).slice(idleBefore).map((frame) => frame.event);
      const secondAnswerIndex = events.findIndex((event) => event.type === "answer" && event.text.includes("Main answer B."));
      const lastIdleIndex = events.findLastIndex((event) => event.type === "worker_idle");
      return secondAnswerIndex >= 0 && lastIdleIndex > secondAnswerIndex;
    });

    const turnEvents = bridge.frames.filter((frame) => frame.id === 3).slice(idleBefore).map((frame) => frame.event);
    const workingIndex = turnEvents.findIndex((event) => event.type === "conversation_state" && event.working === true);
    const firstAnswerIndex = turnEvents.findIndex((event) => event.type === "answer" && event.text.includes("Main answer A."));
    const secondAnswerIndex = turnEvents.findIndex((event) => event.type === "answer" && event.text.includes("Main answer B."));
    const idleIndex = turnEvents.findLastIndex((event) => event.type === "worker_idle");
    assert.ok(workingIndex >= 0 && firstAnswerIndex > workingIndex, "working:true must precede the first answer");
    assert.equal(
      turnEvents.slice(workingIndex, firstAnswerIndex).some((event) => event.type === "conversation_state" && !event.working),
      false,
      "no premature working:false may precede the first answer",
    );
    assert.ok(idleIndex > secondAnswerIndex, "worker_idle must follow the final answer");

    bridge.send(3, { type: "detach_main" });
    await bridge.collect(3);
  } finally {
    await bridge.close();
    await rm(gateDir, { recursive: true, force: true });
  }
});
