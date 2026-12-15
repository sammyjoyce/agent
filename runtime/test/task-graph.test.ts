import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineSignal, defineTask, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { DEFAULT_MODEL } from "../src/models.js";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { fixtureModel } from "./model.js";
import { validEvent } from "../src/protocol.js";
import { buildActiveWork } from "../src/active-work.js";
import { readTaskGraph, TASK_GRAPH_BYTE_LIMIT, TASK_GRAPH_NODE_LIMIT, watchTaskGraph } from "../src/task-graph.js";
import type { HostCommand } from "../src/generated/HostCommand.js";
import type { HostResult } from "../src/generated/HostResult.js";
import type { RuntimeCommand } from "../src/generated/RuntimeCommand.js";
import type { RuntimeEvent } from "../src/generated/RuntimeEvent.js";
import type { RuntimeEventKind } from "../src/generated/RuntimeEventKind.js";
import type { TaskGraphActor } from "../src/generated/TaskGraphActor.js";
import type { TaskGraphNode } from "../src/generated/TaskGraphNode.js";
import type { TaskGraphSnapshot } from "../src/generated/TaskGraphSnapshot.js";
import type { TaskRecord } from "../src/generated/TaskRecord.js";
import type { WorkerRef } from "../src/generated/WorkerRef.js";
import { binding, host, open, within } from "./delegation.js";
import type { ModelQueue } from "./fixtures/coordinator-runtime.js";

type HostCall = { id: number; call_id: string; command: HostCommand };
function unwrapOnNode(command: HostCommand): HostCommand { return command.type === "on_node" ? unwrapOnNode(command.command) : command; }

test("the task graph request joins live generations and tool calls with main, task and agent identity", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-graph-")); await chmod(directory, 0o700);
  const queue = join(directory, "responses.json");
  const hold = { tool: "exec", args: { program: "sleep", args: ["600"] } };
  await writeFile(queue, JSON.stringify({
    "fixture-graph-main": [
      { tool: "delegate_task", args: { input: "fixture-graph-delegate: inspect the board", title: "Board review", outcome: "Verify the board change" } },
      { text: "Delegated the board review." },
    ],
    "fixture-graph-delegate": [
      { tool: "spawn_agent", args: { title: "Review", outcome: "Review the bounded change", input: "fixture-graph-agent: review the change" } },
      hold,
    ],
    "fixture-graph-agent": [hold],
    "fixture-graph-second": [{ tool: "delegate_task", args: { input: "fixture-graph-other: audit the connector", title: "Connector audit",
      outcome: "Audit the connector", new_task: true, new_task_reason: "The connector audit is a separate outcome." } }],
  } satisfies ModelQueue));
  const child = spawn(process.execPath, ["--no-warnings", fileURLToPath(new URL("./fixtures/coordinator-runtime.js", import.meta.url)), directory],
    { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, OPENAI_API_KEY: "sk-synthetic-fixture", AGENT_TEST_MODEL_QUEUE: queue } });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const lines = createInterface({ input: child.stdout }); const frames: RuntimeEvent[] = [];
  const listeners = new Set<() => void>(); let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
  const send = (id: number, command: RuntimeCommand) => child.stdin.write(JSON.stringify({ version: 1, id, command }) + "\n");
  const reply = (call: HostCall, result: HostResult) => send(call.id, { type: "host_reply", call_id: call.call_id, result });
  lines.on("line", (line) => {
    const frame: unknown = JSON.parse(line); assert.ok(validEvent(frame), "The bridge must emit typed protocol events: " + line); frames.push(frame);
    if (frame.event.type === "host_call") {
      const call = { id: frame.id, call_id: frame.event.call_id, command: unwrapOnNode(frame.event.command) };
      if (call.command.type === "reload_guidance") reply(call, { type: "shared_guidance", global: { text: "Brief fixture instructions.", sources: [] },
        workflow_policy: "", context_repositories: [], context_sources: [] });
      else if (call.command.type === "project_guidance") reply(call, { type: "project_guidance", snapshot: { text: "", sources: [] } });
      else if (call.command.type === "embed") reply(call, { type: "failed", message: "The fixture has no embedding host" });
      else if (call.command.type === "background") reply(call, { type: "failed", message: "The fixture schedules nothing" });
    }
    for (const notify of listeners) notify();
  });
  const wait = (describe: string, find: () => RuntimeEvent | undefined): Promise<RuntimeEvent> => new Promise((resolve, reject) => {
    function cleanup(): void { listeners.delete(check); t.signal.removeEventListener("abort", stopped); child.off("close", stopped); }
    function stopped(): void {
      cleanup(); reject(new Error("The bridge never reached: " + describe + "\n" + JSON.stringify(frames.slice(-12).map((frame) => ({ id: frame.id, event: frame.event }))) + errors));
    }
    function check(): void { const frame = find(); if (frame === undefined) return; cleanup(); resolve(frame); }
    listeners.add(check); t.signal.addEventListener("abort", stopped, { once: true }); child.once("close", stopped);
    if (t.signal.aborted || child.exitCode !== null || child.signalCode !== null) stopped(); else check();
  });
  const event = async (id: number, predicate: (event: RuntimeEventKind) => boolean): Promise<RuntimeEventKind> =>
    (await wait("request " + id, () => frames.find((frame) => frame.id === id && (predicate(frame.event) || frame.event.type === "failure")))).event;
  const hostCall = async <T extends HostCommand["type"]>(id: number, type: T, nth = 0): Promise<HostCall & { command: Extract<HostCommand, { type: T }> }> => {
    const frame = await wait(type + " in request " + id, () => frames.filter((frame) => frame.id === id &&
      (frame.event.type === "failure" || (frame.event.type === "host_call" && unwrapOnNode(frame.event.command).type === type)))[nth]);
    assert.ok(frame.event.type === "host_call", JSON.stringify(frame.event));
    const command = unwrapOnNode(frame.event.command); assert.ok(command.type === type);
    return { id, call_id: frame.event.call_id, command: command as Extract<HostCommand, { type: T }> };
  };
  const chat = (input: string, input_id: string): RuntimeCommand => ({ type: "chat", input, input_id, model: DEFAULT_MODEL, instructions: "Brief answers.",
    cwd: host.cwd, origin_host_id: null, hosts: [host] });
  const attach = (id: number, taskId: string, allocationId: string, worker: WorkerRef, agentId?: string) => send(id, { type: "run_task", task_id: taskId,
    ...(agentId === undefined ? {} : { agent_id: agentId }), allocation_id: allocationId, binding: worker, instructions: "", model: DEFAULT_MODEL,
    cwd: host.cwd, interactive: true });
  const serviceRequestId = 9;
  try {
    send(serviceRequestId, { type: "run_background", settings: { poll_interval_seconds: 3600, sources: false, jobs: null } });
    send(1, chat("fixture-graph-main: start the board review", "first-input"));
    const spawned = await hostCall(1, "spawn_workspace_worker"); reply(spawned, { type: "spawned", binding });
    assert.equal((await event(1, (event) => event.type === "done")).type, "done", errors);
    attach(2, spawned.command.task_id, spawned.command.allocation_id, binding);
    const subagent = await hostCall(serviceRequestId, "spawn_subagent");
    const agentBinding = { ...binding, block_id: "block:55555555-5555-4555-8555-555555555555" };
    reply(subagent, { type: "spawned", binding: agentBinding });
    attach(3, subagent.command.task_id, subagent.command.allocation_id, agentBinding, subagent.command.agent_id);
    await hostCall(serviceRequestId, "exec", 0); await hostCall(serviceRequestId, "exec", 1);
    send(4, chat("fixture-graph-second: start the connector audit", "second-input"));
    const inspected = await hostCall(4, "inspect_worker");
    reply(inspected, { type: "worker_presence", presence: { state: "present", running: true } });
    await hostCall(4, "spawn_workspace_worker");

    send(5, { type: "read_task_graph" });
    const response = await event(5, (event) => event.type === "task_graph");
    assert.ok(response.type === "task_graph", "The runtime must answer a task graph request: " + JSON.stringify(response));
    const { conversations, omitted } = response.graph;
    assert.equal(omitted, 0);
    const schedulerTimer = (node: TaskGraphNode) => node.kind.type === "other" && node.kind.name === "agent.background";
    const nodes = response.graph.nodes.filter((node) => !schedulerTimer(node));
    const work = (type: TaskGraphActor["type"]): TaskGraphNode[] => nodes.filter((node) =>
      conversations.find((conversation) => conversation.conversation_id === node.conversation_id)?.actor.type === type);
    const shape = (list: readonly TaskGraphNode[]) => list.map((node) => [node.kind, node.state.status,
      node.owner === null ? null : list.findIndex((owner) => owner.id === node.owner),
      node.state.status === "waiting" ? node.state.on.map((id) => list.findIndex((target) => target.id === id)) : null]);
    const running = (name: string) => [[{ type: "generation" }, "waiting", null, [1]], [{ type: "tool", name }, "running", 0, null]];
    const scripted = (name: string) => [...running("codemode"), [{ type: "tool", name }, "running", 1, null]];

    assert.deepEqual(shape(work("main")), running("delegate_task"));
    const delegate = conversations.find((conversation) => conversation.actor.type === "task"); assert.ok(delegate?.actor.type === "task");
    assert.deepEqual(delegate.actor, { type: "task", task_id: spawned.command.task_id, title: "Board review" });
    assert.deepEqual(shape(work("task")), scripted("exec"), "A worker's command runs nested in its code mode call");
    const agent = conversations.find((conversation) => conversation.actor.type === "agent"); assert.ok(agent?.actor.type === "agent");
    assert.deepEqual(agent.actor, { type: "agent", task_id: spawned.command.task_id, agent_id: subagent.command.agent_id, title: "Review",
      parent_conversation_id: delegate.conversation_id });
    assert.deepEqual(shape(work("agent")), scripted("exec"));
    assert.deepEqual(conversations.map((conversation) => conversation.actor.type).sort(), ["agent", "main", "task"],
      "A delegate with no live native work stays out of the graph");
    assert.equal(nodes.every((node) => !node.background && !node.abort_requested && node.blocked === null && node.conversations.length === 0
      && typeof node.started_at === "number"), true);
    const execNode = nodes.find((node) => node.kind.type === "tool" && node.kind.name === "exec");
    assert.equal(execNode?.argument_summary, "sleep 600");
    assert.ok(Array.isArray(response.graph.work));
    assert.equal(response.graph.work.find((item) => item.id === "main")?.status, "running");
    const boardWork = response.graph.work.find((item) => item.task_id === spawned.command.task_id);
    assert.equal(boardWork?.status, "running");
    assert.ok(boardWork?.tools?.includes("exec: sleep 600"));
    assert.equal(boardWork?.children?.length, 1);
    assert.equal(boardWork?.children?.[0]?.agent_id, subagent.command.agent_id);
    assert.ok(boardWork?.children?.[0]?.tools.includes("exec: sleep 600"));
    assert.equal((await event(5, (event) => event.type === "done")).type, "done");
  } finally { lines.close(); child.stdin.end(); child.kill("SIGKILL"); await closed; await rm(directory, { recursive: true, force: true }); }
});

test("a signal sleeper and an any join stay readable by old and opted-in graph clients", { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-graph-signals-"));
  const app = await open(directory);
  const hint = defineSignal({ name: "fixture.changed", version: 1, schema: Type.String() });
  const wake = Date.UTC(2100, 0, 1);
  const sleeper = defineTask<boolean, { phase: "inspect" }, null>({
    name: "fixture.observer", version: 1, initial: () => ({ phase: "inspect" }), abort: async () => {},
    phases: { inspect: async (task, runtime, context) => {
      await runtime.commit(() => ({ status: "sleeping", checkpoint: task.state.checkpoint,
        signals: [hint.key("private-arm")], ...(task.input ? { until: wake } : {}) }), context);
    } },
  });
  const joinAny = defineTask<null, { phase: "join" }, null>({
    name: "fixture.join", version: 1, initial: () => ({ phase: "join" }), abort: async () => {},
    phases: { join: async (task, runtime, context) => {
      await runtime.commit(async (tx) => {
        const child = await tx.createTask(sleeper, true, {
          ownership: { kind: "task", taskId: task.id }, conversationId: ROOT_CONVERSATION_ID,
        });
        return { status: "waiting", policy: "any", on: [child], checkpoint: task.state.checkpoint };
      }, context);
    } },
  });
  app.registry.install({ name: "fixture", tasks: [sleeper, joinAny] });
  try {
    await app.session.root(BACKGROUND_CONTEXT);
    const owner = { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID } as const;
    await app.session.commit(async (tx) => {
      await tx.createTask(sleeper, false, owner);
      await tx.createTask(joinAny, null, owner);
    }, BACKGROUND_CONTEXT);
    app.session.resume();
    const rich = await within((async () => {
      for (;;) {
        const graph = await readTaskGraph(app.tasks, undefined, 1);
        if (graph.nodes.filter(node => node.state.status === "waiting_signal").length === 2) return graph;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    })(), "The sleepers should park on real Pi signals");
    assert.equal(rich.graph_version, 1);
    assert.equal(rich.omitted, 0);
    assert.deepEqual(rich.nodes.map(n => n.state), [
      { status: "waiting_signal", phase: "inspect" },
      { status: "waiting", phase: "join", policy: "any", on: [rich.nodes[2]?.id] },
      { status: "waiting_signal", phase: "inspect", until: wake },
    ]);
    for (const version of [undefined, 0, 2]) {
      const legacy = await readTaskGraph(app.tasks, undefined, version);
      assert.equal(legacy.graph_version, 1);
      assert.deepEqual(legacy.nodes, []);
      assert.deepEqual(legacy.conversations, []);
      assert.equal(legacy.omitted, 3);
      assert.equal(legacy.work[0]?.status, "waiting_external");
      assert.ok(validEvent({ version: 1, id: 1, event: { type: "task_graph", graph: legacy } }));
    }
    assert.ok(validEvent({ version: 1, id: 1, event: { type: "task_graph", graph: rich } }));
    assert.doesNotMatch(JSON.stringify(rich), /private-arm|fixture.changed/);
    const frames: TaskGraphSnapshot[] = [];
    const failed = (error: unknown) => { throw error; };
    const legacyWatch = await watchTaskGraph(app.tasks, frame => frames.push(frame), failed);
    const richWatch = await watchTaskGraph(app.tasks, frame => frames.push(frame), failed, undefined, 1);
    try {
      assert.deepEqual(frames.map(frame => [frame.nodes.length, frame.omitted]), [[0, 3], [3, 0]]);
    } finally {
      await Promise.all([legacyWatch(), richWatch()]);
    }
  } finally {
    await app.session.close(BACKGROUND_CONTEXT);
    await rm(directory, { recursive: true, force: true });
  }
});

test("the task graph shows sleeping, blocked and background work, keeps an idle task as its agent's parent, and bounds its count and bytes", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-graph-")); const app = await open(directory);
  const wake = Date.UTC(2100, 0, 1);
  const abort = async () => {};
  const timer = defineTask<null, { phase: "wait" }, null>({ name: "fixture.timer", version: 1, initial: () => ({ phase: "wait" }), abort, phases: {
    wait: async (task, runtime, context) => { await runtime.commit(() => ({ status: "sleeping", until: wake, checkpoint: task.state.checkpoint }), context); },
  } });
  const retired = defineTask<null, { phase: "run" }, null>({ name: "fixture.retired", version: 1, initial: () => ({ phase: "run" }), abort, phases: { run: async () => {} } });
  app.registry.install({ name: "fixture", tasks: [timer] });
  try {
    await app.session.root(BACKGROUND_CONTEXT);
    const task = await app.tasks.create({ title: "Idle parent", outcome: "Keep the review moving" });
    const agent = await app.tasks.createAgent(task.id, { id: "review", title: "Review", outcome: "Review the change", input: "Review the change", inputId: "review-input" });
    const agentConversation = await app.tasks.conversation(agent.conversation_id);
    const created = await app.session.commit(async (tx) => {
      const stray = await tx.createConversation({ ownership: { kind: "ownerless" } });
      return {
        stray: stray.id,
        timer: await tx.createTask(timer, null, { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true }),
        agent: await tx.createTask(retired, null, { ownership: { kind: "conversation" }, conversationId: agentConversation.id }),
        parent: await tx.createTask(retired, null, { ownership: { kind: "conversation" }, conversationId: stray.id }),
      };
    }, BACKGROUND_CONTEXT);
    app.session.resume();
    const graph = await within((async () => {
      for (;;) {
        const graph = await readTaskGraph(app.tasks);
        if (graph.nodes.some((node) => node.id === created.timer && node.state.status === "sleeping")) return graph;
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
    })(), "The timer must reach its sleep");
    assert.ok(validEvent({ version: 1, id: 1, event: { type: "task_graph", graph } }), "The graph must satisfy the generated event schema");
    assert.equal(typeof graph.nodes.find((node) => node.id === created.timer)?.started_at, "number");
    assert.equal(graph.nodes.find((node) => node.id === created.parent)?.started_at, undefined);
    const blocked = { kind: { type: "other", name: "fixture.retired" }, owner: null, background: false, abort_requested: false,
      state: { status: "pending", phase: "run" }, blocked: "missing_task", conversations: [] };
    const normalizedNodes = graph.nodes.map(({ started_at: _started, argument_summary: _summary, ...rest }) => rest);
    assert.deepEqual(normalizedNodes, [
      { id: created.timer, kind: { type: "other", name: "fixture.timer" }, conversation_id: ROOT_CONVERSATION_ID.toString(), owner: null,
        background: true, abort_requested: false, state: { status: "sleeping", phase: "wait", until: wake }, blocked: null, conversations: [] },
      { ...blocked, id: created.agent, conversation_id: agent.conversation_id },
      { ...blocked, id: created.parent, conversation_id: created.stray.toString() },
    ]);
    assert.deepEqual(graph.conversations, [
      { conversation_id: ROOT_CONVERSATION_ID.toString(), actor: { type: "main" } },
      { conversation_id: task.conversation_id, actor: { type: "task", task_id: task.id, title: "Idle parent" } },
      { conversation_id: agent.conversation_id, actor: { type: "agent", task_id: task.id, agent_id: "review", title: "Review", parent_conversation_id: task.conversation_id } },
      { conversation_id: created.stray.toString(), actor: { type: "other" } },
    ]);
    assert.equal(graph.omitted, 0);
    assert.equal(graph.work?.some((item) => item.task_id === task.id && item.status === "waiting_external"), true);

    const taskConversation = await app.tasks.conversation(task.conversation_id);
    const nested = await app.session.commit(async (tx) => {
      for (let index = 0; index < TASK_GRAPH_NODE_LIMIT; index += 1) {
        await tx.createTask(retired, null, { ownership: { kind: "task", taskId: created.parent }, conversationId: created.stray });
      }
      return tx.createTask(retired, null, { ownership: { kind: "conversation" }, conversationId: taskConversation.id });
    }, BACKGROUND_CONTEXT);
    const bounded = await readTaskGraph(app.tasks);
    assert.equal(bounded.nodes.length, TASK_GRAPH_NODE_LIMIT); assert.equal(bounded.omitted, 4);
    assert.ok(bounded.nodes.some((node) => node.id === nested && node.conversation_id === task.conversation_id),
      "The bound must drop nested work before another conversation's newer work");
    assert.equal(bounded.nodes.filter((node) => node.owner === created.parent).length, TASK_GRAPH_NODE_LIMIT - 4);
    assert.ok(validEvent({ version: 1, id: 1, event: { type: "task_graph", graph: bounded } }));
    assert.ok(TASK_GRAPH_BYTE_LIMIT <= 4 * 1024 * 1024 / 2, "The byte limit must leave room inside the runtime's 4 MiB frame");
    const bytes = Buffer.byteLength(JSON.stringify(bounded));
    assert.ok(bytes < TASK_GRAPH_BYTE_LIMIT / 4, "A full snapshot of ordinary work must stay far below the byte limit, not " + bytes + " bytes");

    const verbose = await app.tasks.create({ title: "Long title ".repeat(TASK_GRAPH_BYTE_LIMIT / 10), outcome: "Carry an oversized label" });
    const verboseConversation = await app.tasks.conversation(verbose.conversation_id);
    await app.session.commit((tx) => tx.createTask(retired, null, { ownership: { kind: "conversation" }, conversationId: verboseConversation.id }), BACKGROUND_CONTEXT);
    const trimmed = await readTaskGraph(app.tasks, undefined, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(trimmed)) <= TASK_GRAPH_BYTE_LIMIT);
    assert.equal(trimmed.nodes.length, TASK_GRAPH_NODE_LIMIT - 1);
    assert.equal(trimmed.omitted, 6, "Five beyond the count cap and one oversized row");
    assert.equal(trimmed.omitted_work, 1);
    assert.ok(!trimmed.conversations.some(row => row.conversation_id === verbose.conversation_id));
    assert.ok(trimmed.nodes.every(node => node.owner === null || trimmed.nodes.some(owner => owner.id === node.owner)));
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("bridge accounts for an oversized task without breaking subsequent commands", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-graph-bridge-"));
  const oversized = await open(directory);
  const abort = async () => {};
  const held = defineTask<null, { phase: "run" }, null>({ name: "fixture.held", version: 1, initial: () => ({ phase: "run" }), abort,
    phases: { run: async () => new Promise<never>(() => {}) } });
  oversized.registry.install({ name: "fixture", tasks: [held] });
  try {
    const verbose = await oversized.tasks.create({ title: "Oversized title ".repeat(TASK_GRAPH_BYTE_LIMIT / 14), outcome: "Overflow graph snapshot" });
    const conversation = await oversized.tasks.conversation(verbose.conversation_id);
    await oversized.session.commit((tx) => tx.createTask(held, null, { ownership: { kind: "conversation" }, conversationId: conversation.id }), BACKGROUND_CONTEXT);
  } finally { await oversized.session.close(BACKGROUND_CONTEXT); }

  const child = spawn(process.execPath, ["--no-warnings", fileURLToPath(new URL("../src/bridge.js", import.meta.url)), directory],
    { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, OPENAI_API_KEY: "" } });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const lines = createInterface({ input: child.stdout });
  const frames: RuntimeEvent[] = []; const listeners = new Set<() => void>(); let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
  lines.on("line", (line) => {
    const frame: unknown = JSON.parse(line); assert.ok(validEvent(frame)); frames.push(frame);
    for (const notify of listeners) notify();
  });
  const send = (id: number, command: RuntimeCommand) => child.stdin.write(JSON.stringify({ version: 1, id, command }) + "\n");
  const collect = (id: number): Promise<RuntimeEventKind[]> => new Promise((resolve, reject) => {
    function cleanup(): void { listeners.delete(check); t.signal.removeEventListener("abort", aborted); child.off("close", aborted); }
    function aborted(): void { cleanup(); reject(new Error("Bridge ended before request " + id + ": " + errors)); }
    function check(): void {
      const own = frames.filter((frame) => frame.id === id).map((frame) => frame.event);
      if (!own.some((event) => event.type === "done")) return;
      cleanup(); resolve(own);
    }
    listeners.add(check); t.signal.addEventListener("abort", aborted, { once: true }); child.once("close", aborted);
    if (t.signal.aborted || child.exitCode !== null || child.signalCode !== null) aborted(); else check();
  });
  try {
    send(1, { type: "read_task_graph" });
    const oversizedReply = await collect(1);
    assert.deepEqual(oversizedReply.map((event) => event.type), ["task_graph", "done"]);
    const snapshot = oversizedReply[0];
    assert.ok(snapshot?.type === "task_graph");
    assert.equal(snapshot.graph.omitted, 1);
    assert.equal(snapshot.graph.omitted_work, 1);
    assert.deepEqual(snapshot.graph.nodes, []);

    send(2, { type: "list_tasks" });
    const followUp = await collect(2);
    assert.deepEqual(followUp.map((event) => event.type), ["tasks", "done"]);
  } finally { lines.close(); child.stdin.end(); child.kill("SIGKILL"); await closed; await rm(directory, { recursive: true, force: true }); }
});

test("active work excludes idle background scheduler timers and prioritizes waiting_owner updates in watchTaskGraph", { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-active-work-watch-"));
  const app = await open(directory);
  const scheduler = defineTask<null, { phase: "sleep" }, null>({
    name: "agent.background", version: 1, initial: () => ({ phase: "sleep" }), abort: async () => {},
    phases: {
      sleep: async (task, runtime, context) => {
        await runtime.commit(() => ({ status: "sleeping", until: Date.UTC(2100, 0, 1), checkpoint: task.state.checkpoint }), context);
      },
    },
  });
  app.registry.install({ name: "agent", tasks: [scheduler] });
  let stopWatch: (() => Promise<void>) | undefined;
  try {
    const root = await app.session.root(BACKGROUND_CONTEXT);
    const releaseMain = app.executions.bind(root.id.toString(), { model: fixtureModel, cwd: host.cwd, hosts: [], call: async () => ({ type: "written" }) });
    try {
      await root.configure({ model: { provider: "openai", modelId: "fixture" }, extensions: [app.tools.main] }, BACKGROUND_CONTEXT);
      await app.session.commit((tx) => tx.createTask(scheduler, null,
        { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true }), BACKGROUND_CONTEXT);
      app.session.resume();
      await within((async () => {
        for (;;) {
          const graph = await readTaskGraph(app.tasks);
          if (graph.nodes.some((node) => node.kind.type === "other" && node.kind.name === "agent.background" && node.state.status === "sleeping")) {
            assert.deepEqual(graph.work, [], "Sleeping background scheduler tick must not appear as active work");
            return;
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
      })(), "Scheduler tick should sleep");

      const snapshots: Array<{ workIds: string[]; statuses: string[] }> = [];
      const errors: unknown[] = [];
      stopWatch = await watchTaskGraph(app.tasks, (graph) => {
        snapshots.push({ workIds: graph.work.map((item) => item.id), statuses: graph.work.map((item) => item.status) });
      }, (error) => errors.push(error));

      assert.equal(snapshots.length, 1);
      assert.deepEqual(snapshots[0]?.workIds, []);

      const externalTask = await app.tasks.create({ title: "External check", outcome: "Check external API", job_id: "job-1" });
      const ownerTask = await app.tasks.create({ title: "Approve deploy", outcome: "Ship release" });

      app.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("record_task", {
          task_id: externalTask.id,
          summary: "Waiting for CI run",
          state: { state: "waiting", actor: "GitHub Actions", next_check: null, target: "external" },
        }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("record_task", {
          task_id: ownerTask.id,
          summary: "Confirm production rollout",
          state: { state: "waiting", actor: "Owner", next_check: null, target: "owner" },
        }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Recorded waiting states."),
      ]);
      const waitSubmission = await root.submit({ type: "input", content: "Record waiting states." }, BACKGROUND_CONTEXT);
      assert.equal((await waitSubmission.wait(BACKGROUND_CONTEXT)).status, "done");

      await within((async () => {
        for (;;) {
          const latest = snapshots.at(-1);
          if (latest !== undefined && latest.workIds.length === 2) break;
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
      })(), "watchTaskGraph must publish waiting_owner and waiting_external updates");

      const latestGraph = await readTaskGraph(app.tasks);
      assert.deepEqual(errors, []);
      assert.equal(latestGraph.work[0]?.task_id, ownerTask.id, "waiting_owner must sort before waiting_external");
      assert.equal(latestGraph.work[0]?.status, "waiting_owner");
      assert.equal(latestGraph.work[0]?.detail, "Confirm production rollout");
      assert.equal(latestGraph.work[1]?.task_id, externalTask.id);
      assert.equal(latestGraph.work[1]?.status, "waiting_external");
      assert.equal(latestGraph.work[1]?.is_job, true);

      app.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("record_task", {
          task_id: ownerTask.id,
          summary: "Approved and finished",
          state: { state: "resolved", evidence: "Shipped" },
        }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Resolved deploy approval."),
      ]);
      const resolveSubmission = await root.submit({ type: "input", content: "Resolve owner task." }, BACKGROUND_CONTEXT);
      assert.equal((await resolveSubmission.wait(BACKGROUND_CONTEXT)).status, "done");

      await within((async () => {
        for (;;) {
          if (snapshots.at(-1)?.workIds.length === 1) break;
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
      })(), "Resolved waiting task must leave active work");
    } finally { releaseMain(); }
  } finally {
    await stopWatch?.();
    await app.session.close(BACKGROUND_CONTEXT);
    await rm(directory, { recursive: true, force: true });
  }
});

async function until(reached: () => boolean | Promise<boolean>, message: string): Promise<void> {
  await within((async () => {
    while (!await reached()) await new Promise<void>((resolve) => setTimeout(resolve, 5));
  })(), message);
}
const shownRows = (graph: TaskGraphSnapshot) => graph.work.map((item) => [item.title, item.status, item.detail]);
const waitingOnOwner = (summary: string) => (record: TaskRecord) => {
  record.summary = summary; record.state = { state: "waiting", actor: "Owner", next_check: null, target: "owner" };
};

test("watchTaskGraph sends nothing when a node changes and no row does, and one snapshot when a row changes", { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-work-watch-rows-")); const app = await open(directory);
  const retired = defineTask<null, { phase: "run" }, null>({ name: "fixture.retired", version: 1, initial: () => ({ phase: "run" }),
    abort: async () => {}, phases: { run: async () => {} } });
  let stopWatch: (() => Promise<void>) | undefined;
  try {
    await app.session.root(BACKGROUND_CONTEXT);
    const task = await app.tasks.create({ title: "Board review", outcome: "Review the invented board" });
    const conversation = await app.tasks.conversation(task.conversation_id);
    const blockedNode = () => app.session.commit((tx) =>
      tx.createTask(retired, null, { ownership: { kind: "conversation" }, conversationId: conversation.id }), BACKGROUND_CONTEXT);
    await blockedNode();
    app.session.resume();
    const blockedRow = [["Board review", "waiting_external", "Worker update required"]];
    await until(async () => JSON.stringify(shownRows(await readTaskGraph(app.tasks))) === JSON.stringify(blockedRow), "The task must show its blocked node");

    const snapshots: TaskGraphSnapshot[] = []; const errors: unknown[] = [];
    stopWatch = await watchTaskGraph(app.tasks, (graph) => snapshots.push(graph), (error) => errors.push(error));
    assert.deepEqual(snapshots.map(shownRows), [blockedRow]);

    await blockedNode();
    await until(async () => (await readTaskGraph(app.tasks)).nodes.length === 2, "The second node must be live");
    assert.deepEqual(snapshots.map(shownRows), [blockedRow], "A second blocked node changes the node list and no row, so nothing may be sent");

    await app.tasks.update(task.id, waitingOnOwner("Approve the invented fee?"));
    const ownerRow = [["Board review", "waiting_owner", "Approve the invented fee?"]];
    await until(() => snapshots.length > 1, "A changed row must be sent");
    assert.deepEqual(snapshots.map(shownRows), [blockedRow, ownerRow], "One changed row must send one snapshot");
    assert.deepEqual(snapshots[1], await readTaskGraph(app.tasks), "A pushed snapshot must stay complete, with both nodes");
    assert.deepEqual(errors, []);
  } finally {
    await stopWatch?.();
    await app.session.close(BACKGROUND_CONTEXT);
    await rm(directory, { recursive: true, force: true });
  }
});

test("watchTaskGraph sends nothing to an idle coordinator while its scheduler ticks twice", { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-work-watch-idle-")); const app = await open(directory);
  let ticks = 0;
  const scheduler = defineTask<null, { phase: "tick" }, null>({
    name: "agent.background", version: 1, initial: () => ({ phase: "tick" }), abort: async () => {},
    phases: {
      tick: async (task, runtime, context) => {
        ticks += 1;
        await runtime.commit(() => ({ status: "sleeping", until: runtime.now() + 20, checkpoint: task.state.checkpoint }), context);
      },
    },
  });
  app.registry.install({ name: "agent", tasks: [scheduler] });
  let stopWatch: (() => Promise<void>) | undefined;
  try {
    await app.session.root(BACKGROUND_CONTEXT);
    await app.session.commit((tx) => tx.createTask(scheduler, null,
      { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true }), BACKGROUND_CONTEXT);
    app.session.resume();
    await until(() => ticks > 0, "The scheduler must start");

    const snapshots: TaskGraphSnapshot[] = []; const errors: unknown[] = [];
    stopWatch = await watchTaskGraph(app.tasks, (graph) => snapshots.push(graph), (error) => errors.push(error));
    const watched = ticks;
    await until(() => ticks >= watched + 3, "The scheduler must tick while the watch is open");
    assert.deepEqual(snapshots.map(shownRows), [[]], "Scheduler ticks change no row, so only the first snapshot may be sent");

    const task = await app.tasks.create({ title: "Deploy sign-off", outcome: "Approve the invented release" });
    await app.tasks.update(task.id, waitingOnOwner("Approve release 2?"));
    await until(() => snapshots.length > 1, "The watch must still send a changed row");
    assert.deepEqual(snapshots.map(shownRows), [[], [["Deploy sign-off", "waiting_owner", "Approve release 2?"]]]);
    assert.deepEqual(errors, []);
  } finally {
    await stopWatch?.();
    await app.session.close(BACKGROUND_CONTEXT);
    await rm(directory, { recursive: true, force: true });
  }
});

function liveNode(id: number, conversationId: string, kind: TaskGraphNode["kind"], state: TaskGraphNode["state"]): TaskGraphNode {
  return { id, conversation_id: conversationId, owner: null, background: kind.type === "other", abort_requested: false, state, blocked: null,
    conversations: [], kind, started_at: 1000 + id };
}
const schedulerNode = (id: number, state: TaskGraphNode["state"]) => liveNode(id, "1", { type: "other", name: "agent.background" }, state);
const mainActor = new Map<string, TaskGraphActor>([["1", { type: "main" }]]);

test("a scheduler node alone gives no active work row in any state", () => {
  const states: TaskGraphNode["state"][] = [
    { status: "running", phase: "tick" },
    { status: "running", phase: "execute" },
    { status: "pending", phase: "execute" },
    { status: "waiting", phase: "execute", on: [], policy: "all_settled" },
    { status: "sleeping", phase: "tick", until: Date.UTC(2100, 0, 1) },
    { status: "completing", outcome: "completed" },
  ];
  for (const state of states) {
    assert.deepEqual(buildActiveWork([schedulerNode(11, state)], [], mainActor), [],
      "A scheduler node must give no row while it is " + JSON.stringify(state));
  }
});

test("a running scheduler node beside a running job gives one active work row, the job", () => {
  const job: TaskRecord = {
    id: "task-nightly", conversation_id: "40", title: "Nightly count", outcome: "Count the invented stock", summary: "", model: null,
    state: { state: "open" }, worker: { state: "unassigned" },
    sources: [{ provider: "scheduled_jobs", account: "local", thread_id: "nightly-count" }],
    pending: [], agents: [], started_at: 1500, updated_at: 1500,
  };
  const work = buildActiveWork(
    [schedulerNode(11, { status: "running", phase: "execute" }), liveNode(12, "40", { type: "generation" }, { status: "running", phase: "stream" })],
    [job], mainActor);
  assert.deepEqual(work.map((item) => [item.id, item.status, item.is_job]), [["task:task-nightly", "running", true]]);
});

test("a turn of the main chat gives the Main row, timed from the turn and not from the scheduler", () => {
  const work = buildActiveWork(
    [schedulerNode(11, { status: "running", phase: "tick" }), liveNode(13, "1", { type: "generation" }, { status: "running", phase: "stream" })],
    [], mainActor);
  assert.deepEqual(work.map((item) => [item.id, item.title, item.status, item.started_at]), [["main", "Main", "running", 1013]]);
});

test("buildActiveWork sorts running main first, waiting_owner before waiting_external, and leaves empty owner detail unset", () => {
  const work = buildActiveWork(
    [
      {
        id: 1,
        conversation_id: "1",
        owner: null,
        background: false,
        abort_requested: false,
        state: { status: "running", phase: "request" },
        blocked: null,
        conversations: ["1"],
        kind: { type: "tool", name: "exec" },
        started_at: 2000,
        argument_summary: "cargo test",
      },
      {
        id: 2,
        conversation_id: "10",
        owner: null,
        background: false,
        abort_requested: false,
        state: { status: "running", phase: "run" },
        blocked: null,
        conversations: ["10"],
        kind: { type: "tool", name: "read_file" },
        started_at: 1000,
        argument_summary: "src/protocol.rs",
      },
      {
        id: 3,
        conversation_id: "1",
        owner: null,
        background: true,
        abort_requested: false,
        state: { status: "sleeping", phase: "sleep", until: Date.UTC(2100, 0, 1) },
        blocked: null,
        conversations: ["1"],
        kind: { type: "other", name: "agent.background" },
      },
    ],
    [
      {
        id: "task-run",
        conversation_id: "10",
        title: "Worker task",
        outcome: "Run tests",
        summary: "",
        model: null,
        state: { state: "open" },
        worker: { state: "bound", allocation_id: "alloc-1", host, binding: { host_id: host.host_id ?? "h1", session_id: "s1", window_id: "w1", block_id: "b1", rex_instance_id: "r1" } },
        sources: [],
        pending: [],
        agents: [],
        started_at: 1000,
        updated_at: 1000,
      },
      {
        id: "task-owner-blank",
        conversation_id: "20",
        title: "Needs owner decision",
        outcome: "Confirm ship",
        summary: "   ",
        model: null,
        state: { state: "waiting", actor: "Owner", next_check: null, target: "owner" },
        worker: { state: "unassigned" },
        sources: [],
        pending: [],
        agents: [],
        started_at: 3000,
        updated_at: 3000,
      },
      {
        id: "task-external",
        conversation_id: "30",
        title: "CI build",
        outcome: "Wait for green",
        summary: "Checks pending",
        model: null,
        state: { state: "waiting", actor: "GitHub Actions", next_check: null, target: "external" },
        worker: { state: "unassigned" },
        sources: [],
        pending: [],
        agents: [],
        started_at: 2500,
        updated_at: 2500,
      },
    ],
    new Map([["1", { type: "main" }]]),
  );

  assert.deepEqual(work.map((item) => [item.id, item.status]), [
    ["main", "running"],
    ["task:task-run", "running"],
    ["task:task-owner-blank", "waiting_owner"],
    ["task:task-external", "waiting_external"],
  ]);
  assert.equal(work[0]?.detail, "exec: cargo test");
  assert.equal(work[1]?.host, host.name);
  assert.equal(work[2]?.detail, undefined, "Blank owner wait leaves detail unset so clients render Needs your reply once");
  assert.equal(work[3]?.detail, "Waiting on GitHub Actions · Checks pending");

  const sidechatWork = buildActiveWork(
    [
      {
        id: 501,
        conversation_id: "42",
        owner: null,
        background: false,
        abort_requested: false,
        state: { status: "running", phase: "stream" },
        blocked: null,
        conversations: ["42"],
        kind: { type: "generation" },
        started_at: 4000,
      },
      {
        id: 502,
        conversation_id: "42",
        owner: 501,
        background: false,
        abort_requested: false,
        state: { status: "running", phase: "run" },
        blocked: null,
        conversations: ["42"],
        kind: { type: "tool", name: "read_file" },
        argument_summary: "docs/roadmap.md",
        started_at: 4050,
      },
    ],
    [],
    new Map([["42", { type: "other" }]]),
    new Map([["42", { slug: "homelab-ops", title: "Homelab Ops" }]]),
  );
  assert.equal(sidechatWork.length, 1);
  assert.equal(sidechatWork[0]?.id, "sidechat:42");
  assert.equal(sidechatWork[0]?.title, "Homelab Ops");
  assert.equal(sidechatWork[0]?.sidechat_slug, "homelab-ops");
  assert.equal(sidechatWork[0]?.conversation_id, "42");
  assert.equal(sidechatWork[0]?.status, "running");
  assert.equal(sidechatWork[0]?.detail, "read_file: docs/roadmap.md");
});
