import { fixtureModel } from "./model.js";
import { ConversationModels } from "../src/models.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createModels, fauxAssistantMessage, fauxProvider, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { AllocationDecisionEntry } from "../src/allocation.js";
import { TaskStore } from "../src/tasks.js";
import { createAppTools, Executions, HostRequests } from "../src/tools.js";
import type { HostCommand } from "../src/generated/HostCommand.js";
import type { HostResult } from "../src/generated/HostResult.js";
import type { WorkerHost } from "../src/generated/WorkerHost.js";
import type { WorkerRef } from "../src/generated/WorkerRef.js";
import type { RuntimeCommand } from "../src/generated/RuntimeCommand.js";
import type { ModelActivity } from "../src/generated/ModelActivity.js";
import { activity, history } from "../src/transcript.js";
import { until } from "./fixtures/until.js";
import { HistoryStore } from "../src/history.js";

const host: WorkerHost = { host_id: null, name: "fixture", rex_server: null, coordinator: null,
  cwd: "/workspace/example", agent_program: "/example/agent" };
const binding: WorkerRef = {
  host_id: "11111111-1111-4111-8111-111111111111",
  session_id: "session:22222222-2222-4222-8222-222222222222",
  window_id: "window:33333333-3333-4333-8333-333333333333",
  block_id: "block:44444444-4444-4444-8444-444444444444",
};

test("interrupt drains the current native turn before admitting queued steering in the same interactive actor", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-interrupt-")); const app = await open(directory);
  const controller = new AbortController(); let running: Promise<unknown> | undefined; let release = () => {};
  try {
    const task = await app.tasks.create({ title: "Steer work", outcome: "Finish the corrected request" });
    await app.tasks.enqueue(task.id, "Start the old direction");
    await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    const saved = await app.tasks.get(task.id); assert.ok(saved.worker.state === "bound");
    const command: Extract<RuntimeCommand, { type: "run_task" }> = { type: "run_task", task_id: task.id, allocation_id: saved.worker.allocation_id,
      binding, instructions: "Current rules", model: fixtureModel, cwd: host.cwd, interactive: true };
    let started = () => {}; const startedTurn = new Promise<void>((resolve) => { started = resolve; });
    const drain = new Promise<void>((resolve) => { release = resolve; }); let abortSeen = () => {};
    const aborted = new Promise<void>((resolve) => { abortSeen = resolve; });
    app.faux.setResponses([async (_context, options) => {
      const signal = options?.signal; assert.ok(signal); started();
      await new Promise<void>((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); });
      abortSeen(); await drain; return fauxAssistantMessage("Discarded old direction");
    }, fauxAssistantMessage("Corrected direction completed")]);
    const conversation = await app.tasks.conversation(task.conversation_id); const answers: string[] = [];
    let idle = () => {}; const idleTurn = new Promise<void>((resolve) => { idle = resolve; });
    let interrupt: Promise<void> | undefined;
    running = app.tasks.run(command, () => () => {}, [], undefined, undefined, {
      signal: controller.signal, async ready() {}, answer(_id, value) { answers.push(value); }, idle() { idle(); },
      beforeTurn() { return interrupt ?? Promise.resolve(); },
    });
    await startedTurn;
    interrupt = (async () => { await conversation.abort(BACKGROUND_CONTEXT); })();
    await aborted;
    await app.tasks.input(command, "Use the corrected direction instead", "steering");
    assert.equal(app.tasks.isRunning(task.id), true, "Interrupted work stays guarded until native cancellation drains");
    assert.equal(app.faux.state.callCount, 1);
    release(); await interrupt; await idleTurn;
    assert.deepEqual(answers, ["Corrected direction completed"]); assert.equal(app.faux.state.callCount, 2);
    const idleAgain = new Promise<void>((resolve) => { idle = resolve; });
    let restarted = () => {}; const nextStarted = new Promise<void>((resolve) => { restarted = resolve; });
    app.faux.setResponses([async (_context, options) => {
      const signal = options?.signal; assert.ok(signal); restarted();
      await new Promise<void>((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); });
      return fauxAssistantMessage("Discarded second direction");
    }, fauxAssistantMessage("Second correction completed")]);
    await app.tasks.input(command, "Start another direction", "second-direction"); await nextStarted;
    interrupt = (async () => { await conversation.abort(BACKGROUND_CONTEXT); })();
    await app.tasks.input(command, "Correct that direction too", "second-steering"); await interrupt; await idleAgain;
    assert.deepEqual(answers, ["Corrected direction completed", "Second correction completed"]); assert.equal(app.faux.state.callCount, 4);
    assert.deepEqual((await app.tasks.get(task.id)).pending, []);
    const visible = (await history(conversation, null, new HistoryStore(app.session))).flatMap((frame) => frame.messages);
    assert.deepEqual(visible.filter((message) => message.role === "user").map((message) => message.text),
      ["Start the old direction", "Use the corrected direction instead", "Start another direction", "Correct that direction too"]);
    assert.equal(visible.some((message) => message.text === "Discarded old direction"), false);
    assert.equal(visible.some((message) => message.text === "Discarded second direction"), false);
    controller.abort(); await running; running = undefined;
    assert.equal((await app.tasks.get(task.id)).conversation_id, task.conversation_id);
  } finally { release(); controller.abort(); await running?.catch(() => {}); await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("confirmed session loss reopens the same history while its actor keeps working, and preserves child assignments", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-session-reopen-")); const app = await open(directory);
  const controller = new AbortController(); let running: Promise<unknown> | undefined; let release = () => {};
  try {
    const task = await app.tasks.create({ title: "Continue closed work", outcome: "Finish the same task", model: fixtureModel });
    await app.tasks.enqueue(task.id, "Original request");
    await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    const child = await app.tasks.createAgent(task.id, { id: "review", title: "Review", outcome: "Review the work", input: "Keep the assignment", inputId: "review", model: fixtureModel });
    await app.tasks.dispatchAgent(task.id, child.id, async () => ({ type: "spawned", binding: { ...binding, block_id: "block:55555555-5555-4555-8555-555555555555" } }));
    const saved = await app.tasks.get(task.id); assert.ok(saved.worker.state === "bound");
    const old: Extract<RuntimeCommand, { type: "run_task" }> = { type: "run_task", task_id: task.id, allocation_id: saved.worker.allocation_id,
      binding, instructions: "Current rules", model: fixtureModel, cwd: host.cwd, interactive: true };
    const conversation = await app.tasks.conversation(task.conversation_id);
    let started = () => {}; const startedTurn = new Promise<void>((resolve) => { started = resolve; });
    const drain = new Promise<void>((resolve) => { release = resolve; });
    app.faux.setResponses([async () => { started(); await drain; return fauxAssistantMessage("Finished after the tab closed"); },
      fauxAssistantMessage("Continued after the closed tab")]);
    const observer = { signal: controller.signal, async ready() {}, answer() {}, idle() {} };
    running = app.tasks.run(old, () => () => {}, [], undefined, undefined, observer);
    await startedTurn; controller.abort(); await running; running = undefined;
    await app.tasks.enqueue(task.id, "Continue after closing the session", "after-close");
    const replacement = { ...binding, session_id: "session:66666666-6666-4666-8666-666666666666", block_id: "block:77777777-7777-4777-8777-777777777777" };
    let creates = 0;
    const reopened = await app.tasks.dispatch(task.id, host, async (command) => {
      if (command.type === "on_node") { assert.equal(command.host_id, binding.host_id); assert.equal(command.command.type, "inspect_worker"); return { type: "worker_presence", presence: { state: "missing_session" } }; }
      if (command.type === "resume_worker") return { type: "failed", message: "The session no longer exists", delivery: "not_started" };
      assert.equal(command.type, "spawn_workspace_worker"); creates += 1; return { type: "spawned", binding: replacement };
    });
    assert.equal(app.tasks.isRunning(task.id), true, "Presenting a new session must not stop the actor that is still working");
    assert.equal(app.faux.state.callCount, 1);
    assert.equal(creates, 1); assert.equal(reopened.conversation_id, task.conversation_id); assert.equal(reopened.id, task.id);
    assert.deepEqual(reopened.model, fixtureModel); assert.equal(reopened.agents[0]?.conversation_id, child.conversation_id);
    assert.equal(reopened.agents[0]?.worker.state, "unassigned"); assert.equal(reopened.agents[0]?.pending[0]?.content, "Keep the assignment");
    assert.equal(reopened.pending[0]?.id, "after-close"); assert.equal(reopened.summary, ""); assert.ok(reopened.worker.state === "bound");
    assert.notEqual(reopened.worker.allocation_id, old.allocation_id);
    await assert.rejects(app.tasks.run(old, () => () => {}, [], undefined, undefined, observer), /binding is not confirmed/);
    release();
    await until(async () => !app.tasks.isRunning(task.id) && (await app.tasks.get(task.id)).pending.length === 0,
      "The actor must finish its turn and the queued input with no terminal attached");
    const result = await app.tasks.run({ ...old, allocation_id: reopened.worker.allocation_id, binding: replacement, interactive: false }, () => () => {});
    assert.equal(result.text, "Continued after the closed tab"); assert.equal(app.faux.state.callCount, 2);
    const visible = (await history(conversation, null, new HistoryStore(app.session))).flatMap((frame) => frame.messages);
    assert.deepEqual(visible.filter((message) => message.role === "final").map((message) => message.text),
      ["Finished after the tab closed", "Continued after the closed tab"]);
    assert.equal((await app.tasks.get(task.id)).pending.length, 0);
    let childCreates = 0;
    const continued = await app.tasks.continueAgent(task.id, child.id, "Continue the retained review", "review-after-close", async (command) => {
      assert.equal(command.type, "spawn_subagent"); assert.equal(command.parent.session_id, replacement.session_id); childCreates += 1;
      return { type: "spawned", binding: { ...replacement, block_id: "block:88888888-8888-4888-8888-888888888888" } };
    });
    assert.equal(childCreates, 1); assert.equal(continued.agents[0]?.conversation_id, child.conversation_id);
    assert.deepEqual(continued.agents[0]?.pending.map((input) => input.content), ["Keep the assignment", "Continue the retained review"]);
  } finally { release(); controller.abort(); await running?.catch(() => {}); await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("a failed Rex resume retains its binding for a later retry without substituting an allocation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-session-unknown-")); const app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Retain work", outcome: "Keep its ownership" });
    await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    await app.tasks.enqueue(task.id, "Keep this request", "pending"); let creates = 0;
    const original = await app.tasks.get(task.id);
    await assert.rejects(app.tasks.dispatch(task.id, host, async (command) => {
      if (command.type === "spawn_workspace_worker") creates += 1;
      return { type: "failed", delivery: "not_started", message: "The owning host is unreachable" };
    }), /resume failed/);
    const retained = await app.tasks.get(task.id);
    assert.deepEqual(retained.worker, original.worker); assert.equal(creates, 0);
    assert.equal(retained.pending[0]?.id, "pending"); assert.equal(retained.conversation_id, task.conversation_id);
    await app.tasks.dispatch(task.id, host, async (command) => {
      assert.equal(command.type, "resume_worker"); return { type: "written" };
    });
    assert.equal(creates, 0);
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

for (const delivery of [undefined, "outcome_uncertain"]) for (const child of [false, true]) {
  test(`${child ? "child" : "task"} resume keeps ${delivery ?? "legacy"} failures uncertain until native reconciliation`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-resume-delivery-")); let app = await open(directory);
    try {
      const task = await app.tasks.create({ title: "Retain native ownership", outcome: "Continue exact work" });
      await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
      const agent = child ? await app.tasks.createAgent(task.id, { id: "review", title: "Review", outcome: "Retain child", input: "Review", inputId: "first" }) : undefined;
      if (agent !== undefined) await app.tasks.dispatchAgent(task.id, agent.id, async () => ({ type: "spawned", binding: { ...binding, block_id: "block:55555555-5555-4555-8555-555555555555" } }));
      const before = await app.tasks.get(task.id), actor = agent === undefined ? before : before.agents[0]; assert.ok(actor?.worker.state === "bound");
      let resumes = 0;
      const failed: (command: HostCommand) => Promise<HostResult> = async command => {
        if (command.type === "on_node") return { type: "worker_presence", presence: { state: "present", running: false } };
        assert.equal(command.type, child ? "resume_agent_worker" : "resume_worker"); resumes += 1;
        return delivery === undefined ? { type: "failed", message: "Receipt is unavailable" }
          : { type: "failed", message: "Receipt is unavailable", delivery: "outcome_uncertain" };
      };
      await assert.rejects(agent === undefined ? app.tasks.dispatch(task.id, host, failed) : app.tasks.dispatchAgent(task.id, agent.id, failed));
      const retained = await app.tasks.get(task.id), uncertain = agent === undefined ? retained : retained.agents[0];
      assert.equal(uncertain?.worker.state, "resume_uncertain", "Unproven delivery cannot make an issued resume reusable");
      assert.equal(resumes, 1); assert.equal(uncertain?.conversation_id, actor.conversation_id);
      await app.session.close(BACKGROUND_CONTEXT); app = await open(directory);
      let inspections = 0;
      const reconcile: (command: HostCommand) => Promise<HostResult> = async command => {
        assert.equal(command.type, "on_node"); inspections += 1;
        return { type: "worker_presence", presence: { state: "present", running: true } };
      };
      const recovered = agent === undefined ? await app.tasks.dispatch(task.id, host, reconcile) : await app.tasks.dispatchAgent(task.id, agent.id, reconcile);
      assert.equal((agent === undefined ? recovered : recovered.agents[0])?.worker.state, "bound");
      assert.equal(inspections, 1, "Reconciliation must inspect the retained binding without issuing another resume");
    } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
  });
}

test("an interactive task serializes local and chief inputs, wakes while idle and reopens its actual history", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-interactive-")); let app = await open(directory);
  const controller = new AbortController(); let running: Promise<unknown> | undefined;
  let stop: (() => Promise<void>) | undefined; let releaseTurn = () => {}; let releaseAdmission = () => {};
  try {
    const task = await app.tasks.create({ title: "Interactive work", outcome: "Retain and finish follow-ups" });
    await app.tasks.enqueue(task.id, "Initial chief instruction");
    await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    const saved = await app.tasks.get(task.id); assert.ok(saved.worker.state === "bound");
    const command: Extract<RuntimeCommand, { type: "run_task" }> = { type: "run_task", task_id: task.id,
      allocation_id: saved.worker.allocation_id, binding, instructions: "Current instructions", model: fixtureModel, cwd: host.cwd, interactive: true };
    const answers: string[] = []; const live: ModelActivity[] = []; const inputs: string[] = []; let idleCount = 0; let wake = () => {};
    const idle = async (count: number) => { while (idleCount < count) await new Promise<void>((resolve) => { wake = resolve; }); };
    app.faux.setResponses([fauxAssistantMessage([fauxThinking("Published reasoning summary."), { type: "text", text: "Initial answer" }]),
      fauxAssistantMessage("Chief follow-up answer")]);
    running = app.tasks.run(command, () => () => {}, [], undefined, undefined, {
      signal: controller.signal,
      async ready(conversation) { assert.equal(conversation.id.toString(), task.conversation_id); stop = await activity(app.session, conversation, (event) => live.push(event),
        (message) => { if (message.role === "user") inputs.push(message.text); }); },
      answer(_id, text) { answers.push(text); }, idle() { idleCount += 1; wake(); },
    });
    assert.equal(await Promise.race([idle(1).then(() => "idle"), running.then(() => "exited")]), "idle", "The task tab must remain attached after its first answer");
    assert.equal(app.tasks.isRunning(task.id), false, "An idle UI is a lease, not unfinished work");
    await assert.rejects(app.tasks.run(command, () => () => {}), /attached worker/);
    await app.tasks.enqueue(task.id, "Chief follow-up while the tab is idle");
    await app.tasks.dispatch(task.id, host, async () => { throw new Error("An attached worker must wake without another Rex session"); });
    await idle(2);
    let started = () => {};
    const startedTurn = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { releaseTurn = resolve; });
    app.faux.setResponses([async () => { started(); await gate; return fauxAssistantMessage("Local follow-up answer"); },
      fauxAssistantMessage("Queued chief answer")]);
    let admitStarted = () => {};
    const admitting = new Promise<void>((resolve) => { admitStarted = resolve; });
    const admissionGate = new Promise<void>((resolve) => { releaseAdmission = resolve; }); let failOne = true;
    app.tasks.guardResources({ async attach() {
      if (failOne) { failOne = false; admitStarted(); await admissionGate; throw new Error("Resource admission refused"); }
    } });
    const refused = app.tasks.enqueue(task.id, "This refused input must not hide another active turn", "refused");
    await admitting;
    assert.equal(app.tasks.isRunning(task.id), true, "The admission guard protects work while the resource check is still pending");
    await app.tasks.input(command, "Reply typed directly in the task tab", "local-input");
    await startedTurn;
    releaseAdmission(); await assert.rejects(refused, /Resource admission refused/);
    assert.equal(app.tasks.isRunning(task.id), true, "A refused concurrent admission cannot clear another turn's busy guard");
    await app.tasks.enqueue(task.id, "Chief input while the local turn runs", "chief-input");
    assert.equal(app.tasks.isRunning(task.id), true);
    releaseTurn(); await idle(3);
    assert.deepEqual(answers, ["Initial answer", "Chief follow-up answer", "Local follow-up answer", "Queued chief answer"]);
    controller.abort(); await running; running = undefined; await stop?.(); stop = undefined;
    assert.equal(live.flatMap((event) => event.type === "thinking" ? [event.text] : []).join(""), "Published reasoning summary.");
    assert.deepEqual(inputs, ["Initial chief instruction", "Chief follow-up while the tab is idle", "Reply typed directly in the task tab", "Chief input while the local turn runs"]);
    await app.tasks.detachActors();
    await app.session.close(BACKGROUND_CONTEXT); app = await open(directory);
    const reopened = await app.tasks.get(task.id); assert.equal(reopened.conversation_id, task.conversation_id);
    const frames = await history(await app.tasks.conversation(reopened.conversation_id), null, new HistoryStore(app.session));
    const visible = frames.flatMap((frame) => frame.messages);
    assert.deepEqual(visible.filter((message) => message.role === "user").map((message) => message.text),
      ["Initial chief instruction", "Chief follow-up while the tab is idle", "Reply typed directly in the task tab", "Chief input while the local turn runs"]);
    assert.deepEqual(visible.filter((message) => message.role === "final").map((message) => message.text), answers);
    assert.equal(app.faux.state.callCount, 0, "Rendering stored history must not run a model");
  } finally {
    releaseAdmission(); releaseTurn(); controller.abort(); await running?.catch(() => {}); await stop?.();
    await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true });
  }
});

test("an idle interactive child delivers its result and accepts another assignment without blocking parent resolution", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-interactive-child-")); const app = await open(directory);
  const controller = new AbortController(); let running: Promise<unknown> | undefined;
  try {
    const task = await app.tasks.create({ title: "Parent", outcome: "Complete after review" });
    await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    const child = await app.tasks.createAgent(task.id, { id: "review", title: "Review", outcome: "Review the change",
      input: "Review the first change", inputId: "review-first", model: fixtureModel });
    const childBinding = { ...binding, block_id: "block:55555555-5555-4555-8555-555555555555" };
    await app.tasks.dispatchAgent(task.id, child.id, async () => ({ type: "spawned", binding: childBinding }));
    const saved = (await app.tasks.get(task.id)).agents[0]; assert.ok(saved?.worker.state === "bound");
    const command: Extract<RuntimeCommand, { type: "run_task" }> = { type: "run_task", task_id: task.id, agent_id: child.id,
      allocation_id: saved.worker.allocation_id, binding: childBinding, instructions: "", model: fixtureModel, cwd: host.cwd, interactive: true };
    app.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("report_result", { summary: "Review passed" }), { stopReason: "toolUse" }), fauxAssistantMessage("First review complete"),
      fauxAssistantMessage(fauxToolCall("report_result", { summary: "Review passed" }), { stopReason: "toolUse" }), fauxAssistantMessage("Second review complete"),
    ]);
    let idleCount = 0; let wake = () => {};
    const idle = async (count: number) => { while (idleCount < count) await new Promise<void>((resolve) => { wake = resolve; }); };
    const attach = (signal: AbortSignal) => app.tasks.run(command, (conversation) => app.executions.bind(conversation.id.toString(), {
      cwd: host.cwd, hosts: [host], call: async () => { throw new Error("No Rex effects expected"); },
    }), [app.tools.agent], undefined, undefined, {
      signal, async ready() {}, answer() {}, idle() { idleCount += 1; wake(); },
    });
    running = attach(controller.signal);
    await idle(1);
    assert.equal((await app.tasks.get(task.id)).pending.length, 1, "The parent gets the result before the tab closes");
    assert.equal((await app.tasks.waitAgents(task.id, 0))[0]?.state.state, "done");
    assert.equal(app.tasks.canResolve(await app.tasks.get(task.id)), true);
    await app.tasks.continueAgent(task.id, child.id, "Review the second change", "review-second");
    await idle(2);
    assert.equal((await app.tasks.get(task.id)).pending.length, 2);
    assert.equal(app.tasks.canResolve(await app.tasks.get(task.id)), true);
    controller.abort(); await running;
    const reattached = new AbortController();
    running = attach(reattached.signal); await idle(3);
    assert.equal((await app.tasks.get(task.id)).pending.length, 2, "Detaching and reattaching does not publish the child result again");
    assert.equal(app.faux.state.callCount, 4);
    reattached.abort(); await running; running = undefined;
  } finally { controller.abort(); await running?.catch(() => {}); await app.tasks.detachActors(); await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("a child whose terminal detaches before its first turn still runs its assignment and reports it once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-detached-child-")); const app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Parent", outcome: "Complete after review" });
    await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    const child = await app.tasks.createAgent(task.id, { id: "review", title: "Review", outcome: "Review the change",
      input: "Keep this assignment pending", inputId: "review-pending", model: fixtureModel });
    const childBinding = { ...binding, block_id: "block:55555555-5555-4555-8555-555555555555" };
    await app.tasks.dispatchAgent(task.id, child.id, async () => ({ type: "spawned", binding: childBinding }));
    const saved = (await app.tasks.get(task.id)).agents[0]; assert.ok(saved?.worker.state === "bound");
    app.faux.setResponses([fauxAssistantMessage("Reviewed with no terminal attached")]);
    const controller = new AbortController(); controller.abort();
    await app.tasks.run({ type: "run_task", task_id: task.id, agent_id: child.id,
      allocation_id: saved.worker.allocation_id, binding: childBinding, instructions: "", model: fixtureModel, cwd: host.cwd, interactive: true },
    () => () => {}, [], undefined, undefined, { signal: controller.signal, async ready() {}, answer() {}, idle() {} });
    await until(async () => !app.tasks.isRunning(task.id) && (await app.tasks.get(task.id)).agents[0]?.state.state === "done",
      "The child must finish its assignment after its terminal detached");
    const finished = await app.tasks.get(task.id);
    assert.equal(finished.agents[0]?.pending.length, 0); assert.equal(finished.agents[0]?.summary, "Reviewed with no terminal attached");
    assert.equal(finished.pending.filter((input) => input.id.startsWith("agent-result:review:")).length, 1, "The parent receives the child's result once");
    assert.equal(app.faux.state.callCount, 1);
  } finally { await app.tasks.detachActors(); await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("task agents own conversations and named terminals in one Rex session, then wake their parent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-child-")); let app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Inspect change", outcome: "Verify and finish the change" });
    await app.tasks.enqueue(task.id, "Delegate the review and finish after its result.");
    await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    let parent = await app.tasks.get(task.id);
    if (parent.worker.state !== "bound") throw new Error("Missing parent binding");
    const childBinding = { ...binding, window_id: "window:55555555-5555-4555-8555-555555555555",
      block_id: "block:66666666-6666-4666-8666-666666666666" };
    app.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("spawn_agent", { title: "Review", outcome: "Review the bounded change", input: "Inspect the current change." }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("record_task", { summary: "Too soon", state: { state: "resolved", evidence: "No review result yet" } }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Review is running."),
    ]);
    let nativeCreates = 0;
    await app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: parent.worker.allocation_id,
      binding, instructions: "", model: fixtureModel, cwd: host.cwd }, (conversation) => app.executions.bind(conversation.id.toString(), {
        cwd: host.cwd, hosts: [host], call: async (command) => {
          assert.equal(command.type, "spawn_subagent");
          if (command.type !== "spawn_subagent") throw new Error("Expected child allocation");
          nativeCreates += 1;
          const saved = await app.tasks.get(task.id); const agent = saved.agents[0]; assert.ok(agent);
          assert.equal(agent.worker.state, "allocating"); assert.equal(agent.pending.length, 1);
          assert.equal(command.parent.session_id, binding.session_id); assert.equal(command.title, "Review");
          assert.notEqual(agent.conversation_id, task.conversation_id);
          return { type: "spawned", binding: childBinding };
        },
      }), [app.tools.host, app.tools.worker]);
    assert.equal(nativeCreates, 1); parent = await app.tasks.get(task.id); assert.equal(parent.state.state, "open");
    const child = parent.agents[0]; assert.ok(child); assert.equal(child.worker.state, "bound");
    if (child.worker.state !== "bound") throw new Error("Missing child binding");
    app.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("record_task", { task_id: task.id, summary: "Unauthorized parent change", state: { state: "resolved", evidence: "Child cannot resolve parent" } }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("report_result", { summary: "Reviewed the change; concrete checks passed." }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Review complete."),
    ]);
    const replacement = { ...binding, block_id: "block:77777777-7777-4777-8777-777777777777" };
    let resumed = 0;
    await app.tasks.run({ type: "run_task", task_id: task.id, agent_id: child.id, allocation_id: child.worker.allocation_id,
      binding: childBinding, instructions: "", model: fixtureModel, cwd: host.cwd }, (conversation) => app.executions.bind(conversation.id.toString(), {
        cwd: host.cwd, hosts: [host], call: async () => { throw new Error("No direct child host effects expected"); },
      }), [app.tools.host, app.tools.agent], async (command) => {
        assert.equal(command.type, "resume_worker"); resumed += 1;
        assert.equal((await app.tasks.get(task.id)).pending.length, 1);
        return { type: "spawned", binding: replacement };
      });
    assert.equal(resumed, 1); parent = await app.tasks.get(task.id);
    assert.equal(parent.state.state, "open"); assert.equal(parent.agents[0]?.state.state, "done");
    assert.equal(parent.agents[0]?.summary, "Reviewed the change; concrete checks passed.");
    const childConversation = await app.tasks.conversation(child.conversation_id);
    await childConversation.submit({ type: "write", entry: { kind: "fixture.child_evidence", model: [
      { role: "user", content: "The zirconium connector detail exists only in the reviewer conversation.", timestamp: Date.now() },
    ] } }, BACKGROUND_CONTEXT);
    await app.session.close(BACKGROUND_CONTEXT); app = await open(directory);
    parent = await app.tasks.get(task.id); assert.equal(parent.agents.length, 1); assert.equal(parent.pending.length, 1);
    assert.equal((await app.tasks.search("zirconium connector"))[0]?.id, task.id);
    assert.match(await app.tasks.history(task.id, 120_000, child.id), /zirconium connector/);
    if (parent.worker.state !== "bound") throw new Error("Missing resumed binding");
    app.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("read_agents", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("record_task", { summary: "Finished after review", state: { state: "resolved", evidence: "Review and checks passed" } }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Finished after review."),
    ]);
    await app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: parent.worker.allocation_id,
      binding: replacement, instructions: "", model: fixtureModel, cwd: host.cwd }, (conversation) => app.executions.bind(conversation.id.toString(), {
        cwd: host.cwd, hosts: [host], call: async () => { throw new Error("Parent result should reuse the conversation"); },
      }), [app.tools.host, app.tools.worker]);
    assert.equal((await app.tasks.get(task.id)).state.state, "resolved");
    assert.match(await app.tasks.history(task.id), /concrete checks passed/);
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});
async function open(directory: string) {
  const database = await openNodeSqliteDatabase(join(directory, "session.sqlite"));
  await database.exec("PRAGMA synchronous = FULL");
  const storage = await SqliteStorage.open(database);
  const faux = fauxProvider({ provider: "openai", models: [{ id: "fixture" }], tokensPerSecond: 1_000_000 });
  const models = createModels(); models.setProvider(faux.provider);
  const registry = createRegistry();
  const session = await Harness.open(storage, { models, registry, identity: { attribution: null } }, BACKGROUND_CONTEXT);
  const tasks = new TaskStore(session, new ConversationModels(models));
  const executions = new Executions();
  const tools = createAppTools(tasks, executions);
  registry.install(tools.host); registry.install(tools.main); registry.install(tools.worker); registry.install(tools.agent); registry.install(tools.legacy);
  return { session, tasks, executions, tools, faux };
}

test("task creation is idempotent and source links/full history survive SQLite reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-"));
  let app = await open(directory);
  try {
    const id = randomUUID();
    const source = { provider: "mail", account: "alpha", thread_id: "thread-one" };
    const created = await app.tasks.create({ id, title: "Supplier quote", outcome: "Resolve the quote", sources: [source] });
    const duplicate = await app.tasks.create({ id, title: "Ignored duplicate", outcome: "Not another conversation" });
    assert.equal(duplicate.conversation_id, created.conversation_id);
    assert.equal((await app.tasks.list()).length, 1);
    const conversation = await app.tasks.conversation(created.conversation_id);
    await conversation.submit({ type: "write", entry: { kind: "fixture.evidence", model: [
      { role: "user", content: "The original message names the violet capacitor.", timestamp: Date.now() },
    ] } }, BACKGROUND_CONTEXT);
    await conversation.submit({ type: "write", entry: { kind: "fixture.later_context", model: [
      { role: "user", content: "Later unrelated context. ".repeat(6000), timestamp: Date.now() },
    ] } }, BACKGROUND_CONTEXT);
    await app.session.close(BACKGROUND_CONTEXT);
    app = await open(directory);
    assert.equal((await app.tasks.search("violet capacitor"))[0]?.id, id);
    assert.equal((await app.tasks.search("", [source]))[0]?.id, id);
    assert.equal((await app.tasks.search("", [{ ...source, account: "beta" }])).length, 0);
    assert.doesNotMatch(await app.tasks.history(id), /violet capacitor/, "Read context is bounded while lookup still searches original history");
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("several relevant conversations remain distinct and searchable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-")); const app = await open(directory);
  try {
    const source = { provider: "mail", account: "alpha", thread_id: "offer" };
    const listing = await app.tasks.create({ title: "Marketplace listing", outcome: "Price the jacket", sources: [source] });
    const offer = await app.tasks.create({ title: "Marketplace offer", outcome: "Resolve the jacket offer", sources: [source] });
    assert.notEqual(listing.conversation_id, offer.conversation_id);
    assert.deepEqual(new Set((await app.tasks.search("jacket", [source])).map((task) => task.id)), new Set([listing.id, offer.id]));
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("task input bytes are bounded and stable input IDs cannot change content", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-")); const app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Bounded work", outcome: "Drain a bounded instruction queue" });
    const id = randomUUID();
    await app.tasks.enqueue(task.id, "First instruction", id); await app.tasks.enqueue(task.id, "First instruction", id);
    await assert.rejects(app.tasks.enqueue(task.id, "Changed instruction", id), /different content/);
    await assert.rejects(app.tasks.enqueue(task.id, "🧪".repeat(20_000)), /UTF-8 bytes/);
    assert.equal((await app.tasks.get(task.id)).pending.length, 1);
    assert.equal((await app.tasks.get(task.id)).pending[0]?.content, "First instruction");
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("input arriving during recovered history finalization is drained by the attached worker", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-")); const app = await open(directory);
  let releaseHistory: () => void = () => {};
  try {
    const task = await app.tasks.create({ title: "Recover work", outcome: "Finish every admitted instruction" });
    await app.tasks.enqueue(task.id, "Initial instruction");
    await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    const saved = await app.tasks.get(task.id);
    if (saved.worker.state !== "bound") throw new Error("Missing binding");
    const command = { type: "run_task", task_id: task.id, allocation_id: saved.worker.allocation_id,
      binding, instructions: "", model: fixtureModel, cwd: host.cwd };
    app.faux.setResponses([fauxAssistantMessage("Initial result")]);
    await app.tasks.run({ ...command, type: "run_task" }, () => () => {});
    let historyStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => { historyStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseHistory = resolve; });
    const nativeConversation = app.tasks.conversation.bind(app.tasks);
    let pause = true;
    app.tasks.conversation = async (id) => {
      const conversation = await nativeConversation(id);
      if (id === task.conversation_id && pause) {
        const entries = conversation.entries.bind(conversation);
        conversation.entries = async (filter, limit, cursor, context) => {
          const page = await entries(filter, limit, cursor, context);
          if (pause) { pause = false; historyStarted(); await gate; }
          return page;
        };
      }
      return conversation;
    };
    app.faux.setResponses([fauxAssistantMessage("Follow-up drained without another dispatch.")]);
    const running = app.tasks.run({ ...command, type: "run_task" }, () => () => {}, [], undefined, undefined,
      { signal: new AbortController().signal, async ready() {}, answer() {}, idle() {} });
    await started;
    await app.tasks.enqueue(task.id, "Follow-up during finalization");
    await app.tasks.dispatch(task.id, host, async () => { throw new Error("The attached actor must drain this input"); });
    releaseHistory(); await running;
    assert.equal((await app.tasks.get(task.id)).pending.length, 0);
    assert.match(await app.tasks.history(task.id), /Follow-up drained/);
    assert.equal(app.faux.state.callCount, 2);
  } finally { releaseHistory(); await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("delegation persists the chosen repository cwd and bound tasks reuse it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-")); const app = await open(directory);
  try {
    const root = await app.session.root(BACKGROUND_CONTEXT);
    const cwd = "/workspace/board"; let nativeCalls = 0;
    const release = app.executions.bind(root.id.toString(), { model: fixtureModel, cwd: host.cwd, hosts: [host], call: async (command) => {
      assert.ok(command.type === "spawn_workspace_worker" || command.type === "resume_worker");
      if (command.type !== "spawn_workspace_worker" && command.type !== "resume_worker") throw new Error("Expected a task worker");
      assert.equal(command.host.cwd, cwd); nativeCalls += 1;
      return { type: "spawned", binding };
    } });
    try {
      await root.configure({ model: { provider: "openai", modelId: "fixture" }, extensions: [app.tools.main] }, BACKGROUND_CONTEXT);
      app.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("delegate_task", { input: "Inspect the repository", title: "Board change", outcome: "Verify the change", cwd }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Started the repository task."),
      ]);
      await (await root.submit({ type: "input", content: "Work in the board repository" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
      const task = (await app.tasks.list())[0]; assert.ok(task);
      assert.equal(task.worker.state, "bound");
      if (task.worker.state !== "bound") throw new Error("Missing repository worker");
      assert.equal(task.worker.host.cwd, cwd); assert.equal(task.pending.length, 1);
      app.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("delegate_task", { task_id: task.id, input: "Wrong repository", cwd: "/workspace/other" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("This task belongs to its existing repository."),
      ]);
      await (await root.submit({ type: "input", content: "Try changing its repository" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
      assert.equal(nativeCalls, 1); assert.equal((await app.tasks.get(task.id)).pending.length, 1);
      app.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("delegate_task", { task_id: task.id, input: "Continue its original repository" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Continued its existing repository."),
      ]);
      await (await root.submit({ type: "input", content: "Continue the task" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
      assert.equal(nativeCalls, 2);
      const continued = await app.tasks.get(task.id);
      if (continued.worker.state !== "bound") throw new Error("Missing continued worker");
      app.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("exec", { program: "inspect", args: [] }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Inspected the chosen repository."), fauxAssistantMessage("Continued the chosen repository."),
      ]);
      await app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: continued.worker.allocation_id,
        binding, instructions: "Repository guidance", model: fixtureModel, cwd }, (conversation, workerHost) => {
        assert.equal(workerHost.cwd, cwd);
        return app.executions.bind(conversation.id.toString(), { cwd: workerHost.cwd, hosts: [workerHost], call: async (command) => {
          assert.equal(command.type, "exec"); if (command.type !== "exec") throw new Error("Expected repository operation");
          assert.equal(command.cwd, cwd); return { type: "process", exit_code: 0, stdout: "Verified", stderr: "", truncated: false };
        } });
      }, [app.tools.host, app.tools.worker]);
      assert.equal((await app.tasks.get(task.id)).pending.length, 0);
    } finally { release(); }
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("allocation is committed before the native create and concurrent dispatch cannot duplicate it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-")); const app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Inspect board", outcome: "Verify source state" });
    await app.tasks.enqueue(task.id, "Check the current source.");
    let calls = 0;
    const call = async (command: HostCommand): Promise<HostResult> => {
      calls += 1;
      assert.equal(command.type, "spawn_workspace_worker");
      const saved = await app.tasks.get(task.id);
      assert.equal(saved.worker.state, "allocating"); assert.equal(saved.pending.length, 1);
      return { type: "spawned", binding };
    };
    const results = await Promise.allSettled([app.tasks.dispatch(task.id, host, call), app.tasks.dispatch(task.id, host, call)]);
    assert.equal(calls, 1);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal((await app.tasks.get(task.id)).worker.state, "bound");
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("an interrupted create stays uncertain after reopen and cannot create a second session", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-")); let app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Check source", outcome: "Verify source" });
    await assert.rejects(app.tasks.dispatch(task.id, host, async () => { throw new Error("lost receipt"); }), /could not be confirmed/);
    await app.session.close(BACKGROUND_CONTEXT); app = await open(directory);
    let calls = 0;
    await assert.rejects(app.tasks.dispatch(task.id, host, async () => { calls += 1; return { type: "spawned", binding }; }), /reconciliation/);
    assert.equal(calls, 0); assert.equal((await app.tasks.get(task.id)).worker.state, "uncertain");
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("a root create that Rex never received leaves the task unassigned and the next dispatch claims a new allocation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-")); const app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Start after outage", outcome: "Start once Rex is back" });
    await app.tasks.enqueue(task.id, "Keep this request", "retained");
    const allocations: string[] = [];
    const spawn = (result: HostResult) => async (command: HostCommand): Promise<HostResult> => {
      if (command.type !== "spawn_workspace_worker") throw new Error(`Unexpected ${command.type}`);
      allocations.push(command.allocation_id); return result;
    };
    await assert.rejects(app.tasks.dispatch(task.id, host, spawn({ type: "not_started", message: "Rex CLI or server is unavailable" })),
      /no terminal was created .* retried on the next dispatch/);
    const retained = await app.tasks.get(task.id);
    assert.deepEqual(retained.worker, { state: "unassigned" }); assert.deepEqual(retained.pending.map((input) => input.id), ["retained"]);
    const bound = await app.tasks.dispatch(task.id, host, spawn({ type: "spawned", binding }));
    assert.equal(allocations.length, 2); assert.notEqual(allocations[0], allocations[1]);
    assert.ok(bound.worker.state === "bound"); assert.equal(bound.worker.allocation_id, allocations[1]);
    const conversation = await app.tasks.conversation(task.conversation_id);
    const receipts = (await conversation.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT)).items.filter(AllocationDecisionEntry.is);
    assert.deepEqual(receipts.map((entry) => [entry.data.previous.state, entry.data.current.state, entry.data.result.type, entry.data.reason]), [
      ["unassigned", "allocating", "pending", "Claimed one new session before requesting native creation"],
      ["allocating", "unassigned", "not_started", "Worker creation did not start; no session was created"],
      ["unassigned", "allocating", "pending", "Claimed one new session before requesting native creation"],
      ["allocating", "bound", "spawned", "Confirmed the new session and its terminal binding"],
    ]);
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("a child create that Rex never received leaves the agent unassigned and the next dispatch claims a new allocation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-")); const app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Parent", outcome: "Finish after review", model: fixtureModel });
    await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    const child = await app.tasks.createAgent(task.id, { id: "review", title: "Review", outcome: "Review the change", input: "Inspect the evidence.", inputId: "review-input" });
    const allocations: string[] = [];
    const spawn = (result: HostResult) => async (command: HostCommand): Promise<HostResult> => {
      if (command.type !== "spawn_subagent") throw new Error(`Unexpected ${command.type}`);
      allocations.push(command.allocation_id); return result;
    };
    await assert.rejects(app.tasks.dispatchAgent(task.id, child.id, spawn({ type: "not_started", message: "Rex CLI or server is unavailable" })),
      /no terminal was created .* retried on the next dispatch/);
    const retained = await app.tasks.get(task.id);
    assert.deepEqual(retained.agents[0]?.worker, { state: "unassigned" }); assert.deepEqual(retained.agents[0]?.pending, child.pending);
    assert.ok(retained.worker.state === "bound"); assert.deepEqual(retained.worker.binding, binding);
    const childBinding = { ...binding, block_id: "block:55555555-5555-4555-8555-555555555555" };
    const bound = await app.tasks.dispatchAgent(task.id, child.id, spawn({ type: "spawned", binding: childBinding }));
    assert.equal(allocations.length, 2); assert.notEqual(allocations[0], allocations[1]);
    const agent = bound.agents[0]; assert.ok(agent?.worker.state === "bound");
    assert.equal(agent.worker.allocation_id, allocations[1]); assert.deepEqual(agent.worker.binding, childBinding);
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

for (const outcome of ["failed", "thrown"] as const) {
  test(`a ${outcome} root or child create still leaves its allocation uncertain`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-task-")); const app = await open(directory);
    try {
      const fail = async (): Promise<HostResult> => {
        if (outcome === "thrown") throw new Error("Lost reply");
        return { type: "failed", message: "The owning node disconnected or its reply was lost" };
      };
      const root = await app.tasks.create({ title: "Root", outcome: "Keep root uncertainty" });
      const created = app.tasks.dispatch(root.id, host, fail);
      if (outcome === "thrown") await assert.rejects(created, /could not be confirmed/); else await created;
      assert.equal((await app.tasks.get(root.id)).worker.state, "uncertain");
      const parent = await app.tasks.create({ title: "Parent", outcome: "Keep child uncertainty", model: fixtureModel });
      await app.tasks.dispatch(parent.id, { ...host, name: "separate-host" }, async () => ({ type: "spawned", binding }));
      const child = await app.tasks.createAgent(parent.id, { id: "review", title: "Review", outcome: "Review the change", input: "Inspect.", inputId: "review-input" });
      await app.tasks.dispatchAgent(parent.id, child.id, fail);
      assert.equal((await app.tasks.get(parent.id)).agents[0]?.worker.state, "uncertain");
    } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
  });
}

test("exact allocation revocation preserves pending work and rejects stale worker admission after reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-recovery-")); let app = await open(directory);
  try {
    const source = { provider: "mail", account: "fixture", thread_id: "thread-one" };
    const task = await app.tasks.create({ title: "Recover startup", outcome: "Finish the retained assignment", model: fixtureModel, sources: [source] });
    await app.tasks.enqueue(task.id, "Keep this input exactly once.", "original-input");
    await assert.rejects(app.tasks.dispatch(task.id, host, async () => { throw new Error("Lost startup reply"); }), /could not be confirmed/);
    const uncertain = await app.tasks.get(task.id); if (uncertain.worker.state !== "uncertain") throw new Error("Expected uncertainty");
    await assert.rejects(app.tasks.revokeAllocation(task.id, "different-allocation"), /exact unresolved allocation/);
    await app.tasks.revokeAllocation(task.id, uncertain.worker.allocation_id);
    await app.session.close(BACKGROUND_CONTEXT); app = await open(directory);
    const retained = await app.tasks.get(task.id);
    assert.deepEqual(retained.worker, { state: "unassigned" }); assert.equal(retained.conversation_id, task.conversation_id);
    assert.deepEqual(retained.pending, uncertain.pending); assert.deepEqual(retained.model, fixtureModel); assert.deepEqual(retained.sources, [source]);
    await assert.rejects(app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: uncertain.worker.allocation_id,
      binding, instructions: "", cwd: host.cwd, model: fixtureModel }, () => { throw new Error("A stale worker must never attach"); }), /binding is not confirmed/);
    assert.equal(app.faux.state.callCount, 0); assert.deepEqual((await app.tasks.get(task.id)).pending, uncertain.pending);
    await assert.rejects(app.tasks.revokeAllocation(task.id, uncertain.worker.allocation_id), /exact unresolved allocation/);
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

for (const transition of ["spawn", "spawn-error"]) {
  test(`a late ${transition} result cannot resurrect a revoked allocation or overwrite its replacement`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-recovery-")); const app = await open(directory);
    let release: () => void = () => {};
    try {
      const task = await app.tasks.create({ title: "Fence startup", outcome: "Keep exactly one admitted worker", model: fixtureModel });
      await app.tasks.enqueue(task.id, "Keep the same original input.");
      let entered: () => void = () => {};
      const started = new Promise<void>((resolve) => { entered = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const original = app.tasks.dispatch(task.id, host, async () => {
        entered(); await gate;
        if (transition.endsWith("error")) throw new Error("Late transport failure");
        return { type: "spawned", binding };
      });
      void original.catch(() => {}); await started;
      const allocating = await app.tasks.get(task.id); if (allocating.worker.state !== "allocating") throw new Error("Expected allocation");
      await app.tasks.revokeAllocation(task.id, allocating.worker.allocation_id);
      await assert.rejects(app.tasks.dispatch(task.id, host, async () => { throw new Error("No duplicate create"); }), /earlier claim cannot be revoked/);
      release(); await assert.rejects(original, /late creation result was ignored/);
      const current = await app.tasks.get(task.id);
      assert.equal(current.worker.state, "unassigned"); assert.equal(current.pending.length, 1);
      await assert.rejects(app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: allocating.worker.allocation_id,
        binding, instructions: "", cwd: host.cwd, model: fixtureModel }, () => { throw new Error("No old attachment"); }), /binding is not confirmed/);
      assert.equal(app.faux.state.callCount, 0);
    } finally { release(); await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
  });
}

test("revoking a child allocation fences late terminal creation without changing its parent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-recovery-")); const app = await open(directory);
  let release: () => void = () => {};
  try {
    const task = await app.tasks.create({ title: "Parent", outcome: "Finish after review", model: fixtureModel });
    await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    const child = await app.tasks.createAgent(task.id, { id: "review", title: "Review", outcome: "Review the change", input: "Inspect the evidence.", inputId: "review-input" });
    let entered: () => void = () => {};
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = app.tasks.dispatchAgent(task.id, child.id, async () => { entered(); await gate; return { type: "spawned", binding }; });
    void original.catch(() => {}); await started;
    const allocated = (await app.tasks.get(task.id)).agents[0]; assert.ok(allocated);
    if (allocated.worker.state !== "allocating") throw new Error("Expected child allocation");
    await app.tasks.revokeAllocation(task.id, allocated.worker.allocation_id, child.id);
    const replacement = await app.tasks.dispatchAgent(task.id, child.id, async () => ({ type: "spawned",
      binding: { ...binding, block_id: "block:88888888-8888-4888-8888-888888888888" } }));
    release(); await assert.rejects(original, /late creation result was ignored/);
    const current = await app.tasks.get(task.id);
    assert.deepEqual(current.worker, replacement.worker); assert.deepEqual(current.agents[0]?.worker, replacement.agents[0]?.worker);
    assert.deepEqual(current.agents[0]?.pending, child.pending); assert.deepEqual(current.agents[0]?.model, fixtureModel);
  } finally { release(); await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("recovering a finished agent whose terminal creation reply was lost lets its task resolve and fences that terminal", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-recovery-")); const app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Parent", outcome: "Finish after review", model: fixtureModel });
    const parent = await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    const child = await app.tasks.createAgent(task.id, { id: "review", title: "Review", outcome: "Review the change", input: "Inspect the evidence.", inputId: "review-input" });
    app.tasks.useActorExecution({ available: () => true,
      extensions: (agentId) => [app.tools.host, agentId === undefined ? app.tools.worker : app.tools.agent],
      call: async (command) => command.type === "resume_worker" ? { type: "written" } : { type: "failed", message: "The fixture received an unsupported host command" },
      bind: (conversation) => app.executions.bind(conversation.id.toString(), { cwd: host.cwd, hosts: [host],
        call: async () => { throw new Error("No host effects expected"); } }) });
    const settled = (agentId?: string) => until(async () => (await app.tasks.ensureActor({ task_id: task.id, ...(agentId === undefined ? {} : { agent_id: agentId }) })).state === "no_work",
      "The coordinator actor must finish its admitted work");
    const resolve = fauxAssistantMessage(fauxToolCall("record_task", { summary: "Merged after review",
      state: { state: "resolved", evidence: "The review passed and the change merged" } }), { stopReason: "toolUse" });
    app.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("report_result", { summary: "Review passed" }), { stopReason: "toolUse" }), fauxAssistantMessage("Review complete."),
      resolve, fauxAssistantMessage("The reviewer's terminal is still unconfirmed."),
    ]);
    await app.tasks.dispatchAgent(task.id, child.id, async () => { throw new Error("Lost terminal creation reply"); });
    await settled(child.id); await settled();
    const stuck = await app.tasks.get(task.id); const finished = stuck.agents[0];
    assert.equal(app.faux.state.callCount, 4);
    assert.ok(finished?.worker.state === "uncertain"); assert.equal(finished.worker.session_id, binding.session_id);
    assert.equal(finished.state.state, "done"); assert.deepEqual(finished.pending, []);
    assert.equal(stuck.state.state, "open", "An unconfirmed agent terminal still blocks resolution");
    await app.tasks.revokeAllocation(task.id, finished.worker.allocation_id, child.id);
    const recovered = await app.tasks.get(task.id);
    assert.deepEqual(recovered.agents[0]?.worker, { state: "unassigned" }); assert.equal(recovered.agents[0]?.state.state, "done");
    assert.equal(recovered.agents[0]?.summary, "Review passed");
    assert.deepEqual(recovered.worker, parent.worker, "The task keeps the session its agent's terminal was created in");
    await assert.rejects(app.tasks.run({ type: "run_task", task_id: task.id, agent_id: child.id, allocation_id: finished.worker.allocation_id,
      binding: { ...binding, block_id: "block:88888888-8888-4888-8888-888888888888" }, instructions: "", cwd: host.cwd, model: fixtureModel },
    () => { throw new Error("A terminal of the revoked allocation must never attach"); }, [],
    async () => ({ type: "worker_presence", presence: { state: "present", running: true } })), /binding is not confirmed/);
    app.faux.setResponses([resolve, fauxAssistantMessage("Resolved after recovery.")]);
    await app.tasks.enqueue(task.id, "The reviewer's terminal allocation was recovered.", "after-recovery");
    await settled();
    assert.deepEqual((await app.tasks.get(task.id)).state, { state: "resolved", evidence: "The review passed and the change merged" });
  } finally { await app.tasks.detachActors(); await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("revoking an unfinished agent's uncertain terminal creation opens one replacement terminal in its task's session", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-recovery-")); const app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Parent", outcome: "Finish after review", model: fixtureModel });
    const parent = await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    const child = await app.tasks.createAgent(task.id, { id: "review", title: "Review", outcome: "Review the change", input: "Inspect the evidence.", inputId: "review-input" });
    await app.tasks.dispatchAgent(task.id, child.id, async () => { throw new Error("Lost terminal creation reply"); });
    const uncertain = (await app.tasks.get(task.id)).agents[0]; assert.ok(uncertain?.worker.state === "uncertain");
    await assert.rejects(app.tasks.dispatchAgent(task.id, child.id, async () => { throw new Error("No duplicate terminal"); }), /needs reconciliation/);
    await app.tasks.revokeAllocation(task.id, uncertain.worker.allocation_id, child.id);
    const replacement = { ...binding, block_id: "block:88888888-8888-4888-8888-888888888888" };
    const sessions: string[] = [];
    const current = await app.tasks.dispatchAgent(task.id, child.id, async (command) => {
      if (command.type !== "spawn_subagent") throw new Error("Expected one agent terminal creation");
      sessions.push(command.parent.session_id); return { type: "spawned", binding: replacement };
    });
    assert.deepEqual(sessions, [binding.session_id]);
    const agent = current.agents[0]; assert.ok(agent?.worker.state === "bound");
    assert.deepEqual(agent.worker.binding, replacement); assert.notEqual(agent.worker.allocation_id, uncertain.worker.allocation_id);
    assert.deepEqual(agent.pending, child.pending); assert.deepEqual(current.worker, parent.worker);
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("allocation recovery rejects an attached run before changing its worker or input", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-recovery-")); const app = await open(directory);
  let release: () => void = () => {}; let running: Promise<unknown> | undefined;
  try {
    const task = await app.tasks.create({ title: "Running task", outcome: "Finish the attached turn", model: fixtureModel });
    const saved = await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    if (saved.worker.state !== "bound") throw new Error("Expected worker");
    await app.tasks.enqueue(task.id, "Finish the active assignment.");
    let attached: () => void = () => {};
    const started = new Promise<void>((resolve) => { attached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    app.faux.setResponses([fauxAssistantMessage("The attached assignment completed.")]);
    running = app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: saved.worker.allocation_id,
      binding, instructions: "", cwd: host.cwd, model: fixtureModel }, () => () => {}, [], undefined,
      async () => { attached(); await gate; });
    await started;
    await assert.rejects(app.tasks.revokeAllocation(task.id, saved.worker.allocation_id), /attached worker must finish/);
    assert.deepEqual((await app.tasks.get(task.id)).worker, saved.worker); assert.equal((await app.tasks.get(task.id)).pending.length, 1);
    release(); await running;
  } finally { release(); await running; await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("resuming a task keeps its session and conversation while replacing an exited worker binding", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-")); const app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Continue inspection", outcome: "Finish source inspection" });
    await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    await app.tasks.enqueue(task.id, "Continue the same inspection.");
    const replacement = { ...binding, block_id: "block:55555555-5555-4555-8555-555555555555" };
    const resumed = await app.tasks.dispatch(task.id, host, async (command) => {
      assert.equal(command.type, "resume_worker");
      assert.equal((await app.tasks.get(task.id)).worker.state, "resuming");
      return { type: "spawned", binding: replacement };
    });
    assert.equal(resumed.conversation_id, task.conversation_id);
    assert.equal(resumed.worker.state, "bound");
    if (resumed.worker.state !== "bound") throw new Error("Missing resumed binding");
    assert.equal(resumed.worker.binding.session_id, binding.session_id);
    app.faux.setResponses([fauxAssistantMessage("Continued the existing inspection.")]);
    await assert.rejects(app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: resumed.worker.allocation_id,
      binding, instructions: "", model: fixtureModel, cwd: host.cwd }, () => () => {}), /binding is not confirmed/);
    assert.equal(app.faux.state.callCount, 0);
    assert.match((await app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: resumed.worker.allocation_id,
      binding: replacement, instructions: "", model: fixtureModel, cwd: host.cwd }, () => () => {})).text, /Continued/);
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("an unconfirmed terminal startup keeps its session binding and queued correction through reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-")); let app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Unsubscribe mailing lists", outcome: "Finish the existing unsubscribe work" });
    const saved = await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    await app.tasks.enqueue(task.id, "Continue the same work.", "one-correction");
    const pending = await app.tasks.dispatch(task.id, host, async (command) => {
      assert.equal(command.type, "resume_worker", "Startup must not allocate another session");
      return { type: "worker_presence", presence: { state: "pending" } };
    });
    assert.deepEqual(pending.worker, saved.worker);
    assert.equal(pending.conversation_id, task.conversation_id);
    await app.session.close(BACKGROUND_CONTEXT); app = await open(directory);
    const retained = await app.tasks.get(task.id);
    assert.deepEqual(retained.worker, saved.worker);
    assert.equal(retained.pending.length, 1);
    assert.equal(retained.pending[0]?.id, "one-correction");
    const resumed = await app.tasks.dispatch(task.id, host, async (command) => {
      assert.equal(command.type, "resume_worker"); return { type: "written" };
    });
    assert.deepEqual(resumed.worker, saved.worker);
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("a restarted worker confirms its replacement after the resume reply was lost", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-resume-confirmation-")); let app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Retained scheduled work", outcome: "Finish the original run", model: fixtureModel });
    const allocated = await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    assert.ok(allocated.worker.state === "bound");
    const allocationId = allocated.worker.allocation_id;
    await app.tasks.enqueue(task.id, "Run the retained check", "original-run");
    await assert.rejects(app.tasks.dispatch(task.id, host, async () => ({ type: "creation_uncertain", session_id: binding.session_id })), /resume needs reconciliation/);
    await app.session.close(BACKGROUND_CONTEXT); app = await open(directory);
    const replacement = { ...binding, window_id: "window:55555555-5555-4555-8555-555555555555", block_id: "block:66666666-6666-4666-8666-666666666666" };
    const inspections: WorkerRef[] = [];
    app.faux.setResponses([fauxAssistantMessage("The retained check completed")]);
    const result = await app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: allocationId,
      binding: replacement, instructions: "", cwd: host.cwd, model: fixtureModel }, () => () => {}, [], async (command) => {
      assert.equal(command.type, "on_node");
      if (command.type !== "on_node" || command.command.type !== "inspect_worker") throw new Error("Only native worker inspection is expected");
      inspections.push(command.command.binding);
      return { type: "worker_presence", presence: command.command.binding.block_id === binding.block_id
        ? { state: "missing_terminal" } : { state: "present", running: true } };
    });
    assert.equal(result.text, "The retained check completed");
    assert.deepEqual(inspections, [binding, replacement]);
    const completed = await app.tasks.get(task.id);
    assert.equal(completed.conversation_id, task.conversation_id);
    assert.ok(completed.worker.state === "bound");
    assert.equal(completed.worker.allocation_id, allocationId);
    assert.deepEqual(completed.worker.binding, replacement);
    assert.deepEqual(completed.pending, []);
    await assert.rejects(app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: allocationId,
      binding, instructions: "", cwd: host.cwd, model: fixtureModel }, () => () => {}), /binding is not confirmed/);
    assert.equal(app.faux.state.callCount, 1);
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("replacement confirmation preserves queued work when ownership or native presence is unproven", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-resume-unproven-")); const app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Keep uncertain work", outcome: "Retain the original check" });
    const allocated = await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    assert.ok(allocated.worker.state === "bound");
    const allocationId = allocated.worker.allocation_id;
    await app.tasks.enqueue(task.id, "Keep this check", "retained-input");
    await assert.rejects(app.tasks.dispatch(task.id, host, async () => ({ type: "creation_uncertain", session_id: binding.session_id })), /resume needs reconciliation/);
    const before = await app.tasks.get(task.id);
    const replacement = { ...binding, block_id: "block:55555555-5555-4555-8555-555555555555" };
    async function reject(candidate: WorkerRef, allocation: string, originalRunning: boolean, replacementKnown: boolean) {
      let inspected = 0;
      await assert.rejects(app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: allocation,
        binding: candidate, instructions: "", cwd: host.cwd, model: fixtureModel }, () => { throw new Error("Unproven worker must not attach"); }, [], async (command) => {
        if (command.type !== "on_node" || command.command.type !== "inspect_worker") throw new Error("Only inspection is expected");
        inspected += 1;
        if (command.command.binding.block_id === binding.block_id) return { type: "worker_presence", presence: originalRunning ? { state: "present", running: true } : { state: "missing_terminal" } };
        return replacementKnown ? { type: "worker_presence", presence: { state: "present", running: true } } : { type: "failed", message: "Native inspection unavailable" };
      }), /binding is not confirmed/);
      const retained = await app.tasks.get(task.id);
      assert.deepEqual(retained.worker, before.worker);
      assert.deepEqual(retained.pending, before.pending);
      assert.equal(app.faux.state.callCount, 0);
      return inspected;
    }
    assert.equal(await reject(replacement, allocationId, true, true), 1);
    assert.equal(await reject(replacement, allocationId, false, false), 2);
    assert.equal(await reject({ ...replacement, session_id: "session:77777777-7777-4777-8777-777777777777" }, allocationId, false, true), 0);
    assert.equal(await reject(replacement, "another-allocation", false, true), 0);
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

const ownedHost: WorkerHost = { ...host, host_id: binding.host_id };

for (const child of [false, true]) for (const lost of ["creation_uncertain", "thrown"] as const) {
  test(`a started ${child ? "child" : "task"} terminal is adopted from its claim after its ${lost} create reply`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-create-claim-")); let app = await open(directory);
    try {
      const task = await app.tasks.create({ title: "Adopt the started worker", outcome: "Run the queued input once", model: fixtureModel });
      const lose = async (): Promise<HostResult> => {
        if (lost === "thrown") throw new Error("Lost create reply");
        return { type: "creation_uncertain", session_id: null };
      };
      if (child) {
        await app.tasks.dispatch(task.id, ownedHost, async () => ({ type: "spawned", binding }));
        await app.tasks.createAgent(task.id, { id: "review", title: "Review", outcome: "Review the change", input: "Inspect the evidence.", inputId: "queued-input" });
        await app.tasks.dispatchAgent(task.id, "review", lose);
      } else {
        await app.tasks.enqueue(task.id, "Run the queued check", "queued-input");
        await app.tasks.dispatch(task.id, ownedHost, lose).catch(() => {});
      }
      const actorOf = async () => { const saved = await app.tasks.get(task.id); return child ? saved.agents[0] : saved; };
      const uncertain = (await actorOf())?.worker; assert.ok(uncertain?.state === "uncertain");
      await app.session.close(BACKGROUND_CONTEXT); app = await open(directory);
      const claimed = { ...binding, ...(child ? { window_id: "window:55555555-5555-4555-8555-555555555555", block_id: "block:66666666-6666-4666-8666-666666666666" } : {}),
        rex_instance_id: "instance:99999999-9999-4999-8999-999999999999" };
      const inspections: WorkerRef[] = [];
      app.faux.setResponses([fauxAssistantMessage("The queued input ran")]);
      const result = await app.tasks.run({ type: "run_task", task_id: task.id, ...(child ? { agent_id: "review" } : {}), allocation_id: uncertain.allocation_id,
        binding: claimed, instructions: "", cwd: host.cwd, model: fixtureModel }, () => () => {}, [], async (command) => {
        if (command.type === "resume_worker") return { type: "written" };
        if (command.type !== "on_node" || command.command.type !== "inspect_worker") throw new Error(`Unexpected ${command.type}`);
        inspections.push(command.command.binding);
        return { type: "worker_presence", presence: { state: "present", running: true } };
      });
      assert.equal(result.text, "The queued input ran"); assert.equal(app.faux.state.callCount, 1);
      assert.deepEqual(inspections, [claimed]);
      const adopted = await actorOf();
      assert.deepEqual(adopted?.worker, { state: "bound", allocation_id: uncertain.allocation_id, host: uncertain.host, binding: claimed });
      assert.deepEqual(adopted?.pending, []);
      const sent: string[] = [];
      const next = async (command: HostCommand): Promise<HostResult> => {
        sent.push(command.type);
        return command.type === "on_node" ? { type: "worker_presence", presence: { state: "present", running: false } } : { type: "written" };
      };
      if (child) await app.tasks.dispatchAgent(task.id, "review", next); else await app.tasks.dispatch(task.id, ownedHost, next);
      assert.deepEqual(sent, child ? ["on_node", "resume_agent_worker"] : ["resume_worker"]);
    } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
  });
}

test("a lost create's claim is refused unless its allocation, host, session and running pane all match", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-create-claim-refused-")); const app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Keep an unresolved create", outcome: "Run only under its exact allocation", model: fixtureModel });
    await app.tasks.enqueue(task.id, "Keep this check", "retained-input");
    await app.tasks.dispatch(task.id, ownedHost, async () => ({ type: "creation_uncertain", session_id: binding.session_id }));
    const before = await app.tasks.get(task.id); assert.ok(before.worker.state === "uncertain");
    const allocationId = before.worker.allocation_id;
    const claim = (allocation: string, candidate: WorkerRef, presence: HostResult | undefined) => app.tasks.run({ type: "run_task", task_id: task.id,
      allocation_id: allocation, binding: candidate, instructions: "", cwd: host.cwd, model: fixtureModel }, () => () => {}, [],
      presence === undefined ? undefined : async () => presence);
    const running: HostResult = { type: "worker_presence", presence: { state: "present", running: true } };
    for (const [allocation, candidate, presence] of [
      ["another-allocation", binding, running],
      [allocationId, { ...binding, host_id: "99999999-9999-4999-8999-999999999999" }, running],
      [allocationId, { ...binding, session_id: "session:77777777-7777-4777-8777-777777777777" }, running],
      [allocationId, binding, { type: "worker_presence", presence: { state: "present", running: false } }],
      [allocationId, binding, { type: "failed", message: "Native inspection unavailable" }],
      [allocationId, binding, undefined],
    ] satisfies [string, WorkerRef, HostResult | undefined][]) {
      await assert.rejects(claim(allocation, candidate, presence), /binding is not confirmed/);
      const retained = await app.tasks.get(task.id);
      assert.deepEqual(retained.worker, before.worker); assert.deepEqual(retained.pending, before.pending);
      assert.equal(app.faux.state.callCount, 0);
    }
    const sibling = await app.tasks.create({ title: "Fenced sibling", outcome: "Do not adopt unproven ownership" });
    let siblingCalls = 0;
    await assert.rejects(app.tasks.dispatch(sibling.id, ownedHost, async () => { siblingCalls++; return { type: "spawned", binding }; }), /durable claim/);
    assert.equal(siblingCalls, 0, "Wrong allocation/host/session or non-running/unknown presence cannot repair workspace ownership");
    app.faux.setResponses([fauxAssistantMessage("The exact claim ran")]);
    assert.equal((await claim(allocationId, binding, running)).text, "The exact claim ran");
    assert.deepEqual((await app.tasks.get(task.id)).worker, { state: "bound", allocation_id: allocationId, host: before.worker.host, binding });
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

const RECEIPT_ORDERS = ["before the claim", "during the claim's inspection", "during a slow inspection that finds no running worker",
  "right before the claim's last decision"] as const;
type ReceiptOrder = typeof RECEIPT_ORDERS[number];
const CLAIM_RECEIPT_WAIT_MS = 50;
async function raceCreateReceipt(child: boolean, order: ReceiptOrder, claimOf: (receipt: WorkerRef, allocation: string) => { binding: WorkerRef; allocation: string },
  landing: (receipt: WorkerRef) => HostResult = receipt => ({ type: "spawned", binding: receipt })) {
  const directory = await mkdtemp(join(tmpdir(), "agent-create-receipt-race-")); const app = await open(directory);
  app.tasks.useClaimReceiptWait(CLAIM_RECEIPT_WAIT_MS);
  let releaseCreate = () => {}; let dispatch: Promise<unknown> | undefined;
  try {
    const task = await app.tasks.create({ title: "Race the create receipt", outcome: "Admit the worker Rex started", model: fixtureModel });
    const receipt = { ...binding, rex_instance_id: "66666666-6666-4666-8666-666666666666",
      ...(child ? { window_id: "window:55555555-5555-4555-8555-555555555555", block_id: "block:66666666-6666-4666-8666-666666666666" } : {}) };
    let entered = () => {}; const creating = new Promise<void>(resolve => { entered = resolve; });
    const createGate = new Promise<void>(resolve => { releaseCreate = resolve; });
    const create = async (): Promise<HostResult> => { entered(); await createGate; return landing(receipt); };
    if (child) {
      await app.tasks.dispatch(task.id, ownedHost, async () => ({ type: "spawned", binding }));
      await app.tasks.createAgent(task.id, { id: "review", title: "Review", outcome: "Review the change", input: "Inspect the evidence.", inputId: "queued-input" });
      dispatch = app.tasks.dispatchAgent(task.id, "review", create);
    } else {
      await app.tasks.enqueue(task.id, "Run the queued check", "queued-input");
      dispatch = app.tasks.dispatch(task.id, ownedHost, create);
    }
    void dispatch.catch(() => {}); await creating;
    const actorOf = async () => { const saved = await app.tasks.get(task.id); return child ? saved.agents[0] : saved; };
    const allocating = (await actorOf())?.worker; assert.ok(allocating?.state === "allocating");
    if (order === "before the claim") { releaseCreate(); await dispatch; }
    const claim = claimOf(receipt, allocating.allocation_id);
    const commit = app.session.commit.bind(app.session), receiptLands = dispatch;
    let landBeforeNextCommit = false;
    app.session.commit = ((...args: Parameters<typeof commit>) => {
      if (!landBeforeNextCommit) return commit(...args);
      landBeforeNextCommit = false; releaseCreate();
      return receiptLands.then(() => commit(...args));
    }) as typeof commit;
    app.faux.setResponses([fauxAssistantMessage("The queued input ran")]);
    const outcome = await app.tasks.run({ type: "run_task", task_id: task.id, ...(child ? { agent_id: "review" } : {}), allocation_id: claim.allocation,
      binding: claim.binding, instructions: "", cwd: host.cwd, model: fixtureModel }, () => () => {}, [], async (command) => {
      if (command.type === "resume_worker") return { type: "written" };
      if (command.type !== "on_node" || command.command.type !== "inspect_worker") throw new Error(`Unexpected ${command.type}`);
      if (order === "before the claim") return { type: "worker_presence", presence: { state: "present", running: true } };
      if (order !== "right before the claim's last decision") { releaseCreate(); await dispatch; }
      if (order === "during the claim's inspection") return { type: "worker_presence", presence: { state: "present", running: true } };
      await sleep(CLAIM_RECEIPT_WAIT_MS * 4);
      landBeforeNextCommit = order === "right before the claim's last decision";
      return { type: "worker_presence", presence: { state: "present", running: false } };
    }).then(answer => answer.text, (error: Error) => error);
    return { outcome, receipt, allocation: allocating.allocation_id, worker: (await actorOf())?.worker, modelCalls: app.faux.state.callCount };
  } finally { releaseCreate(); await dispatch?.catch(() => {}); await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
}

for (const child of [false, true]) for (const order of RECEIPT_ORDERS) {
  test(`a ${child ? "child" : "task"} worker is admitted when its own create receipt lands ${order}`, async () => {
    const race = await raceCreateReceipt(child, order, (receipt, allocation) => ({ binding: receipt, allocation }));
    assert.equal(race.outcome, "The queued input ran"); assert.equal(race.modelCalls, 1);
    assert.deepEqual(race.worker, { state: "bound", allocation_id: race.allocation, host: ownedHost, binding: race.receipt });
  });
  test(`a ${child ? "child" : "task"} claim that differs from the create receipt landing ${order} is refused`, async () => {
    for (const differ of [
      (receipt: WorkerRef, allocation: string) => ({ binding: receipt, allocation: allocation + "-other" }),
      (receipt: WorkerRef, allocation: string) => ({ binding: { ...receipt, host_id: "99999999-9999-4999-8999-999999999999" }, allocation }),
      (receipt: WorkerRef, allocation: string) => ({ binding: { ...receipt, block_id: "block:77777777-7777-4777-8777-777777777777" }, allocation }),
      (receipt: WorkerRef, allocation: string) => ({ binding: { ...receipt, rex_instance_id: "77777777-7777-4777-8777-777777777777" }, allocation }),
    ]) {
      const race = await raceCreateReceipt(child, order, differ);
      assert.ok(race.outcome instanceof Error, `refused: ${String(race.outcome)}`); assert.equal(race.modelCalls, 0);
      assert.deepEqual(race.worker, { state: "bound", allocation_id: race.allocation, host: ownedHost, binding: race.receipt });
    }
  });
}

for (const child of [false, true]) {
  const kind = child ? "child" : "task", inspection = "during the claim's inspection";
  const uncertain = (receipt: WorkerRef): HostResult => ({ type: "creation_uncertain", session_id: receipt.session_id });
  test(`a ${kind} worker that saw no receipt is admitted when an uncertain receipt naming its session lands ${inspection}`, async () => {
    const race = await raceCreateReceipt(child, inspection, (receipt, allocation) => ({ binding: receipt, allocation }), uncertain);
    assert.equal(race.outcome, "The queued input ran"); assert.equal(race.modelCalls, 1);
    assert.deepEqual(race.worker, { state: "bound", allocation_id: race.allocation, host: ownedHost, binding: race.receipt });
  });
  test(`a ${kind} claim is refused when an uncertain receipt naming another session than its own lands ${inspection}`, async () => {
    const race = await raceCreateReceipt(child, inspection, (receipt, allocation) =>
      ({ binding: { ...receipt, session_id: "session:77777777-7777-4777-8777-777777777777" }, allocation }), uncertain);
    assert.ok(race.outcome instanceof Error, `refused: ${String(race.outcome)}`); assert.equal(race.modelCalls, 0);
    assert.deepEqual(race.worker, { state: "uncertain", allocation_id: race.allocation, host: ownedHost, session_id: race.receipt.session_id });
  });
}

for (const during of ["the task moved to another pane", "a resume of the same pane was in flight"] as const) {
  const moves = during === "the task moved to another pane";
  test(`a claim that waited for a closing actor is ${moves ? "refused" : "admitted"} when ${during} during the wait`, { timeout: 20_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-claim-after-close-")); const app = await open(directory);
    const gates: (() => void)[] = [];
    const gate = () => new Promise<void>(resolve => { gates.push(resolve); });
    let presented: Promise<unknown> | undefined;
    try {
      const task = await app.tasks.create({ title: "Move during the close", outcome: "Run only in the pane the task is bound to", model: fixtureModel });
      await app.tasks.enqueue(task.id, "Run the first check", "first-input");
      const bound = await app.tasks.dispatch(task.id, ownedHost, async () => ({ type: "spawned", binding }));
      assert.ok(bound.worker.state === "bound");
      const command: Extract<RuntimeCommand, { type: "run_task" }> = { type: "run_task", task_id: task.id, allocation_id: bound.worker.allocation_id,
        binding, instructions: "", cwd: host.cwd, model: fixtureModel };
      const claim = () => app.tasks.run(command, () => () => {}, []);
      let thinking = () => {}; const turnStarted = new Promise<void>(resolve => { thinking = resolve; });
      const firstTurn = gate();
      app.faux.setResponses([async () => { thinking(); await firstTurn; return fauxAssistantMessage("The first check ran"); },
        fauxAssistantMessage(moves ? "The second check ran in a pane the task had left" : "The second check ran")]);
      const first = claim();
      await turnStarted;

      const commit = app.session.commit.bind(app.session);
      let holdNext: Promise<void> | undefined, commits = 0;
      app.session.commit = ((...args: Parameters<typeof commit>) => {
        const held = holdNext; holdNext = undefined;
        return (held === undefined ? commit(...args) : held.then(() => commit(...args))).finally(() => { commits += 1; });
      }) as typeof commit;
      // An admission that has not committed holds the first actor in its close.
      const admission = gate(); holdNext = admission;
      const second = app.tasks.enqueue(task.id, "Run the second check", "second-input");
      await until(() => holdNext === undefined, "The second input must reach its commit");
      const moved = { ...binding, window_id: "window:55555555-5555-4555-8555-555555555555", block_id: "block:66666666-6666-4666-8666-666666666666" };
      const resume = gate(); holdNext = resume;
      const reply = moves ? Promise.resolve() : gate();
      presented = app.tasks.dispatch(task.id, ownedHost, async (hostCommand) => {
        assert.equal(hostCommand.type, "resume_worker"); await reply;
        return moves ? { type: "spawned", binding: moved } : { type: "written" };
      });
      await until(() => holdNext === undefined, "The resume must reach its first commit");
      gates[0]!();

      let waiting: ReturnType<typeof claim> | undefined, before = 0;
      await until(async () => {
        before = commits;
        const attempt = claim();
        const refused = await Promise.race([attempt.then(() => undefined, (error: Error) => error), sleep(20)]);
        if (refused === undefined) { waiting = attempt; return true; }
        assert.match(refused.message, /already has an attached worker/); return false;
      }, "The second claim must find the first actor closing");
      await until(() => commits > before, "The second claim must confirm its binding before it waits");
      assert.ok(waiting !== undefined);
      if (moves) {
        gates[2]!(); await presented;
        const rebound = await app.tasks.get(task.id);
        assert.ok(rebound.worker.state === "bound"); assert.deepEqual(rebound.worker.binding, moved);
        gates[1]!(); await second; await first;
        await assert.rejects(waiting, /Worker binding is not confirmed for this task/);
        assert.equal(app.faux.state.callCount, 1, "The pane the task left must not run its next input");
        assert.deepEqual((await app.tasks.get(task.id)).pending.map(input => input.id), ["second-input"]);
      } else {
        gates[2]!();
        await until(async () => (await app.tasks.get(task.id)).worker.state === "resuming", "The resume must be in flight");
        gates[1]!(); await second; await first;
        assert.equal((await waiting).text, "The second check ran");
        assert.equal((await app.tasks.get(task.id)).worker.state, "resuming", "The claim must not wait for the resume's receipt");
        gates[3]!(); await presented;
        const kept = await app.tasks.get(task.id);
        assert.deepEqual(kept.worker, { state: "bound", allocation_id: bound.worker.allocation_id, host: ownedHost, binding });
        assert.deepEqual(kept.pending, []); assert.equal(app.faux.state.callCount, 2);
      }
    } finally {
      for (const open of gates) open();
      await presented?.catch(() => {}); await app.tasks.detachActors(); await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true });
    }
  });
}

test("a lost resume receipt is confirmed by its replacement while the old pane stays without its worker", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-resume-restored-")); const app = await open(directory);
  try {
    const task = await app.tasks.create({ title: "Retained restored work", outcome: "Finish the original run", model: fixtureModel });
    const allocated = await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    assert.ok(allocated.worker.state === "bound");
    const allocationId = allocated.worker.allocation_id;
    await app.tasks.enqueue(task.id, "Run the retained check", "original-run");
    await assert.rejects(app.tasks.dispatch(task.id, host, async () => ({ type: "creation_uncertain", session_id: binding.session_id })), /resume needs reconciliation/);
    const before = await app.tasks.get(task.id);
    const replacement = { ...binding, window_id: "window:55555555-5555-4555-8555-555555555555", block_id: "block:66666666-6666-4666-8666-666666666666" };
    const claim = (original: HostResult) => app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: allocationId,
      binding: replacement, instructions: "", cwd: host.cwd, model: fixtureModel }, () => () => {}, [], async (command) => {
      if (command.type !== "on_node" || command.command.type !== "inspect_worker") throw new Error("Only native worker inspection is expected");
      return command.command.binding.block_id === binding.block_id ? original : { type: "worker_presence", presence: { state: "present", running: true } };
    });
    for (const original of [
      { type: "worker_presence", presence: { state: "pending" } },
      { type: "worker_presence", presence: { state: "missing_session" } },
      { type: "failed", message: "Native inspection unavailable" },
    ] satisfies HostResult[]) {
      await assert.rejects(claim(original), /binding is not confirmed/);
      const retained = await app.tasks.get(task.id);
      assert.deepEqual(retained.worker, before.worker); assert.deepEqual(retained.pending, before.pending);
    }
    assert.equal(app.faux.state.callCount, 0);
    app.faux.setResponses([fauxAssistantMessage("The retained check completed")]);
    assert.equal((await claim({ type: "worker_presence", presence: { state: "present", running: false } })).text, "The retained check completed");
    const completed = await app.tasks.get(task.id);
    assert.deepEqual(completed.worker, { ...before.worker, state: "bound", binding: replacement });
    assert.deepEqual(completed.pending, []); assert.equal(app.faux.state.callCount, 1);
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

for (const child of [false, true]) for (const [label, recorded] of [["an idle", { state: "present", running: false }], ["a missing", { state: "missing_terminal" }]] as const) {
  test(`an unconfirmed ${child ? "child" : "task"} resume with ${label} recorded pane resumes once under a fresh allocation`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-resume-fenced-")); const app = await open(directory);
    try {
      const task = await app.tasks.create({ title: "Resume after restart", outcome: "Continue the retained work", model: fixtureModel });
      await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
      const childBinding = { ...binding, block_id: "block:55555555-5555-4555-8555-555555555555" };
      if (child) {
        await app.tasks.createAgent(task.id, { id: "review", title: "Review", outcome: "Review the change", input: "Inspect the evidence.", inputId: "retained-input" });
        await app.tasks.dispatchAgent(task.id, "review", async () => ({ type: "spawned", binding: childBinding }));
      } else await app.tasks.enqueue(task.id, "Continue the retained work", "retained-input");
      const dispatch = (call: (command: HostCommand) => Promise<HostResult>) => child ? app.tasks.dispatchAgent(task.id, "review", call) : app.tasks.dispatch(task.id, host, call);
      const actorOf = async () => { const saved = await app.tasks.get(task.id); return child ? saved.agents[0] : saved; };
      await assert.rejects(dispatch(async (command) => command.type === "on_node"
        ? { type: "worker_presence", presence: { state: "present", running: false } } : { type: "creation_uncertain", session_id: binding.session_id }));
      const before = await actorOf(); assert.ok(before?.worker.state === "resume_uncertain");
      const sent: HostCommand[] = [];
      await assert.rejects(dispatch(async (command) => { sent.push(command); return { type: "failed", message: "Native inspection unavailable" }; }),
        /needs reconciliation|still unconfirmed/);
      assert.deepEqual(sent.map((command) => command.type), ["on_node"]);
      assert.deepEqual((await actorOf())?.worker, before.worker);
      const replacement = { ...(child ? childBinding : binding), block_id: "block:66666666-6666-4666-8666-666666666666" };
      sent.length = 0;
      await dispatch(async (command) => {
        sent.push(command);
        return command.type === "on_node" ? { type: "worker_presence", presence: recorded } : { type: "spawned", binding: replacement };
      });
      assert.deepEqual(sent.map((command) => command.type), ["on_node", child ? "resume_agent_worker" : "resume_worker"]);
      const resume = sent[1]; assert.ok(resume?.type === "resume_worker" || resume?.type === "resume_agent_worker");
      assert.notEqual(resume.allocation_id, before.worker.allocation_id); assert.deepEqual(resume.binding, before.worker.binding);
      const resumed = await actorOf();
      assert.deepEqual(resumed?.worker, { state: "bound", allocation_id: resume.allocation_id, host: before.worker.host, binding: replacement });
      assert.deepEqual(resumed?.pending, before.pending);
      await assert.rejects(app.tasks.run({ type: "run_task", task_id: task.id, ...(child ? { agent_id: "review" } : {}), allocation_id: before.worker.allocation_id,
        binding: { ...replacement, block_id: "block:77777777-7777-4777-8777-777777777777" }, instructions: "", cwd: host.cwd, model: fixtureModel },
        () => () => {}, [], async () => ({ type: "worker_presence", presence: { state: "present", running: true } })), /binding is not confirmed/);
      assert.deepEqual((await actorOf())?.worker, resumed?.worker); assert.equal(app.faux.state.callCount, 0);
    } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
  });
}

test("a resume that Rex restarted around is uncertain for its session, and the replacement worker that claims under the newer instance is admitted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-resume-restart-")); const app = await open(directory);
  try {
    const recorded = { ...binding, rex_instance_id: "66666666-6666-4666-8666-666666666666" };
    const replacement = { ...binding, window_id: "window:55555555-5555-4555-8555-555555555555", block_id: "block:66666666-6666-4666-8666-666666666666",
      rex_instance_id: "88888888-8888-4888-8888-888888888888" };
    const task = await app.tasks.create({ title: "Resume around a Rex restart", outcome: "Run the queued input", model: fixtureModel });
    await app.tasks.enqueue(task.id, "Run the queued check", "queued-input");
    const bound = await app.tasks.dispatch(task.id, ownedHost, async () => ({ type: "spawned", binding: recorded }));
    assert.ok(bound.worker.state === "bound");
    const sent: string[] = [];
    await assert.rejects(app.tasks.dispatch(task.id, ownedHost, async (command) => {
      sent.push(command.type); return { type: "creation_uncertain", session_id: binding.session_id };
    }), /needs reconciliation/);
    assert.deepEqual(sent, ["resume_worker"]);
    assert.equal((await app.tasks.get(task.id)).worker.state, "resume_uncertain");
    app.faux.setResponses([fauxAssistantMessage("The queued input ran")]);
    const answer = await app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: bound.worker.allocation_id, binding: replacement,
      instructions: "", cwd: host.cwd, model: fixtureModel }, () => () => {}, [], async (command) => {
      if (command.type !== "on_node" || command.command.type !== "inspect_worker") throw new Error(`Unexpected ${command.type}`);
      // Rex restored a shell in the recorded pane. Only the replacement runs the worker.
      return { type: "worker_presence", presence: { state: "present", running: command.command.binding.block_id === replacement.block_id } };
    });
    assert.equal(answer.text, "The queued input ran");
    const saved = await app.tasks.get(task.id);
    assert.deepEqual(saved.worker, { ...bound.worker, binding: replacement });
    assert.equal(saved.pending.length, 0);
  } finally { await app.tasks.detachActors(); await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("host replies are correlated to their request and release resources when a request ends", async () => {
  const emitted: { request: number; call: string; command: HostCommand }[] = [];
  const requests = new HostRequests((request, call, command) => emitted.push({ request, call, command }));
  const pending = requests.call(7, { type: "read_file", path: "example", offset: 0, limit: 10 });
  const call = emitted[0]; assert.ok(call);
  assert.equal(requests.reply(8, call.call, { type: "file", content: "wrong", truncated: false }), false);
  assert.equal(requests.reply(7, call.call, { type: "file", content: "right", truncated: false }), true);
  assert.deepEqual(await pending, { type: "file", content: "right", truncated: false });
  assert.equal(requests.reply(7, call.call, { type: "written" }), false);
  const abandoned = requests.call(9, { type: "read_file", path: "example", offset: 0, limit: 10 });
  const rejected = assert.rejects(abandoned, /ended before/); requests.finish(9); await rejected;
});

test("an actor stop cancels only its calls and retains an external write until its actual receipt", async () => {
  const emitted: { request: number; call: string }[] = [], cancelled: string[] = [];
  const requests = new HostRequests((request, call) => emitted.push({ request, call }), (_request, call) => cancelled.push(call));
  const controller = new AbortController(); let settled = false;
  const write = requests.call(7, { type: "write_file", path: "/example/owned-write", content: "Verified content" }, controller.signal)
    .finally(() => { settled = true; });
  const other = requests.call(7, { type: "read_file", path: "/example/other-actor", offset: 0, limit: 10 });
  const first = emitted[0], second = emitted[1]; assert.ok(first && second);
  controller.abort(); await Promise.resolve();
  assert.deepEqual(cancelled, [first.call]); assert.equal(settled, false);
  assert.equal(requests.reply(7, second.call, { type: "file", content: "Unaffected", truncated: false }), true);
  assert.deepEqual(await other, { type: "file", content: "Unaffected", truncated: false });
  assert.equal(settled, false, "Cancellation cannot infer whether an external write committed");
  assert.equal(requests.reply(7, first.call, { type: "written" }), true); assert.deepEqual(await write, { type: "written" });
  await assert.rejects(requests.call(7, { type: "write_file", path: "/example/late-write", content: "Must not run" }, controller.signal), /actor stopped/);
  assert.equal(emitted.length, 2);
});

test("worker host tools execute through the actor's bound adapter while the main conversation stays available", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-")); const app = await open(directory);
  let releaseHost: (result: HostResult) => void = () => {};
  try {
    const task = await app.tasks.create({ title: "Inspect source", outcome: "Verify the example" });
    await app.tasks.enqueue(task.id, "Inspect the example source.");
    await app.tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
    const saved = await app.tasks.get(task.id); assert.equal(saved.worker.state, "bound");
    if (saved.worker.state !== "bound") throw new Error("Missing fixture binding");
    let started: () => void = () => {};
    const hostStarted = new Promise<void>((resolve) => { started = resolve; });
    const hostResult = new Promise<HostResult>((resolve) => { releaseHost = resolve; });
    app.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("exec", { program: "inspect", args: ["literal value"] }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Main stays available."), fauxAssistantMessage("Worker verified the source."),
      fauxAssistantMessage("The follow-up was verified too."),
    ]);
    const running = app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: saved.worker.allocation_id,
      binding, instructions: "Use verified source.", model: fixtureModel, cwd: host.cwd },
    (conversation) => app.executions.bind(conversation.id.toString(), { cwd: host.cwd, hosts: [], call: async (command) => {
      assert.deepEqual(command, { type: "exec", sender_conversation_id: conversation.id.toString(), program: "inspect", args: ["literal value"], cwd: host.cwd, timeout_seconds: 900 });
      started(); return hostResult;
    } }), [app.tools.host, app.tools.worker], undefined, undefined, { signal: new AbortController().signal, async ready() {}, answer() {}, idle() {} });
    await hostStarted;
    await app.tasks.enqueue(task.id, "Also inspect the follow-up.");
    await app.tasks.dispatch(task.id, host, async () => { throw new Error("An active worker must be reused"); });
    await assert.rejects(app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: saved.worker.allocation_id,
      binding, instructions: "", model: fixtureModel, cwd: host.cwd }, () => () => {}), /already has/);
    const root = await app.session.root(BACKGROUND_CONTEXT);
    await root.configure({ model: { provider: "openai", modelId: "fixture" } }, BACKGROUND_CONTEXT);
    const main = await root.submit({ type: "input", content: "Are you available?" }, BACKGROUND_CONTEXT);
    assert.equal((await main.wait(BACKGROUND_CONTEXT)).status, "done");
    releaseHost({ type: "process", exit_code: 0, stdout: "verified", stderr: "", truncated: false });
    assert.match((await running).text, /follow-up was verified/);
    const workerHistory = (await history(await app.tasks.conversation(task.conversation_id), null, new HistoryStore(app.session))).flatMap((frame) => frame.messages);
    assert.deepEqual(workerHistory.filter((message) => message.role === "final").map((message) => message.text),
      ["Worker verified the source.", "The follow-up was verified too."]);
    assert.equal((await app.tasks.get(task.id)).pending.length, 0);
    assert.equal((await app.tasks.get(task.id)).state.state, "open", "A worker answer alone does not resolve the user's outcome");
    const rootContext = await root.context(BACKGROUND_CONTEXT);
    assert.equal(rootContext.messages.some((message) => message.role === "assistant" &&
      message.content.some((part) => part.type === "text" && part.text.includes("follow-up was verified"))),
    false, "Worker finals stay in their own conversation until coordinator judgment");
  } finally {
    releaseHost({ type: "failed", message: "test cleanup" });
    await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true });
  }
});

test("a killed coordinator recovers an admitted Pi submission even after app pending was cleared", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-"));
  const id = randomUUID();
  const child = spawn(process.execPath, ["--no-warnings", fileURLToPath(new URL("./fixtures/task-admission-child.js", import.meta.url)), directory, id],
    { stdio: ["ignore", "pipe", "pipe"] });
  let app: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const lines = createInterface({ input: child.stdout });
    const first = await lines[Symbol.asyncIterator]().next();
    assert.equal(first.value, "ADMITTED");
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    lines.close();
    app = await open(directory);
    const task = await app.tasks.get(id);
    assert.equal(task.pending.length, 0); assert.equal(task.worker.state, "bound");
    if (task.worker.state !== "bound") throw new Error("Missing persisted binding");
    app.faux.setResponses([fauxAssistantMessage("Recovered the original requested work.")]);
    const recovered = await app.tasks.run({ type: "run_task", task_id: id, allocation_id: task.worker.allocation_id,
      binding: task.worker.binding, instructions: "Use verified source.", model: fixtureModel, cwd: host.cwd },
    () => () => {});
    assert.match(recovered.text, /Recovered the original/);
    const conversation = await app.tasks.conversation(task.conversation_id);
    const page = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
    assert.equal(page.items.filter((entry) => UserEntry.is(entry)).length, 1);
  } finally {
    child.kill("SIGKILL");
    if (app !== undefined) await app.session.close(BACKGROUND_CONTEXT);
    await rm(directory, { recursive: true, force: true });
  }
});

test("worker tools reject unrelated task writes and oversized reads while main may update another task", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-task-")); const app = await open(directory);
  let releaseMain: (() => void) | undefined;
  try {
    const own = await app.tasks.create({ title: "Own inspection", outcome: "Inspect the own source" });
    const other = await app.tasks.create({ title: "Other inspection", outcome: "Keep this task independent" });
    await app.tasks.enqueue(own.id, "Inspect your own source.");
    await app.tasks.dispatch(own.id, host, async () => ({ type: "spawned", binding }));
    const task = await app.tasks.get(own.id);
    if (task.worker.state !== "bound") throw new Error("Missing worker binding");
    app.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("record_task", { task_id: other.id, summary: "Wrong owner",
        state: { state: "resolved", evidence: "This worker cannot establish it" } }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("read_file", { path: "example", limit: 262_145 }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Both invalid tool calls were rejected."),
    ]);
    let calls = 0;
    await app.tasks.run({ type: "run_task", task_id: own.id, allocation_id: task.worker.allocation_id,
      binding, instructions: "Work on the own source.", model: fixtureModel, cwd: host.cwd },
    (conversation) => app.executions.bind(conversation.id.toString(), { cwd: host.cwd, hosts: [], call: async () => {
      calls += 1; return { type: "written" };
    } }), [app.tools.host, app.tools.worker]);
    assert.equal(calls, 0);
    assert.equal((await app.tasks.get(other.id)).state.state, "open");
    assert.equal((await app.tasks.get(other.id)).summary, "");
    const conversation = await app.tasks.conversation(own.conversation_id);
    const entries = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
    assert.equal(entries.items.filter((entry) => ToolResultEntry.is(entry))
      .flatMap((entry) => entry.model ?? []).filter((message) => message.role === "toolResult" && message.isError).length, 2);
    app.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("record_task", { task_id: other.id, summary: "Verified by main",
        state: { state: "resolved", evidence: "Synthetic readback confirms completion" } }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Recorded verified completion."),
    ]);
    const root = await app.session.root(BACKGROUND_CONTEXT);
    releaseMain = app.executions.bind(root.id.toString(), { model: fixtureModel, cwd: host.cwd, hosts: [], call: async () => ({ type: "written" }) });
    await root.configure({ model: { provider: "openai", modelId: "fixture" }, extensions: [app.tools.main] }, BACKGROUND_CONTEXT);
    const submission = await root.submit({ type: "input", content: "Record the verified completion." }, BACKGROUND_CONTEXT);
    assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
    assert.equal((await app.tasks.get(other.id)).state.state, "resolved");
    assert.equal((await app.tasks.get(other.id)).summary, "Verified by main");
  } finally {
    releaseMain?.(); await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true });
  }
});

test("workspace claims fence unrelated tasks after lost create and task revocation across reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-workspace-")); let app = await open(directory);
  try {
    const first = await app.tasks.create({ title: "First", outcome: "Retain ownership" });
    await assert.rejects(app.tasks.dispatch(first.id, host, async () => { throw new Error("Ambiguous create"); }));
    const saved = await app.tasks.get(first.id); assert.ok(saved.worker.state === "uncertain");
    await app.tasks.revokeAllocation(first.id, saved.worker.allocation_id);
    await app.session.close(BACKGROUND_CONTEXT); app = await open(directory);
    const second = await app.tasks.create({ title: "Second", outcome: "Do not duplicate" });
    let calls = 0;
    await assert.rejects(app.tasks.dispatch(second.id, host, async () => { calls++; return { type: "spawned", binding }; }), /durable claim/);
    assert.equal(calls, 0);
    assert.equal((await app.tasks.get(second.id)).worker.state, "unassigned");
  } finally { await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
});

test("workspace scope isolates hosts and coordinator databases, and ignores legacy sessions", async () => {
  const one = await mkdtemp(join(tmpdir(), "agent-workspace-one-")), two = await mkdtemp(join(tmpdir(), "agent-workspace-two-"));
  const a = await open(one), b = await open(two);
  try {
    const commands: HostCommand[] = [];
    const call = async (command: HostCommand): Promise<HostResult> => { commands.push(command); return { type: "spawned", binding }; };
    for (const [app, node] of [[a, host], [a, { ...host, name: "remote" }], [b, host]] as const) {
      const task = await app.tasks.create({ title: "Scoped", outcome: "Isolate" });
      await app.tasks.dispatch(task.id, node, call);
    }
    assert.equal(commands.length, 3);
    for (const command of commands) {
      assert.ok(command.type === "spawn_workspace_worker");
      assert.equal(command.workspace, null, "A different host/coordinator cannot adopt an existing binding");
    }
  } finally {
    await a.session.close(BACKGROUND_CONTEXT); await b.session.close(BACKGROUND_CONTEXT);
    await rm(one, { recursive: true, force: true }); await rm(two, { recursive: true, force: true });
  }
});

for (const completion of ["matching", "lost", "uncertain", "wrong-pane", "wrong-host", "wrong-instance", "different-allocation", "newer-binding", "retired", "revoked"] as const) {
  test(`native-proven early root adoption reconciles only its exact in-flight create: ${completion}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-early-adoption-")); const app = await open(directory);
    let release = () => {}; let dispatch: Promise<unknown> | undefined;
    try {
      const task = await app.tasks.create({ title: "In-flight ownership", outcome: "Keep the proven original", model: fixtureModel });
      let started = () => {}; const entered = new Promise<void>(resolve => { started = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      const stamped = { ...binding, rex_instance_id: "66666666-6666-4666-8666-666666666666" };
      dispatch = app.tasks.dispatch(task.id, ownedHost, async () => {
        started(); await gate;
        if (completion === "lost") throw new Error("Lost application receipt");
        if (completion === "uncertain") return { type: "creation_uncertain", session_id: stamped.session_id };
        return { type: "spawned", binding: { ...stamped,
          ...(completion === "wrong-pane" ? { block_id: "block:77777777-7777-4777-8777-777777777777" } : {}),
          ...(completion === "wrong-host" ? { host_id: "77777777-7777-4777-8777-777777777777" } : {}),
          ...(completion === "wrong-instance" ? { rex_instance_id: "77777777-7777-4777-8777-777777777777" } : {}) } };
      });
      void dispatch.catch(() => {}); await entered;
      const allocating = await app.tasks.get(task.id); assert.ok(allocating.worker.state === "allocating");
      if (completion === "revoked") await app.tasks.revokeAllocation(task.id, allocating.worker.allocation_id);
      else {
        await app.tasks.run({ type: "run_task", task_id: task.id, allocation_id: allocating.worker.allocation_id,
          binding: stamped, model: fixtureModel, instructions: "", cwd: host.cwd }, () => () => {}, [],
          async () => ({ type: "worker_presence", presence: { state: "present", running: true } }));
        if (completion === "different-allocation") await app.tasks.update(task.id, saved => {
          assert.ok(saved.worker.state === "bound"); saved.worker.allocation_id = "replacement-allocation";
        });
        if (completion === "newer-binding") await app.tasks.update(task.id, saved => {
          assert.ok(saved.worker.state === "bound"); saved.worker.binding = { ...stamped, block_id: "block:88888888-8888-4888-8888-888888888888" };
        });
        if (completion === "retired") {
          const otherStore = new TaskStore(app.session, new ConversationModels());
          const sibling = await otherStore.create({ title: "Replacement generation", outcome: "Retire absent original" });
          await otherStore.dispatch(sibling.id, ownedHost, async command => command.type === "on_node"
            ? { type: "worker_presence", presence: { state: "missing_session" } }
            : { type: "spawned", binding: { ...stamped, session_id: "session:88888888-8888-4888-8888-888888888888" } });
        }
      }
      const proven = await app.tasks.get(task.id);
      release();
      if (["matching", "lost", "uncertain"].includes(completion)) await dispatch;
      else await assert.rejects(dispatch, /disagrees|late creation result was ignored/);
      assert.deepEqual((await app.tasks.get(task.id)).worker, proven.worker, "Late settlement must not replace proven or revoked state");
      assert.equal(app.faux.state.callCount, 0);
    } finally { release(); await dispatch?.catch(() => {}); await app.session.close(BACKGROUND_CONTEXT); await rm(directory, { recursive: true, force: true }); }
  });
}
