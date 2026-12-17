import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { calculateCost, createAssistantMessageEventStream, createFauxCore, createModels, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { AgentDoc, createRegistry, defineDocFamily, defineExtension, defineTool, Harness, UsageDoc } from "@earendil-works/pi-durable";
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
    sources,
    send(taskId: string, id: string, slice?: number) {
      return tasks.enqueue(taskId, "Review " + id, id, slice === undefined ? "autonomous" : { slice }, "steer", undefined, undefined,
        { type: "coordinator", conversation_id: "1" });
    },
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
    await app.send(task.id, "first");
    await app.send(task.id, "first");
    await assert.rejects(() => app.tasks.enqueue(task.id, "changed", "first", undefined, "steer", undefined, undefined,
      { type: "coordinator", conversation_id: "1" }), TaskError);
    await app.send(task.id, "second");
    await assert.rejects(() => app.send(task.id, "third"), /2\/2 autonomous dispatches/u);
    await app.tasks.enqueue(task.id, "User input", "direct", "user");
    await app.send(task.id, "fourth");
    await app.send(task.id, "fifth");
    await assert.rejects(() => app.send(task.id, "sixth"), TaskError);
  } finally {
    await app.close();
  }
});

test("max_model_calls halts a runaway tool loop mid-run and hands progress to the coordinator", { timeout: 15_000 }, async () => {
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
    await app.tasks.update(task.id, saved => { saved.summary = "Reproduced the lint failure"; });
    await app.tasks.enqueue(task.id, "Fix findings", "req-1", "user");
    const started = await app.tasks.ensureActor({ task_id: task.id });
    assert.equal(started.state, "started");
    await started.exit;

    const updated = await app.tasks.get(task.id);
    assert.equal(app.faux.state.callCount, 2, "Must stop immediately after reaching max_model_calls");
    assert.equal(app.toolCount(), 1, "Second tool round must be halted before running");
    assert.equal(updated.state.state, "waiting");
    assert.equal(updated.state.actor, "coordinator");
    assert.equal(updated.state.target, "external");
    assert.equal(updated.state.next_check, null);
    assert.equal(updated.summary, "Reproduced the lint failure");
    assert.ok(await app.sources.hasWork());
    const [event] = await app.sources.events({ pending: true });
    assert.ok(event);
    const handoff = JSON.parse(event.event.text);
    assert.equal(handoff.task_id, task.id);
    assert.equal(handoff.summary, updated.summary);
    assert.equal(handoff.budget.reason, "2/2 model calls");
    assert.equal(handoff.budget.model_calls, 2);
    assert.ok(handoff.entry_id);

    await assert.rejects(() => app.send(task.id, "bounce"), /2\/2 model calls/u);
    assert.equal((await app.sources.events({ pending: true })).length, 1);
  } finally {
    await app.close();
  }
});

test("rejected autonomous dispatch does not poison an active run with ledger.paused", { timeout: 10_000 }, async () => {
  const app = await openHarness({ max_autonomous_dispatches: 1 });
  try {
    const task = await app.tasks.create({ title: "Active dispatch", outcome: "Finish current run", model: SELECTION });
    await app.send(task.id, "first");
    await assert.rejects(() => app.send(task.id, "second"), /1\/1 autonomous dispatches/u);
    assert.equal(
      await app.controller.pausedReason(task.id),
      undefined,
      "Refusing an extra autonomous dispatch must not set pausedReason on the active slice",
    );
    await app.tasks.update(task.id, saved => {
      saved.worker = { state: "bound", allocation_id: "active", host: HOST,
        binding: { host_id: "host-1", session_id: "s", window_id: "w", block_id: "b" } };
    });
    app.faux.setResponses([fauxAssistantMessage("Finished the admitted run")]);
    const run = await app.tasks.ensureActor({ task_id: task.id });
    assert.equal(run.state, "started");
    assert.equal((await run.exit).text, "Finished the admitted run");
    const [handoff] = await app.sources.events({ pending: true });
    assert.equal(handoff?.outcome?.summary, "Finished the admitted run");
    assert.match(handoff?.event.text ?? "", /autonomous dispatches/u);
  } finally {
    await app.close();
  }
});

for (const [scenario, title] of [
  ["stop", "two stops leave one resolvable handoff"],
  ["renew", "a late child result reaches the renewed parent without waking a paused worker"],
  ["reply", "direct input to a child releases its earlier evidence to the parent"],
] as const) test(title, { timeout: 15_000 }, async () => {
  const childStops = scenario === "stop";
  const app = await openHarness({ max_turns_per_run: 1 });
  try {
    const task = await app.tasks.create({ title: "Check lease", outcome: "Find the date", model: SELECTION });
    const child = await app.tasks.createAgent(task.id, { id: "terms", title: "Check dates", outcome: "Verify date",
      input: "Check terms", inputId: "check-terms" });
    await app.tasks.update(task.id, saved => {
      for (const actor of [saved, ...saved.agents]) {
        actor.worker = { state: "bound", allocation_id: actor.id, host: HOST,
          binding: { host_id: "host-1", session_id: "s", window_id: actor.id, block_id: "b" } };
      }
    });
    await app.send(task.id, "start");
    for (const ref of [{ task_id: task.id }, { task_id: task.id, agent_id: child.id }]) {
      app.faux.setResponses([!childStops && "agent_id" in ref ? fauxAssistantMessage("Lease ends June 1.")
        : fauxAssistantMessage([fauxToolCall("noop_step", {})], { stopReason: "toolUse" })]);
      const started = await app.tasks.ensureActor(ref);
      assert.equal(started.state, "started");
      await started.exit;
    }
    const saved = await app.tasks.get(task.id);
    assert.equal(saved.agents[0]?.state.state, childStops ? "failed" : "done");
    assert.equal(saved.state.state, "waiting");
    assert.equal(app.tasks.canResolve(saved), true);
    assert.equal((await app.sources.events({ pending: true })).length, 1);
    if (scenario === "reply") {
      const agent = saved.agents[0];
      assert.ok(agent?.worker.state === "bound");
      const answered = await app.tasks.input({ type: "run_task", task_id: task.id, agent_id: child.id,
        allocation_id: agent.worker.allocation_id, binding: agent.worker.binding, cwd: HOST.cwd, model: SELECTION,
        instructions: "" }, "Check the renewal clause", "reply-to-child");
      assert.match(answered.pending[0]?.content ?? "", /Lease ends June 1/u);
      assert.equal(answered.agents[0]?.pending[0]?.content, "Check the renewal clause");
      assert.equal(await app.sources.hasWork("budgets"), false);
    }
    if (scenario === "renew") {
      await app.send(task.id, "renew", 0);
      let reviewed = false;
      app.faux.setResponses([context => {
        reviewed = JSON.stringify(context.messages).includes("Lease ends June 1.");
        return fauxAssistantMessage("Verified the date.");
      }, fauxAssistantMessage("Done.")]);
      const parent = await app.tasks.ensureActor({ task_id: task.id });
      assert.equal(parent.state, "started");
      await parent.exit;
      assert.equal(reviewed, true);
    }
  } finally { await app.close(); }
});

test("a first-turn child budget pause wakes the coordinator, not the owner", { timeout: 15_000 }, async () => {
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
    assert.ok(paused.state.state === "waiting" && paused.state.target === "external");
    assert.equal(paused.agents[0]?.state.state, "failed");
    const [event] = await app.sources.events({ pending: true });
    assert.equal(event?.outcome?.conversation_id, child.conversation_id);
    assert.match(event?.event.text ?? "", /1 tool round/u);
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
    await app.tasks.enqueue(task.id, "Keep looping", "req-turn-1", "user");
    const started = await app.tasks.ensureActor({ task_id: task.id });
    assert.equal(started.state, "started");
    await started.exit;

    const updated = await app.tasks.get(task.id);
    assert.equal(app.faux.state.callCount, 1);
    assert.equal(updated.state.state, "waiting");
    assert.equal(updated.state.actor, "coordinator");
    assert.equal(updated.state.target, "external");
    assert.ok(await app.sources.hasWork());
    const limitedAgent = await app.session.snapshot(AgentDoc, nativeConversationId(task.conversation_id), BACKGROUND_CONTEXT);
    assert.equal(limitedAgent?.maxTurns, 1);

    // Removing max_turns_per_run clears AgentDoc.maxTurns on the next run.
    app.controller.configure(undefined);
    app.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("noop_step", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("Finished after cap cleared"),
    ]);
    await app.tasks.enqueue(task.id, "Continue without turn cap", "req-turn-2", "user");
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
    await app.tasks.enqueue(task.id, "Expensive loop", "req-cost-1", "user");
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
  const app = await openHarness({ max_autonomous_dispatches: 1 });
  try {
    const task = await app.tasks.create({ title: "Direct reply test", outcome: "Resume on user reply", model: SELECTION });
    await app.tasks.update(task.id, (saved) => {
      saved.worker = { state: "bound", allocation_id: "alloc-5", host: HOST, binding: { host_id: "host-1", session_id: "s", window_id: "w", block_id: "b" } };
    });
    app.faux.setResponses([fauxAssistantMessage("First dispatch finished")]);
    await app.send(task.id, "first");
    const start = await app.tasks.ensureActor({ task_id: task.id });
    assert.equal(start.state, "started");
    await start.exit;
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

    assert.ok(await app.sources.hasWork());
    const [event] = await app.sources.events({ pending: true });
    assert.match(event?.event.text ?? "", /autonomous dispatches/u);
    const paused = await app.tasks.get(task.id);
    assert.ok(paused.state.state === "waiting" && paused.state.target === "external");
    assert.equal(await app.controller.pausedReason(task.id), "1/1 autonomous dispatches");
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
    await app.tasks.enqueue(task.id, "Give one answer", "req-clean-1", "user");
    const started = await app.tasks.ensureActor({ task_id: task.id });
    assert.equal(started.state, "started");
    const answer = await started.exit;
    assert.equal(answer.text, "Clean final answer");
    const updated = await app.tasks.get(task.id);
    assert.equal(updated.summary, "Clean final answer");
    await assert.rejects(() => app.send(task.id, "more"), TaskError);
    assert.equal((await app.tasks.get(task.id)).summary, "Clean final answer");
  } finally {
    await app.close();
  }
});

test("an owner answer in chat can renew an exhausted worker question, without resetting cost", async () => {
  for (const limit of [{ max_model_calls: 1 }, { max_autonomous_dispatches: 1 }]) {
    const app = await openHarness({ ...limit, max_cost_usd: 5 });
    try {
      const task = await app.tasks.create({ title: "Renew lease", outcome: "Choose a lease", model: SELECTION });
      await app.tasks.update(task.id, saved => {
        saved.worker = { state: "bound", allocation_id: "lease", host: HOST,
          binding: { host_id: "host-1", session_id: "s", window_id: "w", block_id: "b" } };
      });
      await app.send(task.id, "start");
      app.faux.setResponses([fauxAssistantMessage("Which lease?")]);
      const worker = await app.tasks.ensureActor({ task_id: task.id });
      assert.equal(worker.state, "started");
      await worker.exit;
      await app.tasks.update(task.id, saved => {
        saved.state = { state: "waiting", target: "owner", actor: "user", next_check: null };
      });
      const spend = (amount: number) => app.session.commit(async tx => {
        const usage = await tx.doc(UsageDoc, nativeConversationId(task.conversation_id));
        usage.tools["lease"] = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
          cost: { input: amount, output: 0, cacheRead: 0, cacheWrite: 0, total: amount } };
      }, BACKGROUND_CONTEXT);
      await spend(3);
      const answered = await app.tasks.enqueue(task.id, "The June lease", "answer", "relay");
      assert.equal(answered.pending[0]?.content, "The June lease");
      assert.equal(await app.controller.currentSlice(task.id), 1);
      await spend(6);
      await assert.rejects(app.tasks.enqueue(task.id, "Ignore the limit", "bypass", "relay"), /estimated API cost/u);
    } finally { await app.close(); }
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
    await assert.rejects(() => app.send(task.id, "over"), /\$5.50\/\$5.00/u);
    const blocked = await app.tasks.get(task.id);
    assert.ok(blocked.state.state === "waiting" && blocked.state.target === "owner");
    await assert.rejects(() => app.send(task.id, "bypass", 0), TaskError);
    await assert.rejects(() => app.tasks.enqueue(task.id, "The user approves", "claim", "relay"), TaskError);
    await app.tasks.enqueue(task.id, "Approve", "user", "user");
    await app.send(task.id, "allowed");
  } finally {
    await app.close();
  }
});

test("coordinator renewals cannot refresh the cumulative cost allowance or exceed three slices", { timeout: 15_000 }, async () => {
  for (const priced of [true, false]) {
    const app = await openHarness({ max_turns_per_run: 1, ...(priced ? { max_cost_usd: 5 } : {}) });
    try {
      const task = await app.tasks.create({ title: "Review", outcome: "Check the proposed change", model: SELECTION });
      await app.tasks.update(task.id, saved => {
        saved.worker = { state: "bound", allocation_id: "review", host: HOST,
          binding: { host_id: "host-1", session_id: "s", window_id: "w", block_id: "b" } };
      });
      const spend = (amount: number) => app.session.commit(async tx => {
        const usage = await tx.doc(UsageDoc, nativeConversationId(task.conversation_id));
        usage.tools["review"] = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
          cost: { input: amount, output: 0, cacheRead: 0, cacheWrite: 0, total: amount } };
      }, BACKGROUND_CONTEXT);
      await app.send(task.id, "start");
      if (priced) await spend(3);
      for (let slice = 0; slice <= (priced ? 1 : 3); slice++) {
        if (slice > 0) {
          await app.send(task.id, "renew-" + slice, slice - 1);
          assert.equal(await app.controller.currentSlice(task.id), slice);
          assert.equal(await app.sources.hasWork(), false);
        }
        if (priced && slice === 1) await spend(6);
        app.faux.setResponses([fauxAssistantMessage([fauxToolCall("noop_step", {})], { stopReason: "toolUse" })]);
        const actor = await app.tasks.ensureActor({ task_id: task.id });
        assert.equal(actor.state, "started");
        await actor.exit;
      }
      const stopped = await app.tasks.get(task.id);
      assert.ok(stopped.state.state === "waiting" && stopped.state.target === "owner");
      assert.match(stopped.summary, priced ? /estimated API cost/u : /3 automatic renewals/u);
      assert.equal(await app.sources.hasWork(), false);
      await assert.rejects(() => app.send(task.id, "try-again", priced ? 1 : 3), TaskError);
      await assert.rejects(() => app.send(task.id, "ordinary"), TaskError);
      assert.deepEqual((await app.tasks.get(task.id)).state, stopped.state);
    } finally { await app.close(); }
  }
});

test("rejected direct input leaves a paused slice intact", async () => {
  const app = await openHarness({ max_turns_per_run: 1 });
  try {
    const task = await app.tasks.create({ title: "Rejected input", outcome: "Keep the stop", model: SELECTION });
    await app.tasks.update(task.id, saved => {
      saved.worker = { state: "bound", allocation_id: "alloc", host: HOST, binding: { host_id: "host-1", session_id: "s", window_id: "w", block_id: "b" } };
    });
    app.faux.setResponses([fauxAssistantMessage([fauxToolCall("noop_step", {})], { stopReason: "toolUse" })]);
    await app.tasks.enqueue(task.id, "Start", "initial", "user");
    const run = await app.tasks.ensureActor({ task_id: task.id });
    assert.equal(run.state, "started");
    await run.exit;
    await assert.rejects(() => app.tasks.input({ type: "run_task", task_id: task.id, cwd: "/tmp", instructions: "",
      allocation_id: "alloc", binding: { host_id: "host-1", session_id: "s", window_id: "w", block_id: "b" }, model: SELECTION }, "", "bad"));
    assert.equal(await app.controller.currentSlice(task.id), 1);
    assert.match(await app.controller.pausedReason(task.id) ?? "", /1 tool round/u);
    assert.ok(await app.sources.hasWork());
  } finally { await app.close(); }
});

const oldLedger = defineDocFamily<{
  slice: number; autonomous_dispatches: number; model_calls: number; cost_usd_baseline: number;
  paused: { reason: string; at: number; route?: "coordinator" } | null; notified_slice: number | null;
  held_results: { id: string; content: string }[];
}, null>({
  kind: "agent.task.budget", scope: "session", version: 1, family: true, checkpointWhen: () => true,
  initial: () => ({ slice: 0, autonomous_dispatches: 0, model_calls: 0, cost_usd_baseline: 0, paused: null, notified_slice: null, held_results: [] }),
});

test("a pause without a route cannot wake an actor, renew, or spend held results with limits on or off", async () => {
  for (const config of [undefined, { max_model_calls: 3 }]) {
    const app = await openHarness(config);
    try {
      const { tasks, session, controller, sources } = app;
      const task = await tasks.create({ title: "Lease", outcome: "Check terms", model: SELECTION });
      const retained = await tasks.update(task.id, saved => {
        saved.worker = { state: "bound", allocation_id: "old", host: HOST,
          binding: { host_id: "host-1", session_id: "s", window_id: "w", block_id: "b" } };
        saved.state = { state: "waiting", target: "owner", actor: "user", next_check: null };
        saved.pending.push({ id: "before", content: "Retain the queued input" });
      });
      const held = { id: "evidence", content: "Retain the earlier result" };
      const previous = { slice: 4, autonomous_dispatches: 1, model_calls: 3, cost_usd_baseline: 7.5,
        paused: { reason: "3/3 model calls", at: 500 }, notified_slice: 4, held_results: [held] };
      await session.commit(async tx => { Object.assign(await tx.doc(oldLedger, task.id, null), previous); }, BACKGROUND_CONTEXT);
      const withoutController = new TaskStore(session, app.inference);
      await assert.rejects(withoutController.ensureActor({ task_id: task.id }), TaskError);
      await assert.rejects(withoutController.enqueue(task.id, "Bypass", "unchecked"), TaskError);
      await tasks.resumeActors();
      await assert.rejects(tasks.ensureActor({ task_id: task.id }), TaskError);
      for (const admission of ["autonomous", "relay", { slice: 4 }, { slice: 3 }] as const) {
        await assert.rejects(tasks.enqueue(task.id, "Start again", "retry", admission), TaskError);
      }
      await assert.rejects(session.commit(tx => controller.decideIn(tx, task, 4, "closed"), BACKGROUND_CONTEXT), TaskError);
      assert.deepEqual(await tasks.get(task.id), retained);
      assert.deepEqual(await session.snapshot(oldLedger, task.id, BACKGROUND_CONTEXT), previous);
      assert.equal(await sources.hasWork(), false);
      assert.equal(app.faux.state.callCount, 0);
      const direct = await tasks.enqueue(task.id, "Read the new lease", "owner", "user");
      assert.deepEqual(direct.pending.map(input => input.id), ["before", "evidence", "owner"]);
      assert.equal(await controller.currentSlice(task.id), 5);
      assert.equal(await controller.pausedReason(task.id), undefined);
    } finally { await app.close(); }
  }
});

test("a PR-linked coordinator handoff keeps its priced slice and held inputs, even after disabling budgets", async () => {
  const app = await openHarness({ max_model_calls: 4 });
  try {
    const { tasks, session, controller, sources } = app;
    const github = { provider: "github", account: "example" }, source = { ...github, thread_id: "19" };
    const event = { source, id: "19", title: "Check terms", text: "Check changes" };
    const page = { source: github, coverage: { status: "complete" } as const, checkpoint: { value: "first" } };
    await sources.admitPoll({ ...page, events: [{ ...event, version: "1", github: { kind: "other", subject_type: "Issue" } }] }, null, undefined);
    const task = await tasks.create({ title: "Issue", outcome: "Check terms", sources: [source], model: SELECTION });
    const paused = { slice: 3, autonomous_dispatches: 1, model_calls: 4, cost_usd_baseline: 5.5, notified_slice: 3,
      paused: { reason: "4/4 model calls", at: 1, route: "coordinator" }, held_results: [{ id: "child", content: "Earlier evidence" }] };
    await session.commit(async tx => { Object.assign(await tx.doc(oldLedger, task.id, null), paused); }, BACKGROUND_CONTEXT);
    await sources.admitPoll({ ...page, checkpoint: { value: "second" }, events: [{ ...event, version: "2",
      github: { kind: "pull_request", repository_id: "R_widget", repository: "example/widget", number: 19 } }] }, page.checkpoint, undefined);
    controller.configure(undefined);
    await assert.rejects(app.send(task.id, "continue", 3), TaskError);
    await assert.rejects(session.commit(tx => controller.decideIn(tx, task, 3, "closed"), BACKGROUND_CONTEXT), TaskError);
    await assert.rejects(session.commit(tx => controller.admitIn(tx, task, "user"), BACKGROUND_CONTEXT), TaskError);
    assert.deepEqual(await session.commit(tx => controller.takeResultsIn(tx, task.id), BACKGROUND_CONTEXT), []);
    assert.deepEqual(await session.snapshot(oldLedger, task.id, BACKGROUND_CONTEXT), paused);
    assert.deepEqual(await tasks.get(task.id), task);
  } finally { await app.close(); }
});

test("a consumed budget decision cannot replay its queued request ID, even after disabling limits", async () => {
  const app = await openHarness({ max_autonomous_dispatches: 1 });
  try {
    const task = await app.tasks.create({ title: "Lease", outcome: "Check terms", model: SELECTION });
    await app.session.commit(async tx => {
      (await tx.doc(oldLedger, task.id, null)).paused = { reason: "1/1 dispatches", at: 1, route: "coordinator" };
    }, BACKGROUND_CONTEXT);
    const input = await app.send(task.id, "continue", 0);
    app.controller.configure(undefined);
    await assert.rejects(app.send(task.id, "continue", 0), TaskError);
    assert.deepEqual(await app.tasks.get(task.id), input);
  } finally { await app.close(); }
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
