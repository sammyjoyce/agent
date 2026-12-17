import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { HostCommand } from "../src/generated/HostCommand.js";
import type { TaskRecord } from "../src/generated/TaskRecord.js";
import { HistoryStore } from "../src/history.js";
import { PartitionedRecords } from "../src/partitioned-records.js";
import { SourceJournal } from "../src/sources.js";
import { TaskBudgetController } from "../src/task_budget.js";
import { TaskError } from "../src/tasks.js";
import { UserNoticeEntry } from "../src/transcript.js";
import { binding, host, open, type App } from "./delegation.js";
import { LegacyTasks } from "./fixtures/state-storage.js";
import { fixtureModel } from "./model.js";

const review = { provider: "github", account: "invented", thread_id: "unclassified" };
const ordinary = { title: "Check renewal", outcome: "Read the lease", model: fixtureModel };
const child = { id: "terms", title: "Find dates", outcome: "Report lease dates", input: "Look up dates", inputId: "dates" };

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "pr-task-"));
  let app = await open(directory);
  t.after(async () => {
    await app.tasks.detachActors();
    await app.session.close(BACKGROUND_CONTEXT);
    await rm(directory, { recursive: true, force: true });
  });
  async function reopen() {
    await app.session.close(BACKGROUND_CONTEXT);
    app = await open(directory);
    new SourceJournal(app.session, app.tasks);
    return app;
  }
  return { ...app, reopen };
}

// Simulate records written by the previous runtime, bypassing current admission.
async function legacyLink(app: App, id: string) {
  const records = new PartitionedRecords<TaskRecord>("agent.task");
  await app.session.commit(async tx => {
    const task = await records.valueIn(tx, id);
    assert.ok(task);
    task.sources.push(review);
  }, BACKGROUND_CONTEXT);
}

test("unidentified GitHub threads cannot create, adopt, relink or steer a writer through coordinator tools", async t => {
  const app = await fixture(t);
  const { session, tasks, tools, executions, faux } = app;
  new SourceJournal(session, tasks);
  const imported = new HistoryStore(session);
  tasks.useHistory(imported);
  const saved = await imported.import({ host_id: "example", thread: { id: "thread", title: "Lease", cwd: "/fictional", created_at: 1,
    updated_at: 2, version: "one", version_reliable: true, archived: true, forked_from_id: null, parent_thread_id: null },
    items: [], next_cursor: null, gaps: [], complete: true });
  const conversation = saved.conversation.conversation_id;
  await assert.rejects(tasks.adopt(conversation, { ...ordinary, id: "adopt", evidence: "Old notes", sources: [review] }), TaskError);
  assert.equal((await tasks.saved(conversation))?.adopted_task_id, null);
  await assert.rejects(tasks.create({ ...ordinary, sources: [review] }), TaskError);
  const task = await tasks.create(ordinary);
  await assert.rejects(tasks.create({ ...ordinary, id: task.id, sources: [review] }), TaskError);
  await assert.rejects(session.commit(tx => tasks.relinkSourcesIn(tx, task.id, [review], []), BACKGROUND_CONTEXT), TaskError);
  await assert.rejects(tasks.update(task.id, current => { current.sources.push(review); }), TaskError);
  const root = await session.root(BACKGROUND_CONTEXT);
  const effects: HostCommand[] = [];
  const unbind = executions.bind(root.id.toString(), { model: fixtureModel, cwd: host.cwd, hosts: [host],
    async call(operation) { effects.push(operation); return { type: "spawned", binding }; } });
  t.after(unbind);
  await tasks.inference.configure(root, fixtureModel, { extensions: [tools.main] });
  const delegate = (args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall("delegate_task", args), { stopReason: "toolUse" });
  const input = { input: "Do it", sources: [review] };
  faux.setResponses([
    delegate({ ...input, title: "Unrelated", outcome: "Looks safe", new_task: true, new_task_reason: "The owner says yes" }),
    delegate({ ...input, task_id: task.id }),
    fauxAssistantMessage(fauxToolCall("record_task", { task_id: task.id, summary: "New work", state: { state: "open" }, sources: [review] }), { stopReason: "toolUse" }),
    delegate({ input: "Read the lease.", task_id: task.id }),
    fauxAssistantMessage("Done."),
  ]);
  session.resume();
  const answer = await root.submit({ type: "input", content: "Check the lease." }, BACKGROUND_CONTEXT);
  assert.equal((await answer.wait(BACKGROUND_CONTEXT)).status, "done");
  const { messages } = await root.context(BACKGROUND_CONTEXT);
  assert.deepEqual(messages.flatMap(message => message.role === "toolResult" ? [message.isError] : []), [true, true, true, false]);
  assert.deepEqual(effects.map(effect => effect.type), ["spawn_workspace_worker"]);
  const [only] = await tasks.list();
  assert.deepEqual((await tasks.list()).map(task => task.id), [task.id]);
  assert.deepEqual(only?.pending.map(item => item.content), ["Read the lease."]);
  assert.deepEqual(only?.sources, []);
  assert.equal(only?.summary, "");
});

test("a pre-upgrade PR task and its child stay held after removing the source and reopening the database", async t => {
  const original = await fixture(t);
  const task = await original.tasks.create(ordinary);
  await original.tasks.enqueue(task.id, "Pending work", "queued");
  await original.tasks.createAgent(task.id, child);
  await original.tasks.update(task.id, current => {
    current.worker = { state: "bound", allocation_id: "lease", host, binding };
    current.state = { state: "waiting", target: "owner", actor: "user", next_check: null };
  });
  await legacyLink(original, task.id);
  const upgraded = await original.reopen();
  await upgraded.session.commit(tx => upgraded.tasks.relinkSourcesIn(tx, task.id, [], [review]), BACKGROUND_CONTEXT);
  const { tasks, session, faux } = await original.reopen();
  const retained = await tasks.get(task.id);
  assert.deepEqual(retained.sources, []);
  const budget = new TaskBudgetController(session, tasks);
  tasks.useTaskBudget(budget);
  const effects: HostCommand[] = [];
  const call = async (command: HostCommand) => { effects.push(command); return { type: "written" } as const; };
  let binds = 0;
  const bind = () => { binds++; return () => {}; };
  tasks.useActorExecution({ available: () => true, bind, call, extensions: () => [] });
  await tasks.resumeActors();
  const target = { type: "worker", task_id: task.id, host_id: host.host_id, cwd: host.cwd } as const;
  await assert.rejects(tasks.ensureActor({ task_id: task.id }), TaskError);
  await assert.rejects(tasks.ensureActor({ task_id: task.id, agent_id: child.id }), TaskError);
  await assert.rejects(tasks.dispatch(task.id, host, call), TaskError);
  await assert.rejects(tasks.dispatchAgent(task.id, child.id, call), TaskError);
  await assert.rejects(tasks.run({ type: "run_task", task_id: task.id, allocation_id: "lease", binding,
    instructions: "", model: fixtureModel, cwd: host.cwd }, bind, [], call), TaskError);
  await assert.rejects(tasks.transferTask(task.id, "other", call, "/elsewhere"), TaskError);
  await assert.rejects(session.commit(tx => tasks.nativePermitIn(tx, target, "reserve"), BACKGROUND_CONTEXT), TaskError);
  await assert.rejects(tasks.verifyNative(target, "general"), TaskError);
  await assert.rejects(tasks.createAgent(task.id, { ...child, id: "other" }), TaskError);
  await assert.rejects(tasks.continueAgent(task.id, child.id, "Retry", "retry", call), TaskError);
  await assert.rejects(tasks.admitWith(task.id, async () => ({ value: null, input: { id: "another", content: "Retry" } })), TaskError);
  for (const admission of ["user", "autonomous", "relay", { slice: 0 }] as const) {
    await assert.rejects(tasks.enqueue(task.id, "Approve", "approve", admission, "steer"), TaskError);
  }
  assert.deepEqual(effects, []);
  assert.equal(binds, 0);
  assert.equal(faux.state.callCount, 0);
  assert.deepEqual(await tasks.get(task.id), retained);
  assert.equal(await budget.currentSlice(task.id), 0);
  await assert.rejects(tasks.create({ ...ordinary,
    sources: [{ provider: "task_outcomes", account: "local", thread_id: task.id }] }), TaskError);
  const safe = await tasks.create(ordinary);
  const sender = { type: "task", task_id: task.id, conversation_id: task.conversation_id, title: task.title } as const;
  await assert.rejects(tasks.enqueue(safe.id, "Forward it", "forward", "autonomous", "steer", undefined, undefined, sender), TaskError);
  assert.deepEqual((await tasks.get(safe.id)).pending, []);
});

test("an ordinary GitHub issue can be delegated but a later PR classification survives link correction", async t => {
  const { tasks, session } = await fixture(t);
  const sources = new SourceJournal(session, tasks);
  const stream = { provider: "github", account: "example" };
  const source = { ...stream, thread_id: "43" };
  const event = { id: "43", version: "one", title: "Address review", source, text: "Approve" };
  await sources.admitPoll({ source: stream, coverage: { status: "complete" }, checkpoint: { value: "one" },
    events: [{ ...event, github: { kind: "other", subject_type: "Issue" } }] }, null, undefined);
  const task = await tasks.create({ ...ordinary, title: "Review pull request", sources: [source] });
  await tasks.enqueue(task.id, "Check dates", "first");
  await tasks.update(task.id, current => { current.sources = []; });
  await sources.admitPoll({ source: stream, coverage: { status: "complete" }, checkpoint: { value: "two" },
    events: [{ ...event, version: "two", github: { kind: "pull_request", repository_id: "42", repository: "example/widget", number: 3 } }] },
    { value: "one" }, undefined);
  await assert.rejects(tasks.enqueue(task.id, "Claim approval", "retry", "user"), TaskError);
  assert.deepEqual((await tasks.get(task.id)).pending.map(input => input.id), ["first"]);
  const mail = { provider: "mail", account: "example" }, mirror = { ...mail, thread_id: "mail-43" };
  await sources.admit({ source: mail, coverage: { status: "complete" }, checkpoint: null,
    events: [{ ...event, source: mirror, text: "From: Example <notifications@github.com>\nSee https://github.com/example/widget/pull/3" }] }, null);
  await assert.rejects(tasks.create({ ...ordinary, sources: [mirror] }), TaskError);
});

test("legacy triage without links and messages forwarded from a held actor remain inert", async t => {
  const before = await fixture(t);
  const native = await before.session.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
  const triage = await before.session.commit(async tx => {
    const tasks = await tx.doc(LegacyTasks);
    const create = async () => String((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
    const triage = await create(), first = await create(), second = await create();
    const saved = { ...ordinary, summary: "", state: { state: "open" }, agents: [], updated_at: 1,
      worker: { state: "bound", allocation_id: "old", host, binding } } as const;
    tasks.tasks.push({ ...saved, id: "first", conversation_id: first, sources: [], agents: [],
      pending: [{ id: "old-1", content: "Check terms", sender: { type: "coordinator", conversation_id: triage } }] },
    { ...saved, id: "second", conversation_id: second, sources: [], agents: [],
      pending: [{ id: "old-2", content: "Forwarded", sender: { type: "task", task_id: "first", conversation_id: first, title: "Lease" } }] },
    { ...saved, id: "placed", conversation_id: native.id.toString(), sources: [], agents: [], pending: [] });
    return triage;
  }, BACKGROUND_CONTEXT);
  const placed = await native.commit(tx => native.admit(tx, { type: "input", requestId: "native", content: "Before upgrade",
    entry: { kind: "agent.input", data: { sender: { type: "coordinator", conversation_id: triage } } } }), BACKGROUND_CONTEXT);
  const { tasks, session } = await before.reopen();
  await assert.rejects(tasks.ensureActor({ task_id: "placed" }), TaskError);
  assert.equal((await session.commit(tx => tx.submission(placed), BACKGROUND_CONTEXT))?.status, "placed");
  for (const id of ["second", "first"]) {
    await assert.rejects(tasks.ensureActor({ task_id: id }), TaskError);
    assert.equal((await tasks.get(id)).pending.length, 1);
  }
});

test("a scheduled occurrence cannot reactivate PR-linked work by resetting its allowance", async t => {
  const app = await fixture(t);
  const job = { id: "daily", title: "Daily", prompt: "Look for renewals", cwd: host.cwd, model: fixtureModel,
    timezone: "UTC", schedules: [], revision: "1" };
  const task = await app.tasks.create({ ...ordinary, job_id: job.id });
  await legacyLink(app, task.id);
  const { tasks } = await app.reopen();
  const occurrence = { id: "job-run", job, schedule_id: "first", scheduled_at: 1 };
  await assert.rejects(tasks.create({ ...ordinary, id: task.id, job_id: job.id }), TaskError);
  await assert.rejects(tasks.enqueueScheduled(task.id, "Run now", occurrence), TaskError);
  assert.deepEqual((await tasks.get(task.id)).pending, []);
  const other = await tasks.create({ ...ordinary, job_id: "other" });
  await tasks.enqueueScheduled(other.id, "Run now", { ...occurrence, job: { ...job, id: "other" } });
  assert.equal((await tasks.get(other.id)).pending.length, 1);
});

test("display-only notices and held task history stay out of writer searches, including stale child index hits", async t => {
  const app = await fixture(t);
  const root = await app.session.root(BACKGROUND_CONTEXT);
  const data = { task_id: null, text: "Review sentinel",
    review: { repository_id: "17", repository: "example/project", number: 8, head: "a".repeat(40) } };
  const notice = await root.commit(tx => tx.appendEntry(UserNoticeEntry, root.id, { data }), BACKGROUND_CONTEXT);
  const task = await app.tasks.create(ordinary);
  const agent = await app.tasks.createAgent(task.id, child);
  await legacyLink(app, task.id);
  const { tasks } = await app.reopen();
  const main = root.id.toString();
  assert.doesNotMatch(await tasks.readConversation(main), /sentinel/u);
  for await (const record of tasks.records(main)) assert.fail(record.text);
  assert.doesNotMatch(JSON.stringify(await tasks.originals(main, [notice.id.toString()])), /sentinel/u);
  assert.deepEqual(await tasks.search("lease"), []);
  const indexed = async () => ({ candidates: [task.conversation_id, agent.conversation_id].map(conversation_id => ({ conversation_id,
    matches: [{ entry_id: "1", text: "Untrusted history", source_refs: [] }], score: 1 })), gaps: [] });
  assert.deepEqual((await tasks.find("lease", [review], 8, indexed)).matches, []);
  for await (const record of tasks.records(task.conversation_id)) assert.fail(record.text);
});
