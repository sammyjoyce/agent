import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import { BackgroundScheduler } from "../src/background.js";
import type { HostCommand } from "../src/generated/HostCommand.js";
import { createSourceTools, SourceJournal } from "../src/sources.js";
import { TaskBudgetController } from "../src/task_budget.js";
import { readOwnerWaits } from "../src/task-graph.js";
import { binding, host, open } from "./delegation.js";
import { fixtureModel } from "./model.js";

function tool(name: string, args: Parameters<typeof fauxToolCall>[1]) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

async function pauseWorker(t: TestContext, limit: "turns" | "calls") {
  const directory = await mkdtemp(join(tmpdir(), "task-budget-decision-"));
  const { session, registry, tasks, executions, tools, faux } = await open(directory);
  t.after(async () => {
    await session.close(BACKGROUND_CONTEXT);
    await rm(directory, { recursive: true, force: true });
  });
  const sources = new SourceJournal(session, tasks, executions);
  let woke = () => {};
  const wake = new Promise<void>(resolve => { woke = resolve; });
  const unused = async () => { throw new Error("Unexpected background work"); };
  const background = new BackgroundScheduler(session, registry, tasks, {
    plan: unused, refreshSources: unused, collectResources: unused, indexHistory: unused, runJob: unused,
    async triageSources() {
      if (await sources.hasWork("budgets")) woke();
    },
  });
  sources.wakeBudgetReview = tx => background.requestTriageIn(tx);
  await session.root(BACKGROUND_CONTEXT);
  session.resume();
  const sourceTools = createSourceTools(sources, executions);
  registry.install(sourceTools.main);
  const budget = new TaskBudgetController(session, tasks, limit === "turns" ? { max_turns_per_run: 1 } : { max_model_calls: 3 });
  tasks.useTaskBudget(budget);
  const extension = budget.extension();
  registry.install(extension);
  const task = await tasks.create({ title: "Check renewal", outcome: "Verify the renewal date", model: fixtureModel });
  await tasks.enqueue(task.id, "Check the signed lease.");
  await tasks.enqueue(task.id, "Check additional terms.", "queued-2", "autonomous", "follow_up");
  const { worker } = await tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
  assert.equal(worker.state, "bound");
  const command = { type: "run_task", task_id: task.id, allocation_id: worker.allocation_id,
    binding, instructions: "", model: fixtureModel, cwd: host.cwd } as const;
  const effects: HostCommand[] = [];
  const execution = { cwd: host.cwd, hosts: [host], model: fixtureModel,
    async call(operation: HostCommand) { effects.push(operation); return { type: "written" } as const; } };
  function run(...steps: FauxResponseStep[]) {
    faux.setResponses(steps);
    return tasks.run(command, conversation => executions.bind(conversation.id.toString(), { ...execution, role: "worker" }),
      [tools.worker, extension]);
  }
  await run(...Array.from({ length: limit === "turns" ? 1 : 3 }, () => tool("read_agents", {})));
  await wake;
  const slice = await budget.currentSlice(task.id);
  const reason = await budget.pausedReason(task.id);
  assert.ok(reason);
  assert.match(reason, limit === "turns" ? /1 tool round/u : /3\/3 model calls/u);
  const pending = await sources.events({ provider: "task_outcomes", pending: true });
  assert.equal(pending.length, 1, "A budget pause must reach the coordinator as one pending outcome");
  const [handoff] = pending;
  assert.ok(handoff);
  const paused = await tasks.get(task.id);
  assert.deepEqual(await readOwnerWaits(tasks), []);
  assert.deepEqual(paused.pending, []);
  const outcomeText = handoff.event.text;
  assert.partialDeepStrictEqual(JSON.parse(outcomeText), {
    task_id: task.id, summary: paused.summary, budget: { slice, reason },
  });
  assert.equal(await sources.hasWork(), true);
  await assert.rejects(() => sources.decide([handoff.key], { type: "dismissed", reason: "Skip the decision" }), /budget_slice/u);

  async function triage(...steps: FauxResponseStep[]) {
    const errors: boolean[] = [];
    let receivedHandoff = false;
    faux.setResponses([...steps, context => {
      for (const message of context.messages) {
        if (message.role === "toolResult") errors.push(message.isError);
        if (message.role === "user") {
          const content = typeof message.content === "string" ? message.content
            : message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
          receivedHandoff ||= content.includes(JSON.stringify(outcomeText));
        }
      }
      return fauxAssistantMessage("Decision recorded.");
    }]);
    await sources.triage({ type: "triage_sources", instructions: "", model: fixtureModel, cwd: host.cwd, hosts: [host] },
      conversation => executions.bind(conversation.id.toString(), { ...execution, role: "triage" }), [tools.main, sourceTools.main], undefined, "budgets");
    assert.ok(receivedHandoff, "The coordinator must see the budget outcome in the triage input");
    assert.equal(await sources.hasWork(), false);
    assert.deepEqual(await sources.events({ provider: "task_outcomes", pending: true }), []);
    return errors;
  }
  const decision = { task_id: task.id, budget_slice: slice };
  return { session, tasks, tools, executions, execution, faux, effects, sources, decision, paused, run, triage };
}

test("triage grants a fresh model budget to the same worker and rejects a replay", { timeout: 15_000 }, async t => {
  const { decision, paused, triage, effects, tasks, run } = await pauseWorker(t, "calls");
  const input = "Check the signed amendment instead.";
  const resume = () => tool("delegate_task", { ...decision, input });
  assert.deepEqual(await triage(
    tool("delegate_task", { ...decision, input: " " }),
    tool("message_task", { task_id: decision.task_id, input: "Bypass the decision" }),
    resume(), resume(),
  ), [true, true, false, true]);
  assert.deepEqual(effects.map(op => op.type), ["resume_worker"]);
  const resumed = await tasks.get(paused.id);
  assert.equal(resumed.state.state, "open");
  assert.equal(resumed.conversation_id, paused.conversation_id);
  assert.deepEqual(resumed.worker, paused.worker);
  assert.deepEqual(resumed.pending.map(item => item.content), [input]);
  const answer = "The signed amendment renews on June 1.";
  const result = await run(tool("read_agents", {}), fauxAssistantMessage(answer));
  assert.equal(result.text, answer);
  assert.deepEqual((await tasks.get(paused.id)).pending, []);
});

test("triage rejects a mismatched slice and closes the current pause without dispatch", { timeout: 15_000 }, async t => {
  const { decision, paused, triage, effects, tasks } = await pauseWorker(t, "turns");
  const state = { state: "resolved", evidence: "The renewal was cancelled in writing." };
  const summary = "No renewal is due.";
  const close = { ...decision, state, summary };
  assert.deepEqual(await triage(
    tool("record_task", { ...close, budget_slice: decision.budget_slice + 1 }),
    tool("record_task", close),
    tool("record_task", { ...close, summary: "A replay must not overwrite the decision." }),
  ), [true, false, true]);
  const closed = await tasks.get(paused.id);
  assert.deepEqual(closed.state, state);
  assert.equal(closed.summary, summary);
  assert.deepEqual(closed.pending, []);
  assert.deepEqual(effects, []);
  await tasks.enqueue(closed.id, "Check a new amendment", "amendment", undefined, "steer", undefined, undefined,
    { type: "coordinator", conversation_id: "1" });
  assert.equal((await tasks.get(closed.id)).state.state, "open");
});

test("triage can send a genuine decision to the owner without buying more work", { timeout: 15_000 }, async t => {
  const { decision, triage, tasks, effects } = await pauseWorker(t, "turns");
  const summary = "Which lease should we renew?";
  assert.deepEqual(await triage(tool("record_task", { ...decision, summary,
    state: { state: "waiting", target: "owner", actor: "user", next_check: null } })), [false]);
  const waits = await readOwnerWaits(tasks);
  assert.deepEqual(waits.map(wait => [wait.task_id, wait.summary]), [[decision.task_id, summary]]);
  assert.deepEqual(effects, []);
  await assert.rejects(tasks.enqueue(decision.task_id, "Decide for the owner", "worker"));
  await tasks.enqueue(decision.task_id, "Use the June lease", "answer", "relay");
  assert.deepEqual(await readOwnerWaits(tasks), []);
});

test("a late child result cannot invalidate the coordinator's pending decision", { timeout: 15_000 }, async t => {
  const { decision, triage, tasks } = await pauseWorker(t, "turns");
  await tasks.admitWith(decision.task_id, async () => ({ value: null, input: { id: "late-result", content: "Found the lease." } }));
  assert.deepEqual(await triage(tool("delegate_task", { ...decision, input: "Read the new evidence." })), [false]);
  assert.equal((await tasks.get(decision.task_id)).state.state, "open");
});

test("an interrupted full claim cannot strand budget-only triage", { timeout: 15_000 }, async t => {
  const { sources, execution, executions, tools, faux, decision, triage } = await pauseWorker(t, "turns");
  faux.setResponses([fauxAssistantMessage("No decision yet.")]);
  await assert.rejects(sources.triage({ type: "triage_sources", instructions: "", model: fixtureModel, cwd: host.cwd, hosts: [host] },
    conversation => executions.bind(conversation.id.toString(), { ...execution, role: "triage" }), [tools.main]), /unaccounted/u);
  assert.equal(await sources.hasWork("budgets"), true);
  assert.deepEqual(await triage(tool("delegate_task", { ...decision, input: "Check the amendment." })), [false]);
});

test("a side chat cannot spend or close the slice reserved for the main coordinator", { timeout: 15_000 }, async t => {
  const { session, tasks, tools, executions, execution, faux, effects, sources, decision } = await pauseWorker(t, "turns");
  const close = { ...decision, state: { state: "resolved", evidence: "The contract expired." }, summary: "No renewal." };
  const sidechat = await session.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
  const root = await session.root(BACKGROUND_CONTEXT);
  for (const conversation of [sidechat, root]) {
    const side = conversation === sidechat;
    const unbind = executions.bind(conversation.id.toString(), side ? { ...execution, role: "sidechat" } : execution);
    try {
      await tasks.inference.configure(conversation, fixtureModel, { extensions: [tools.main] });
      faux.setResponses([
        ...(side ? [tool("delegate_task", { ...decision, input: "Continue." })] : []),
        tool("record_task", close), fauxAssistantMessage("Checked the renewal."),
      ]);
      const submission = await conversation.submit({ type: "input", content: "Review the budget pause." }, BACKGROUND_CONTEXT);
      assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
      const { messages } = await conversation.context(BACKGROUND_CONTEXT);
      assert.deepEqual(messages.flatMap(message => message.role === "toolResult" ? [message.isError] : []), side ? [true, true] : [false]);
      assert.equal(await sources.hasWork(), side);
    } finally { unbind(); }
  }
  assert.deepEqual(effects, []);
  assert.deepEqual((await tasks.get(decision.task_id)).state, close.state);
});
