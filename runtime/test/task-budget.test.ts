import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { calculateCost, createAssistantMessageEventStream, createFauxCore, createModels, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { AgentDoc, createRegistry, defineExtension, defineTool, Harness, UsageDoc } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { ConversationCatalog } from "../src/catalog.js";
import { ConversationViews } from "../src/conversation-views.js";
import { CoordinatorEnvironment } from "../src/environment.js";
import { HistoryStore } from "../src/history.js";
import { ConversationModels, DEFAULT_COMPACTION_CEILING_TOKENS } from "../src/models.js";
import { SidechatStore } from "../src/sidechats.js";
import { SourceJournal } from "../src/sources.js";
import { TaskBudgetController } from "../src/task_budget.js";
import { nativeConversationId, TaskError, TaskStore, type ActorExecution } from "../src/tasks.js";
import type { ModelSelection } from "../src/generated/ModelSelection.js";
import type { TaskBudget } from "../src/generated/TaskBudget.js";
import type { WorkerHost } from "../src/generated/WorkerHost.js";

const SELECTION: ModelSelection = { provider: "openai", model_id: "fixture", reasoning: null, fast: false };
const HOST: WorkerHost = { host_id: "host-1", name: "test-host", cwd: "/tmp", rex_server: null, coordinator: null, agent_program: "beep-boop" };

async function openHarness(budget?: TaskBudget) {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-budget-"));
  const models = createModels();
  const core = createFauxCore({
    provider: "openai",
    models: [
      { id: "fixture", contextWindow: 128_000, maxTokens: 4096, cost: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 } },
      { id: "expensive", contextWindow: 128_000, maxTokens: 4096, cost: { input: 5_000_000, output: 5_000_000, cacheRead: 5_000_000, cacheWrite: 5_000_000 } },
      { id: "large-window", contextWindow: 1_000_000, maxTokens: 128_000 },
    ],
    tokensPerSecond: 1_000_000,
  });
  const pricedStream: typeof core.stream = (requestModel, context, streamOptions) => {
    const inner = core.stream(requestModel, context, streamOptions);
    const outer = createAssistantMessageEventStream();
    void (async () => {
      for await (const event of inner) {
        if (event.type === "done") {
          calculateCost(requestModel, event.message.usage);
          outer.push(event);
          outer.end(event.message);
          return;
        }
        if (event.type === "error") {
          outer.push(event);
          outer.end(event.error);
          return;
        }
        outer.push(event);
      }
    })();
    return outer;
  };
  const faux = {
    ...core,
    provider: createProvider({
      id: core.provider,
      auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: {
        stream: pricedStream,
        streamSimple: pricedStream,
        fetchDeferred: core.fetchDeferred,
        cancelDeferred: core.cancelDeferred,
      },
    }),
  };
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const inference = new ConversationModels(models);
  inference.register(registry);
  let toolExecutions = 0;
  const probeTool = defineExtension({
    name: "budget-probe-tool",
    tools: [
      defineTool({
        name: "noop_step",
        description: "Test tool that counts invocations",
        parameters: Type.Object({}),
        async execute() {
          toolExecutions += 1;
          return { output: [{ type: "text", text: `step ${toolExecutions}` }] };
        },
      }),
    ],
  });
  registry.install(probeTool);
  const session = await Harness.open(
    await SqliteStorage.open(await openNodeSqliteDatabase(join(directory, "session.sqlite"))),
    { models, registry, identity: { attribution: null }, settings: { retry: { enabled: false }, compaction: { enabled: false } } },
    BACKGROUND_CONTEXT,
  );
  const tasks = new TaskStore(session, inference);
  const sidechats = new SidechatStore(session);
  tasks.useSidechats(sidechats);
  await tasks.prepare();
  const environment = new CoordinatorEnvironment(session);
  const histories = new HistoryStore(session, join(directory, "assets"));
  const catalog = new ConversationCatalog(session, histories, tasks, sidechats);
  const sources = new SourceJournal(session, tasks);
  const views = new ConversationViews(async () => ({ harness: session, tasks, histories, catalog, environment, inference, sources }), () => () => {});
  const controller = new TaskBudgetController(session, tasks, budget);
  tasks.useTaskBudget(controller);
  const budgetExtension = controller.extension();
  registry.install(budgetExtension);
  const execution: ActorExecution = {
    available: () => true,
    bind: () => () => {},
    extensions: () => [probeTool, budgetExtension],
    call: async () => ({ type: "failed", message: "unused" }),
  };
  tasks.useActorExecution(execution);
  return {
    session,
    tasks,
    views,
    inference,
    controller,
    faux,
    toolCount: () => toolExecutions,
    async close() {
      await tasks.detachActors();
      await session.close(BACKGROUND_CONTEXT);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("autonomous dispatch budget blocks excess bounces and resets on direct user input", { timeout: 10_000 }, async () => {
  const app = await openHarness({ max_autonomous_dispatches: 2 });
  try {
    const task = await app.tasks.create({ title: "PR loop", outcome: "Fix review findings", model: SELECTION });
    await app.tasks.admitAutonomousDispatch(task);
    await app.tasks.admitAutonomousDispatch(task);
    await assert.rejects(
      () => app.tasks.admitAutonomousDispatch(task),
      (error: unknown) => error instanceof TaskError && error.message.includes("2/2 autonomous dispatches"),
    );

    // Direct user message resets the budget slice.
    await app.tasks.resetBudgetSlice(task);
    await app.tasks.admitAutonomousDispatch(task);
    await app.tasks.admitAutonomousDispatch(task);
    await assert.rejects(() => app.tasks.admitAutonomousDispatch(task), TaskError);
  } finally {
    await app.close();
  }
});

test("max_model_calls halts a runaway tool loop mid-run and transitions the task to waiting on owner", { timeout: 15_000 }, async () => {
  const app = await openHarness({ max_model_calls: 2 });
  try {
    const task = await app.tasks.create({ title: "Runaway PR fix", outcome: "Fix lint", model: SELECTION });
    await app.tasks.update(task.id, (saved) => {
      saved.worker = { state: "bound", allocation_id: "alloc-1", host: HOST, binding: { host_id: "host-1", session_id: "s", window_id: "w", block_id: "b" } };
    });
    app.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("noop_step", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("noop_step", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("Should never run"),
    ]);
    await app.tasks.enqueue(task.id, "Fix findings", "req-1");
    const started = await app.tasks.ensureActor({ task_id: task.id });
    assert.equal(started.state, "started");
    await started.exit;

    const updated = await app.tasks.get(task.id);
    assert.equal(app.faux.state.callCount, 2, "Must stop immediately after reaching max_model_calls");
    assert.equal(app.toolCount(), 1, "Second tool round must be halted before running");
    assert.equal(updated.state.state, "waiting");
    assert.equal(updated.state.actor, "user");
    assert.equal(updated.state.target, "owner");
    assert.equal(updated.state.next_check, null);
    assert.match(updated.summary, /2\/2 model calls/u);

    // Autonomous triage cannot bounce a budget-paused task without user input, and error is not double-wrapped.
    await assert.rejects(
      () => app.tasks.admitAutonomousDispatch(updated),
      (error: unknown) =>
        error instanceof TaskError &&
        error.message.includes("2/2 model calls") &&
        !error.message.includes("Task paused after reaching"),
    );
  } finally {
    await app.close();
  }
});

test("rejected autonomous dispatch does not poison an active run with ledger.paused", { timeout: 10_000 }, async () => {
  const app = await openHarness({ max_autonomous_dispatches: 1 });
  try {
    const task = await app.tasks.create({ title: "Active dispatch", outcome: "Finish current run", model: SELECTION });
    await app.tasks.admitAutonomousDispatch(task);
    await assert.rejects(
      () => app.tasks.admitAutonomousDispatch(task),
      (error: unknown) => error instanceof TaskError && error.message.includes("1/1 autonomous dispatches"),
    );
    assert.equal(
      await app.controller.pausedReason(task.id),
      undefined,
      "Refusing an extra autonomous dispatch must not set pausedReason on the active slice",
    );
  } finally {
    await app.close();
  }
});

test("a first-turn child budget pause leaves a dismissible request, not a pending child report", { timeout: 15_000 }, async () => {
  const app = await openHarness({ max_turns_per_run: 1 });
  try {
    const task = await app.tasks.create({ title: "Review terms", outcome: "Confirm the date", model: SELECTION });
    const child = await app.tasks.createAgent(task.id, { id: "terms", title: "Read terms", outcome: "Find the date",
      input: "Check the renewal date.", inputId: "review-terms" });
    await app.tasks.update(task.id, saved => {
      const agent = saved.agents[0]; assert.ok(agent);
      agent.worker = { state: "bound", allocation_id: "review", host: HOST,
        binding: { host_id: "host-1", session_id: "s", window_id: "w", block_id: "b" } };
    });
    app.faux.setResponses([fauxAssistantMessage([fauxToolCall("noop_step", {})], { stopReason: "toolUse" })]);
    const started = await app.tasks.ensureActor({ task_id: task.id, agent_id: child.id });
    assert.equal(started.state, "started");
    await started.exit;
    const paused = await app.tasks.get(task.id);
    assert.ok(paused.state.state === "waiting" && paused.state.target === "owner");
    assert.equal(paused.agents[0]?.state.state, "failed");
    assert.match(paused.summary, /1 tool rounds/u);
    const result = await app.tasks.dismissOwnerWaits([{ task_id: task.id }], { type: "owner" });
    assert.deepEqual(result, [{ task_id: task.id, outcome: "dismissed" }]);
    assert.equal(app.faux.state.callCount, 1);
  } finally { await app.close(); }
});

test("max_turns_per_run pauses cleanly at turn_limit and clears AgentDoc.maxTurns when unset", { timeout: 15_000 }, async () => {
  const app = await openHarness({ max_turns_per_run: 1 });
  try {
    const task = await app.tasks.create({ title: "Turn limit task", outcome: "Run bounded turns", model: SELECTION });
    await app.tasks.update(task.id, (saved) => {
      saved.worker = { state: "bound", allocation_id: "alloc-2", host: HOST, binding: { host_id: "host-1", session_id: "s", window_id: "w", block_id: "b" } };
    });
    app.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("noop_step", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("Should not be called past maxTurns=1"),
    ]);
    await app.tasks.enqueue(task.id, "Keep looping", "req-turn-1");
    const started = await app.tasks.ensureActor({ task_id: task.id });
    assert.equal(started.state, "started");
    await started.exit;

    const updated = await app.tasks.get(task.id);
    assert.equal(app.faux.state.callCount, 1);
    assert.equal(updated.state.state, "waiting");
    assert.equal(updated.state.actor, "user");
    assert.equal(updated.state.target, "owner");
    assert.match(updated.summary, /1 tool rounds/u);
    const limitedAgent = await app.session.snapshot(AgentDoc, nativeConversationId(task.conversation_id), BACKGROUND_CONTEXT);
    assert.equal(limitedAgent?.maxTurns, 1);

    // Removing max_turns_per_run clears AgentDoc.maxTurns on the next run.
    app.controller.configure(undefined);
    await app.tasks.resetBudgetSlice(updated);
    app.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("noop_step", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("Finished after cap cleared"),
    ]);
    await app.tasks.enqueue(task.id, "Continue without turn cap", "req-turn-2");
    const resumed = await app.tasks.ensureActor({ task_id: task.id });
    assert.equal(resumed.state, "started");
    const result = await resumed.exit;
    assert.equal(result.text, "Finished after cap cleared");
    const clearedAgent = await app.session.snapshot(AgentDoc, nativeConversationId(task.conversation_id), BACKGROUND_CONTEXT);
    assert.equal(clearedAgent?.maxTurns, undefined);
  } finally {
    await app.close();
  }
});

test("max_cost_usd halts mid-run on the exact priced call that crosses the cap", { timeout: 15_000 }, async () => {
  const app = await openHarness({ max_cost_usd: 0.05 });
  try {
    const expensiveSelection: ModelSelection = { provider: "openai", model_id: "expensive", reasoning: null, fast: false };
    const task = await app.tasks.create({ title: "Mid-run cost cap", outcome: "Stay under USD cap", model: expensiveSelection });
    await app.tasks.update(task.id, (saved) => {
      saved.worker = { state: "bound", allocation_id: "alloc-3", host: HOST, binding: { host_id: "host-1", session_id: "s", window_id: "w", block_id: "b" } };
    });
    // Expensive model costs $5,000,000/1M tokens, so even a short first call exceeds $0.05 immediately.
    app.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("noop_step", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("Should never run after call 1 crosses max_cost_usd"),
    ]);
    await app.tasks.enqueue(task.id, "Expensive loop", "req-cost-1");
    const started = await app.tasks.ensureActor({ task_id: task.id });
    assert.equal(started.state, "started");
    await started.exit;

    const updated = await app.tasks.get(task.id);
    assert.equal(app.faux.state.callCount, 1, "Must halt on the very call that crosses max_cost_usd");
    assert.equal(app.toolCount(), 0, "Blocked tool must not execute after cost cap trips");
    assert.equal(updated.state.state, "waiting");
    assert.equal(updated.state.target, "owner");
    assert.match(updated.summary, /estimated API cost/u);
  } finally {
    await app.close();
  }
});

test("ConversationViews.input resets budget slice on user replies and gates peer task sends", { timeout: 15_000 }, async () => {
  const app = await openHarness({ max_autonomous_dispatches: 1, max_model_calls: 1 });
  try {
    const task = await app.tasks.create({ title: "Direct reply test", outcome: "Resume on user reply", model: SELECTION });
    await app.tasks.update(task.id, (saved) => {
      saved.worker = { state: "bound", allocation_id: "alloc-5", host: HOST, binding: { host_id: "host-1", session_id: "s", window_id: "w", block_id: "b" } };
    });
    // Exhaust autonomous dispatches via peer task sender.
    await app.tasks.admitAutonomousDispatch(task);
    const noopCall = async () => ({ type: "failed" as const, message: "unused" });
    await assert.rejects(
      () =>
        app.views.input(
          { type: "conversation_input", conversation_id: task.conversation_id, input: "Peer bounce", input_id: "peer-1", mode: "follow_up" },
          noopCall,
          () => {},
          { type: "task", task_id: "other-task", title: "Other", conversation_id: "999" },
        ),
      (error: unknown) => error instanceof TaskError && error.message.includes("1/1 autonomous dispatches"),
    );

    // Pause the slice and confirm a direct user reply via ConversationViews.input resets the slice and succeeds.
    await app.controller.recordPause(task.id, "1/1 model calls", 0);
    assert.equal(await app.controller.pausedReason(task.id), "1/1 model calls");
    app.faux.setResponses([fauxAssistantMessage("Resumed cleanly after user reply")]);
    const resumeCall = async () => ({ type: "written" as const });
    await app.views.input(
      { type: "conversation_input", conversation_id: task.conversation_id, input: "Please continue", input_id: "user-1", mode: "follow_up" },
      resumeCall,
      () => {},
    );
    const active = await app.tasks.ensureActor({ task_id: task.id });
    if (active.state === "running" || active.state === "started") await active.exit;
    const after = await app.tasks.get(task.id);
    assert.equal(after.summary, "Resumed cleanly after user reply");
  } finally {
    await app.close();
  }
});

test("clean final text answer hitting max_model_calls publishes its real answer without overwriting", { timeout: 15_000 }, async () => {
  const app = await openHarness({ max_model_calls: 1 });
  try {
    const task = await app.tasks.create({ title: "Single-call clean answer", outcome: "Answer cleanly", model: SELECTION });
    await app.tasks.update(task.id, (saved) => {
      saved.worker = { state: "bound", allocation_id: "alloc-4", host: HOST, binding: { host_id: "host-1", session_id: "s", window_id: "w", block_id: "b" } };
    });
    app.faux.setResponses([fauxAssistantMessage("Clean final answer")]);
    await app.tasks.enqueue(task.id, "Give one answer", "req-clean-1");
    const started = await app.tasks.ensureActor({ task_id: task.id });
    assert.equal(started.state, "started");
    const answer = await started.exit;
    assert.equal(answer.text, "Clean final answer");
    const updated = await app.tasks.get(task.id);
    assert.equal(updated.summary, "Clean final answer");
    // Further autonomous dispatch is still refused until the user replies.
    await assert.rejects(() => app.tasks.admitAutonomousDispatch(updated), TaskError);
  } finally {
    await app.close();
  }
});

test("max_cost_usd blocks autonomous dispatch once priced UsageDoc cost reaches cap", { timeout: 10_000 }, async () => {
  const app = await openHarness({ max_cost_usd: 5.0 });
  try {
    const task = await app.tasks.create({ title: "Cost cap task", outcome: "Stay within USD cap", model: SELECTION });
    await app.session.commit(async (tx) => {
      const usage = await tx.doc(UsageDoc, nativeConversationId(task.conversation_id));
      usage.models["openai/fixture"] = {
        input: 1000,
        output: 1000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2000,
        cost: { input: 2.5, output: 3.0, cacheRead: 0, cacheWrite: 0, total: 5.5 },
      };
    }, BACKGROUND_CONTEXT);
    await assert.rejects(
      () => app.tasks.admitAutonomousDispatch(task),
      (error: unknown) => error instanceof TaskError && error.message.includes("$5.50/$5.00"),
    );

    // Resetting the slice snapshots the baseline cost so the user gets a fresh $5.00 slice.
    await app.tasks.resetBudgetSlice(task);
    await app.tasks.admitAutonomousDispatch(task);
  } finally {
    await app.close();
  }
});

test("ConversationModels caps compaction threshold at 160k tokens for large-window models", { timeout: 10_000 }, async () => {
  const app = await openHarness();
  try {
    const root = await app.session.root(BACKGROUND_CONTEXT);
    await app.inference.configure(root, { provider: "openai", model_id: "large-window", reasoning: null, fast: false }, {});
    const largeAgent = await app.session.snapshot(AgentDoc, root.id, BACKGROUND_CONTEXT);
    assert.equal(largeAgent?.compaction?.reserveTokens, 1_000_000 - DEFAULT_COMPACTION_CEILING_TOKENS);
    assert.equal(largeAgent?.compaction?.backgroundTokens, undefined, "Inherits Pi/harness default backgroundTokens");

    await app.inference.configure(root, SELECTION, {});
    const smallAgent = await app.session.snapshot(AgentDoc, root.id, BACKGROUND_CONTEXT);
    assert.equal(smallAgent?.compaction, undefined, "Smaller models keep Pi's default reserveTokens");
  } finally {
    await app.close();
  }
});
