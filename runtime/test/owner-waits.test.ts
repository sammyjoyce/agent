import assert from "node:assert/strict";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { defineDocFamily, ROOT_CONVERSATION_ID, type Conversation, type EntryId } from "@earendil-works/pi-durable";
import type { ActiveWorkItem } from "../src/generated/ActiveWorkItem.js";
import type { TaskRecord } from "../src/generated/TaskRecord.js";
import type { TaskState } from "../src/generated/TaskState.js";
import { SidechatStore } from "../src/sidechats.js";
import { readTaskGraph } from "../src/task-graph.js";
import { TaskError } from "../src/tasks.js";
import { UserNoticeEntry } from "../src/transcript.js";
import { host, open, type App } from "./delegation.js";
import { fixtureModel } from "./model.js";
import { coordinatorWorld } from "./fixtures/coordinator-world.js";

const DAY = 24 * 60 * 60 * 1000;
const ownerWait = { state: "waiting", actor: "Owner", next_check: null, target: "owner" } as const satisfies TaskState;

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "agent-owner-waits-")); await chmod(path, 0o700); return path;
}
async function scenario(body: (app: App, reopen: () => Promise<App>) => Promise<void>): Promise<void> {
  const path = await directory();
  let app = await open(path);
  try {
    await body(app, async () => { await app.session.close(BACKGROUND_CONTEXT); app = await open(path); return app; });
  } finally {
    await app.session.close(BACKGROUND_CONTEXT);
    await rm(path, { recursive: true, force: true });
  }
}
async function tick(): Promise<void> {
  const start = Date.now();
  while (Date.now() === start) await new Promise<void>((resolve) => setImmediate(resolve));
}
/** A task its owner must answer, saved the way a record from before this runtime is, without the start of its wait.
 * `prepare` runs first, because starting an agent reopens a task. */
async function waitingTask(app: App, title: string, summary: string, prepare?: (task: TaskRecord) => Promise<void>): Promise<TaskRecord> {
  const task = await app.tasks.create({ title, outcome: title });
  await prepare?.(task);
  return app.tasks.update(task.id, (record) => { record.summary = summary; record.state = { ...ownerWait }; });
}
const startAgent = (app: App) => async (task: TaskRecord) => {
  await app.tasks.createAgent(task.id, { id: "check", title: "Check the board", outcome: "Report what the board says",
    input: "Read the invented board.", inputId: "check-input" });
};
function workRow(work: readonly ActiveWorkItem[], taskId: string): ActiveWorkItem | undefined {
  return work.find((item) => item.task_id === taskId);
}

/** The main conversation, attached, with the tools main is offered for tasks and for the owner's requests. */
async function attachMain(app: App): Promise<{ root: Conversation; release(): void }> {
  const root = await app.session.root(BACKGROUND_CONTEXT);
  const release = app.executions.bind(root.id.toString(), { model: fixtureModel, cwd: host.cwd, hosts: [host], call: async () => ({ type: "written" }) });
  await root.configure({ model: { provider: "openai", modelId: "fixture" }, extensions: [app.tools.main, app.tools.ownerWaits] }, BACKGROUND_CONTEXT);
  return { root, release };
}
type ToolReply = { text: string; isError: boolean };
/** One main turn that makes each call in order and then answers. Returns each call's result by its ID. */
async function mainTurn(app: App, root: Conversation, calls: [id: string, name: string, args: JsonObject][]): Promise<Map<string, ToolReply>> {
  app.faux.setResponses([...calls.map(([id, name, args]) => fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" })),
    fauxAssistantMessage("Done.")]);
  const submission = await root.submit({ type: "input", content: "Look after the owner's requests." }, BACKGROUND_CONTEXT);
  assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
  const replies = new Map<string, ToolReply>();
  for (const message of (await root.context(BACKGROUND_CONTEXT)).messages) {
    if (message.role !== "toolResult" || !calls.some(([id]) => id === message.toolCallId)) continue;
    replies.set(message.toolCallId, { text: message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join(""), isError: message.isError });
  }
  return replies;
}
function reply(replies: Map<string, ToolReply>, id: string): ToolReply {
  const found = replies.get(id); assert.ok(found, `No result for ${id}`); return found;
}

test("an owner wait records when it began, keeps it while the wait continues, renews it after the task reopens, and reads a wait saved without it from the task's last update", async () => {
  await scenario(async (app) => {
    const { root, release } = await attachMain(app);
    try {
      const task = await app.tasks.create({ title: "Fee approval", outcome: "Pay the invented fee" });
      const record = (id: string, taskId: string, summary: string) => mainTurn(app, root, [[id, "record_task", { task_id: taskId, summary, state: ownerWait }]]);

      assert.equal(reply(await record("first", task.id, "Approve the invented fee?"), "first").isError, false);
      const first = await app.tasks.get(task.id);
      assert.ok(first.state.state === "waiting");
      assert.equal(first.state.since, first.updated_at, "The first owner wait begins when it is recorded");

      await tick();
      await record("again", task.id, "Approve the invented fee of 40?");
      const repeated = await app.tasks.get(task.id);
      assert.ok(repeated.state.state === "waiting" && repeated.updated_at > first.updated_at);
      assert.equal(repeated.state.since, first.state.since, "Asking the same owner again keeps when the request began");

      await tick();
      await app.tasks.enqueue(task.id, "The fee is 40.", "owner-reply");
      assert.deepEqual((await app.tasks.get(task.id)).state, { state: "open" });
      await tick();
      await record("renewed", task.id, "Approve the corrected fee?");
      const renewed = await app.tasks.get(task.id);
      assert.ok(renewed.state.state === "waiting" && first.state.since !== undefined);
      assert.ok(renewed.state.since !== undefined && renewed.state.since > first.state.since, "A wait after the task reopens is a new request");
      assert.equal(renewed.state.since, renewed.updated_at);

      const legacy = await waitingTask(app, "Lease renewal", "Sign the invented lease?");
      assert.ok(legacy.state.state === "waiting" && legacy.state.since === undefined);
      assert.deepEqual(workRow((await readTaskGraph(app.tasks)).work, legacy.id)?.owner_wait, { since: legacy.updated_at, stale: false },
        "A wait saved without its start began at the task's last update");
      await tick();
      const edited = await app.tasks.update(legacy.id, (task) => { task.title = "Updated lease"; });
      assert.ok(edited.updated_at > legacy.updated_at);
      assert.equal(workRow((await readTaskGraph(app.tasks)).work, legacy.id)?.owner_wait?.since, legacy.updated_at,
        "Changing metadata on a legacy wait does not make the request new");
      await record("legacy", legacy.id, "Sign the invented lease today?");
      const continued = await app.tasks.get(legacy.id);
      assert.ok(continued.state.state === "waiting" && continued.updated_at > legacy.updated_at);
      assert.equal(continued.state.since, legacy.updated_at, "Continuing a wait saved without its start keeps the task's last update");
    } finally { release(); }
  });
});

test("a dismissal resolves the task with who dismissed it and why, and a repeat, a newer request or an overlong reason changes nothing", async () => {
  await scenario(async (app) => {
    const fee = await waitingTask(app, "Fee approval", "Approve the invented fee?");
    const lease = await waitingTask(app, "Lease renewal", "Sign the invented lease?");
    const before = Date.now();
    assert.deepEqual(await app.tasks.dismissOwnerWaits([{ task_id: fee.id, since: fee.updated_at }], { type: "owner", origin: "ios" }, "  Paid by hand.  "),
      [{ task_id: fee.id, outcome: "dismissed" }]);
    const dismissed = await app.tasks.get(fee.id);
    assert.ok(dismissed.state.state === "resolved" && dismissed.state.dismissal !== undefined);
    const { at } = dismissed.state.dismissal;
    assert.ok(at >= before && at <= Date.now());
    assert.deepEqual(dismissed.state, { state: "resolved", evidence: "The owner, from the iPhone app, dismissed this request without a reply: Paid by hand.",
      dismissal: { actor: { type: "owner", origin: "ios" }, reason: "Paid by hand.", at } });
    assert.equal(dismissed.summary, "Approve the invented fee?", "The task keeps what it last reported");
    const work = (await readTaskGraph(app.tasks)).work;
    assert.equal(workRow(work, fee.id), undefined, "A dismissed request leaves Needs you");
    assert.equal(workRow(work, lease.id)?.status, "waiting_owner");

    assert.deepEqual(await app.tasks.dismissOwnerWaits([{ task_id: fee.id }], { type: "owner", origin: "cli" }, "Again"),
      [{ task_id: fee.id, outcome: "not_waiting" }]);
    assert.deepEqual(await app.tasks.get(fee.id), dismissed, "A repeated dismissal changes nothing");

    assert.deepEqual(await app.tasks.dismissOwnerWaits([{ task_id: lease.id, since: lease.updated_at - 1 }], { type: "owner" }),
      [{ task_id: lease.id, outcome: "changed" }]);
    await assert.rejects(app.tasks.dismissOwnerWaits([{ task_id: lease.id }], { type: "owner" }, "x".repeat(501)), TaskError);
    assert.deepEqual(await app.tasks.get(lease.id), lease, "A dismissal of another request or with an overlong reason leaves the task waiting");

    await app.tasks.dismissOwnerWaits([{ task_id: lease.id, since: lease.updated_at }], { type: "owner" }, "   ");
    const blank = await app.tasks.get(lease.id);
    assert.ok(blank.state.state === "resolved");
    assert.equal(blank.state.evidence, "The owner dismissed this request without a reply.");
    assert.equal(blank.state.dismissal?.reason, null, "A blank reason is stored as none");
  });
});

test("a task with live work is busy, and an unknown task fails the whole request without changing another task", async () => {
  await scenario(async (app) => {
    const review = await waitingTask(app, "Board review", "Approve the invented board change?", startAgent(app));
    const working = await app.tasks.get(review.id);
    assert.deepEqual(await app.tasks.dismissOwnerWaits([{ task_id: review.id }], { type: "owner" }, "Stale"),
      [{ task_id: review.id, outcome: "busy" }], "An agent with input still to run is live work");
    assert.deepEqual(await app.tasks.get(review.id), working);

    const fee = await waitingTask(app, "Fee approval", "Approve the invented fee?");
    await assert.rejects(app.tasks.dismissOwnerWaits([{ task_id: fee.id }, { task_id: "99999999-9999-4999-8999-999999999999" }], { type: "owner" }, "Stale"),
      (error: unknown) => error instanceof TaskError && error.message === "Unknown task");
    assert.deepEqual(await app.tasks.get(fee.id), fee, "A request that names an unknown task changes no task");
  });
});

test("a dismissal fails an idle open agent with its task, survives a reopened store, and a later input reopens the task", async () => {
  await scenario(async (first, reopen) => {
    const task = await waitingTask(first, "Board review", "Approve the invented board change?", async (created) => {
      await startAgent(first)(created);
      await first.session.commit((tx) => first.tasks.withdrawIn(tx, created.id, "check", () => true), BACKGROUND_CONTEXT);
    });
    const idle = (await first.tasks.get(task.id)).agents[0];
    assert.ok(idle?.state.state === "open" && idle.pending.length === 0, "The agent is open with nothing to run");

    const agent = { type: "agent", conversation_id: ROOT_CONVERSATION_ID.toString() } as const;
    const wait = { task_id: task.id, since: task.updated_at };
    await assert.rejects(first.tasks.dismissOwnerWaits([{ task_id: task.id }], agent, "Superseded"), /since/);
    await assert.rejects(first.tasks.dismissOwnerWaits([wait], agent), /Say why/);
    assert.deepEqual(await first.tasks.dismissOwnerWaits([wait], agent, "Superseded"),
      [{ task_id: task.id, outcome: "dismissed" }]);
    const dismissed = await first.tasks.get(task.id);
    assert.deepEqual(dismissed.agents[0]?.state, { state: "failed", reason: "Dismissed with its task, whose request no longer needs the owner" });
    assert.ok(dismissed.state.state === "resolved");
    assert.deepEqual(dismissed.state.dismissal?.actor, { type: "agent", conversation_id: ROOT_CONVERSATION_ID.toString() });

    const app = await reopen();
    assert.deepEqual(await app.tasks.get(task.id), dismissed, "The dismissal is durable");

    await app.tasks.enqueue(task.id, "The board changed again.", "owner-follow-up");
    assert.deepEqual((await app.tasks.get(task.id)).state, { state: "open" }, "A later input reopens a dismissed task");
  });
});

type OwnerWaitDoc = { episode: number; active: boolean; escalated_episode: number; main_texts_in_episode: string[];
  pending_sidechat_notices: { call_id: string; source_conversation_id: string; source_entry_id: EntryId; text: string }[];
  pending_escalation?: { episode: number; conversation_id: string; origin_entry_id: EntryId; call_id: string; notice_text: string } };
/** The owner wait record of a side chat's task, read the way a coordinator that stopped mid-publish left it. */
const OwnerWait = defineDocFamily<OwnerWaitDoc, null>({ kind: "agent.task.owner_wait", scope: "session", family: true, version: 1,
  initial: () => ({ episode: 0, active: false, escalated_episode: 0, main_texts_in_episode: [], pending_sidechat_notices: [] }), checkpointWhen: () => true });

test("an escalation to Main left pending when the coordinator stopped is never published after its owner wait is dismissed", async () => {
  await scenario(async (app) => {
    const sidechats = new SidechatStore(app.session); app.tasks.useSidechats(sidechats);
    const sidechat = await sidechats.create({ title: "Tax Filings", slug: "tax-filings", notifications: "off" });
    const root = await app.session.root(BACKGROUND_CONTEXT);
    const task = await app.tasks.create({ title: "Fee approval", outcome: "Pay the invented fee", delivery_conversation_id: sidechat.conversation_id });
    const worker = await app.tasks.conversation(task.conversation_id);
    const release = app.executions.bind(task.conversation_id, { cwd: host.cwd, hosts: [host], default_host: host, role: "worker", call: async () => ({ type: "written" }) });
    try {
      await worker.configure({ model: { provider: "openai", modelId: "fixture" }, extensions: [app.tools.host, app.tools.worker] }, BACKGROUND_CONTEXT);
      app.faux.setResponses([fauxAssistantMessage(fauxToolCall("record_task", { summary: "Approve the invented fee?", state: ownerWait }, { id: "ask-owner" }),
        { stopReason: "toolUse" }), fauxAssistantMessage("Waiting for the owner.")]);
      assert.equal((await (await worker.submit({ type: "input", content: "Ask about the fee." }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT)).status, "done");
      const mainNotices = async () => (await root.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items.filter((entry) => UserNoticeEntry.is(entry)).length;
      assert.equal(await mainNotices(), 1, "The owner wait reached Main");

      const origin = await app.tasks.origin(worker, "ask-owner");
      const leavePending = (callId: string) => app.session.commit(async (tx) => {
        const wait = await tx.doc(OwnerWait, task.id, null);
        wait.pending_escalation = { episode: wait.episode, conversation_id: task.conversation_id, origin_entry_id: origin.id, call_id: callId,
          notice_text: "Approve the invented fee before Friday?" };
      }, BACKGROUND_CONTEXT);
      await leavePending("published-on-recovery");
      await app.tasks.flushWorkerOwnerWait(worker.id);
      assert.equal(await mainNotices(), 2, "Recovery publishes an escalation the coordinator left pending");

      await leavePending("racing-dismissal");
      const flushing = app.tasks.flushOwnerWait(task.id);
      assert.deepEqual(await app.tasks.dismissOwnerWaits([{ task_id: task.id }], { type: "owner", origin: "ios" }, "Paid"), [{ task_id: task.id, outcome: "dismissed" }]);
      const atDismissal = await mainNotices();
      await flushing;
      assert.equal(await mainNotices(), atDismissal, "A flush already in progress cannot publish after dismissal");

      await app.tasks.update(task.id, (record) => { record.state = { ...ownerWait }; });
      await leavePending("left-at-dismissal");
      await app.tasks.dismissOwnerWaits([{ task_id: task.id }], { type: "owner" });
      await app.tasks.flushWorkerOwnerWait(worker.id);
      assert.equal(await mainNotices(), atDismissal, "Recovery publishes nothing for a dismissed owner wait");
    } finally { release(); }
  });
});

test("the CLI lists owner waits, dismisses only the old ones and reads the decision back on another client", { timeout: 60_000 }, async (t) => {
  const { cli, start, tasks } = await coordinatorWorld(t, async ([home]) => {
    const app = await open(join(home, "state"));
    try {
      await waitingTask(app, "Fee approval", "Approve the fee?");
      const lease = await waitingTask(app, "Old lease", "Renew the lease?");
      await app.tasks.update(lease.id, (task) => { task.state = { ...ownerWait, since: Date.now() - 8 * DAY }; });
    } finally { await app.session.close(BACKGROUND_CONTEXT); }
  });
  const old = (await tasks()).find((task) => task.title === "Old lease");
  assert.ok(old);
  const listed = start(0, ["tasks", "waits", "--stale"], "");
  assert.equal(await listed.exited, 0, listed.errors());
  const rows: ActiveWorkItem[] = JSON.parse(listed.output());
  assert.deepEqual(rows.map((row) => row.task_id), [old.id]);
  const result = await cli(0, ["tasks", "dismiss", "--stale", "--reason", "Replaced by a new lease"]);
  assert.deepEqual(result.find((event) => event.type === "owner_waits_dismissed")?.results,
    [{ task_id: old.id, outcome: "dismissed" }]);
  const read = (await cli(1, ["tasks", "read", old.id])).find((event) => event.type === "task");
  assert.ok(read?.task.state.state === "resolved");
  assert.deepEqual(read.task.state.dismissal?.actor, { type: "owner", origin: "cli" });
  assert.equal(read.task.state.dismissal?.reason, "Replaced by a new lease");
  assert.equal((await tasks()).find((task) => task.title === "Fee approval")?.state.state, "waiting");
  const again = await cli(0, ["tasks", "dismiss", old.id]);
  assert.deepEqual(again.find((event) => event.type === "owner_waits_dismissed")?.results,
    [{ task_id: old.id, outcome: "not_waiting" }]);
});

test("the model can page through large summaries to the oldest request after clearing a page", async () => {
  await scenario(async (app) => {
    const summary = "例".repeat(4000);
    const since = Date.now() - 9 * DAY;
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const task = await waitingTask(app, "Review " + i, summary);
      await app.tasks.update(task.id, record => { record.state = { ...ownerWait, since }; });
      ids.push(task.id);
    }
    const { root, release } = await attachMain(app);
    try {
      ids.sort();
      const seen: string[] = [];
      let after: JsonObject | null = null;
      for (let i = 0; i < ids.length; i++) {
        const call = "page-" + i;
        const result = reply(await mainTurn(app, root, [[call, "list_owner_waits", after === null ? {} : { after }]]), call);
        assert.equal(result.isError, false, result.text);
        const page = JSON.parse(result.text);
        for (const wait of page.waits) {
          assert.equal(wait.summary, summary);
          seen.push(wait.task_id);
          await app.tasks.dismissOwnerWaits([wait], { type: "owner" });
        }
        after = page.next;
        if (after === null) break;
      }
      assert.equal(after, null);
      assert.deepEqual(seen, ids);
    } finally { release(); }
  });
});

test("main lists the owner's requests as Needs you shows them and dismisses one as its own action, with a required reason", async () => {
  await scenario(async (app) => {
    const fresh = await waitingTask(app, "Fee approval", "Approve the invented fee?");
    const old = await app.tasks.create({ title: "Lease renewal", outcome: "Renew the invented lease" });
    const since = Date.now() - 9 * DAY;
    await app.tasks.update(old.id, (record) => { record.summary = "Sign the invented lease?"; record.state = { ...ownerWait, since }; });
    const { root, release } = await attachMain(app);
    try {
      const listed = reply(await mainTurn(app, root, [["list", "list_owner_waits", {}]]), "list");
      assert.equal(listed.isError, false, listed.text);
      assert.deepEqual(JSON.parse(listed.text), { waits: [
        { task_id: fresh.id, title: "Fee approval", summary: "Approve the invented fee?", since: fresh.updated_at, age: "0 minutes", stale: false },
        { task_id: old.id, title: "Lease renewal", summary: "Sign the invented lease?", since, age: "9 days", stale: true },
      ], next: null });

      const refused = await mainTurn(app, root, [
        ["no-since", "dismiss_owner_waits", { waits: [{ task_id: old.id }], reason: "Superseded" }],
        ["no-reason", "dismiss_owner_waits", { waits: [{ task_id: old.id, since }] }],
        ["blank-reason", "dismiss_owner_waits", { waits: [{ task_id: old.id, since }], reason: "   " }],
      ]);
      assert.equal(reply(refused, "no-since").isError, true);
      assert.equal(reply(refused, "no-reason").isError, true);
      assert.equal(reply(refused, "blank-reason").isError, true);
      assert.match(reply(refused, "blank-reason").text, /Say why these requests no longer need the owner/);
      assert.equal((await app.tasks.get(old.id)).state.state, "waiting");

      const dismissed = reply(await mainTurn(app, root, [["dismiss", "dismiss_owner_waits", { waits: [{ task_id: old.id, since }], reason: "Superseded by the renewed lease" }]]), "dismiss");
      assert.deepEqual(JSON.parse(dismissed.text), [{ task_id: old.id, outcome: "dismissed" }]);
      const resolved = await app.tasks.get(old.id);
      assert.ok(resolved.state.state === "resolved");
      assert.deepEqual(resolved.state.dismissal?.actor, { type: "agent", conversation_id: root.id.toString() }, "Beep Boop's dismissal is recorded as its own");
      assert.equal(resolved.state.dismissal?.reason, "Superseded by the renewed lease");
      assert.equal(resolved.state.evidence, `Beep Boop, from conversation ${root.id.toString()}, dismissed this request without a reply: Superseded by the renewed lease.`);
      assert.deepEqual(JSON.parse(reply(await mainTurn(app, root, [["after", "list_owner_waits", {}]]), "after").text).waits.map((wait: { task_id: string }) => wait.task_id), [fresh.id]);
    } finally { release(); }
  });
});
