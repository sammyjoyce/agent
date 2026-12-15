import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry } from "@earendil-works/pi-durable";
import { CodingError } from "../src/coding/records.js";
import { beginCodingDrain, completeCodingDrain, protectOutside } from "../src/coding/scopes.js";
import type { WorktreeAllocation } from "../src/generated/WorktreeAllocation.js";
import { ResourceStore, createResourceTools } from "../src/resources.js";
import { TaskError, type HostCall } from "../src/tasks.js";
import { Executions } from "../src/tools.js";
import { binding, host as fixtureHost } from "./delegation.js";
import { openCoding, request, spec } from "./fixtures/coding-runtime.js";
import { fixtureModel } from "./model.js";

const host = { ...fixtureHost, host_id: binding.host_id };
const grant = { principal: "fixture", provenance: "authorized-launch", scopes: spec("Repository-ID").scopes };
const alias = spec("repository-id").scopes;
const allocation = (task_id: string): WorktreeAllocation => ({ task_id, host_id: binding.host_id, allocation_id: randomUUID(),
  repository: "/fixture/local-alias", branch: "feature" });

async function fixture(t: TestContext, reopen?: string) {
  const directory = reopen ?? await mkdtemp(join(tmpdir(), "native-legacy-"));
  const registry = createRegistry();
  const app = await openCoding(directory, undefined, undefined, registry);
  const { tasks, session, authority } = app;
  const resources = new ResourceStore(session, tasks);
  tasks.guardResources(resources);
  const executions = new Executions();
  const { worker } = createResourceTools(resources, tasks, executions);
  registry.install(worker);
  let closed = false;
  const close = async () => { await app.close(); closed = true; };
  t.after(async () => {
    if (closed) return;
    try { await close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const commands: string[] = [];
  const call: HostCall = async command => {
    commands.push(command.type);
    if (command.type === "resource_allocate") {
      const { task_id, host_id, allocation_id: id, repository, branch } = command.request;
      return { type: "resource", report: { type: "observed", record: { id, task_id, host_id, repository, branch, consumers: [],
        state: { state: "ready", identity: { primary: repository, top: "/fixture/worktree", common_dir: "/fixture/git",
          git_dir: "/fixture/git/worktrees/owned", branch, head: "abc123" } } } } };
    }
    if (command.type === "resume_worker") return { type: "written" };
    return { type: "spawned", binding };
  };
  const ordinary = () => tasks.create({ title: "Calendar", outcome: "Review the invitation" });
  const drain = () => beginCodingDrain(tasks, authority, alias);
  const finish = (value: Awaited<ReturnType<typeof drain>>) => completeCodingDrain(tasks, authority, value,
    { token: value.token, inventoryRef: "fixture", observedAt: Date.now(), quiescent: true });
  async function tool(id: string) {
    const task = await tasks.get(id);
    const conversation = await tasks.conversation(task.conversation_id);
    const release = executions.bind(task.conversation_id, { cwd: host.cwd, hosts: [host], call });
    try {
      await conversation.configure({ model: { provider: "openai", modelId: "fixture" }, extensions: [worker] }, context);
      const { repository, branch } = allocation(id);
      app.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("allocate_worktree", { repository, branch }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Inspected result"),
      ]);
      assert.equal((await (await conversation.submit({ type: "input", content: "Inspect the fixture" }, context)).wait(context)).status, "done");
    } finally { release(); }
  }
  return { ...app, resources, commands, call, close, ordinary, drain, finish, directory, tool };
}

test("coding-only tasks reject direct attachment; a mixed general worker cannot acquire a worktree through Pi or replay", async t => {
  const app = await fixture(t);
  const only = await app.admit(request("only", "one"));
  const mixed = await app.admit({ ...request("mixed", "two"), mode: "mixed" });
  await assert.rejects(app.resources.attach(only), TaskError);
  await assert.rejects(app.resources.allocate(allocation(only), app.call), TaskError);
  await assert.rejects(app.tasks.dispatch(only, host, app.call), TaskError);
  await assert.rejects(app.tasks.dispatchAgent(only, "child", app.call), TaskError);
  await assert.rejects(app.tasks.run({ type: "run_task", task_id: only, allocation_id: randomUUID(), binding,
    instructions: "", cwd: host.cwd, model: fixtureModel }, () => () => {}), TaskError);
  await app.tasks.dispatch(mixed, host, app.call);
  await app.tool(mixed);
  const replay = allocation(mixed);
  for (let i = 0; i < 2; i++) await assert.rejects(app.resources.allocate(replay, app.call), TaskError);
  app.tasks.useLegacyPolicy(app.authority, () => grant);
  await assert.rejects(app.tasks.dispatch(mixed, host, app.call), CodingError);
  assert.deepEqual(app.commands, ["spawn_workspace_worker"]);
  assert.deepEqual(await app.resources.list(), []);
});

for (const state of ["managed", "draining", "outside"] as const) {
  test(state + " repository blocks a native worker and allocate_worktree without blocking unrelated work", async t => {
    const app = await fixture(t);
    const writer = await app.ordinary(), reader = await app.ordinary();
    if (state === "outside") await protectOutside(app.session, { ...grant, scopes: alias });
    else {
      const pending = await app.drain();
      if (state === "managed") await app.finish(pending);
    }
    app.tasks.useLegacyPolicy(app.authority, target => target.type === "worker" && target.task_id === reader.id ? "general" : grant);
    await assert.rejects(app.tasks.dispatch(writer.id, host, app.call), CodingError);
    assert.equal((await app.tasks.get(writer.id)).worker.state, "unassigned");
    const placed = await app.tasks.dispatch(reader.id, host, app.call);
    assert.equal(placed.worker.state, "bound");
    await app.tool(reader.id);
    await assert.rejects(app.resources.allocate(allocation(reader.id), app.call), CodingError);
    assert.deepEqual(app.commands, ["spawn_workspace_worker"]);
    assert.deepEqual(await app.resources.list(), []);
  });
}

test("a scoped worktree survives reopen without a second create or a grant for another allocation", async t => {
  const app = await fixture(t);
  const { id } = await app.ordinary();
  app.tasks.useLegacyPolicy(app.authority, target => target.type === "worker" ? "general" : grant);
  await app.tasks.dispatch(id, host, app.call);
  await app.tool(id);
  const [created] = await app.resources.list(); assert.ok(created?.state.state === "ready");
  assert.deepEqual(app.commands, ["spawn_workspace_worker", "resource_allocate"]);
  await app.close();
  const next = await fixture(t, app.directory);
  const replay = { ...allocation(id), allocation_id: created.id };
  await assert.rejects(next.resources.allocate(replay, next.call), CodingError);
  await assert.rejects(next.resources.allocate(allocation(id), next.call), CodingError);
  const unrelated = await next.ordinary();
  const control = { ...allocation(unrelated.id), repository: "/fixture/other", branch: "unrelated" };
  assert.equal((await next.resources.allocate(control, next.call)).state.state, "ready");
  assert.deepEqual(next.commands.splice(0), ["resource_allocate"]);
  const general = { ...control, task_id: id, allocation_id: randomUUID() };
  next.tasks.useLegacyPolicy(next.authority, target => target.type === "worktree" && target.allocation_id === general.allocation_id ? "general" : grant);
  assert.equal((await next.resources.allocate(general, next.call)).state.state, "ready");
  assert.deepEqual(next.commands.splice(0), ["resource_allocate"]);
  await next.resources.attach(id);
  assert.deepEqual(await next.resources.allocate(replay, next.call), created);
  await assert.rejects(next.resources.allocate(allocation(id), next.call), CodingError);
  await assert.rejects(next.resources.allocate({ ...allocation(id), branch: "untrusted" }, next.call), CodingError);
  const pending = await next.drain();
  await assert.rejects(next.finish(pending), CodingError);
  await assert.rejects(next.resources.attach(id), CodingError);
  await assert.rejects(next.resources.allocate(replay, next.call), CodingError);
  assert.deepEqual(next.commands, []);
});

test("a drain after durable worktree intent refuses emission, replay and cutover", async t => {
  const app = await fixture(t);
  const input = allocation((await app.ordinary()).id);
  app.tasks.useLegacyPolicy(app.authority, () => grant);
  let drain: ReturnType<typeof app.drain> | undefined;
  const subscription = app.session.observeCommits({ advance({ changes }) {
    if (changes.some(change => change.type === "document" && change.record.kind === "agent.resources")) drain ??= app.drain();
  }, end() {} });
  await assert.rejects(app.resources.allocate(input, app.call), CodingError);
  subscription.detach();
  assert.ok(drain);
  assert.equal((await app.resources.list())[0]?.state.state, "held");
  await assert.rejects(app.finish(await drain), CodingError);
  await assert.rejects(app.resources.allocate(input, app.call), CodingError);
  assert.deepEqual(app.commands, []);
});

test("configured placement refuses unknown targets and an expired authorization before a feedback spawn", async t => {
  const app = await fixture(t);
  const { id } = await app.ordinary();
  let current = false;
  app.tasks.useLegacyPolicy(app.authority, target => current && target.task_id === id ? grant : undefined);
  await assert.rejects(app.resources.allocate(allocation(id), app.call), CodingError);
  await assert.rejects(app.tasks.dispatch(id, host, app.call, binding), CodingError);
  current = true;
  const subscription = app.session.observeCommits({ advance({ changes }) {
    if (changes.some(change => change.type === "document" && change.record.kind === "agent.task.records")) current = false;
  }, end() {} });
  await assert.rejects(app.tasks.dispatch(id, host, app.call, binding), TaskError);
  subscription.detach();
  assert.equal((await app.tasks.get(id)).worker.state, "unassigned");
  assert.deepEqual(app.commands, []);
});

test("a workspace probe cannot carry an earlier permission across a drain", async t => {
  const app = await fixture(t);
  const general = await app.ordinary(), scoped = await app.ordinary();
  app.tasks.useLegacyPolicy(app.authority, target => target.task_id === general.id ? "general" : grant);
  await app.tasks.dispatch(general.id, host, app.call);
  await assert.rejects(app.tasks.dispatch(scoped.id, host, async command => {
    if (command.type !== "on_node") return app.call(command);
    app.commands.push(command.command.type);
    await app.drain();
    return { type: "worker_presence", presence: { state: "present", running: true } };
  }), TaskError);
  assert.equal((await app.tasks.get(scoped.id)).worker.state, "unassigned");
  await app.tasks.dispatch(general.id, host, app.call);
  assert.deepEqual(app.commands, ["spawn_workspace_worker", "inspect_worker", "resume_worker"]);
});

test("restart keeps the legacy actor identity; a second owner, child, direct run and background resume cannot borrow it", async t => {
  const app = await fixture(t);
  const owner = await app.ordinary(), other = await app.ordinary();
  app.tasks.useLegacyPolicy(app.authority, () => grant);
  const { worker } = await app.tasks.dispatch(owner.id, host, app.call);
  assert.equal(worker.state, "bound");
  await assert.rejects(app.tasks.dispatch(other.id, host, app.call), CodingError);
  await app.tasks.createAgent(owner.id, { id: "child", title: "Check", outcome: "Inspect", input: "Read", inputId: "child-input" });
  await assert.rejects(app.tasks.dispatchAgent(owner.id, "child", app.call), CodingError);
  assert.deepEqual(app.commands, ["spawn_workspace_worker"]);
  await app.close();
  const next = await fixture(t, app.directory);
  await assert.rejects(next.tasks.dispatch(owner.id, host, next.call), CodingError);
  next.tasks.useLegacyPolicy(next.authority, () => grant);
  await next.tasks.dispatch(owner.id, host, next.call);
  const pending = await next.drain();
  await assert.rejects(next.finish(pending), CodingError);
  await assert.rejects(next.tasks.dispatch(owner.id, host, next.call), CodingError);
  await assert.rejects(next.tasks.run({ type: "run_task", task_id: owner.id, allocation_id: worker.allocation_id,
    binding, instructions: "", model: fixtureModel, cwd: host.cwd }, () => () => {}), CodingError);
  await next.tasks.enqueue(owner.id, "Continue");
  next.tasks.useActorExecution({ available: () => true, bind: () => () => {}, extensions: () => [], call: next.call });
  await assert.rejects(next.tasks.ensureActor({ task_id: owner.id }), CodingError);
  await next.tasks.resumeActors();
  assert.equal(next.tasks.isRunning(owner.id), false);
  assert.deepEqual(next.commands, ["resume_worker"]);
  assert.equal(next.faux.state.callCount, 0);
});
