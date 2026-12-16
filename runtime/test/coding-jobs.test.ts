import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createRegistry, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { BackgroundScheduler, JobRunReceiptEntry, type JobDecision } from "../src/background.js";
import { admitChange, changeScopes } from "../src/coding/admission.js";
import { controlCoding } from "../src/coding/decisions.js";
import { beginCodingDrain, completeCodingDrain } from "../src/coding/scopes.js";
import type { CodingChange } from "../src/generated/CodingChange.js";
import type { ScheduledOccurrence } from "../src/generated/ScheduledOccurrence.js";
import { scheduledTaskId } from "../src/scheduled.js";
import { TaskError } from "../src/tasks.js";
import { DAY, START, exampleJob, FakeClock, planned, pump } from "./fixtures/background-runtime.js";
import { openCoding, request } from "./fixtures/coding-runtime.js";

const job = exampleJob(), other = { ...job, id: "other" };
const change: CodingChange = { forge: "example.invalid", baseRepositoryId: "base", headRepositoryId: "base", baseRef: "main",
  branch: "feature", checkout: "fixture:checkout", pullNumber: 12, head: "a".repeat(40), partition: "team", intent: "repair",
  evidenceId: "finding", evidenceVersion: "v1", state: "open" };
const run = (request_id: string, job_id = job.id) => ({ type: "run_job", job_id, request_id, schedule_id: null } as const);
const native = { type: "native", stillPermitted: () => true } as const;
type Policy = (occurrence: ScheduledOccurrence, plan: Extract<JobDecision, { type: "managed" }>, signal?: AbortSignal) => Promise<JobDecision>;

async function fixture(t: TestContext, policy: Policy = async (_occurrence, plan) => plan, onRun?: () => void) {
  const directory = await mkdtemp(join(tmpdir(), "coding-jobs-")), clock = new FakeClock();
  const lookups: string[] = [], runs: ScheduledOccurrence[] = [], plannedJobs: ScheduledOccurrence[] = [];
  async function open() {
    const registry = createRegistry(), app = await openCoding(directory, clock, undefined, registry);
    const scheduler = new BackgroundScheduler(app.session, registry, app.tasks, {
      plan: async (cadence, after, now) => planned(cadence, after, now),
      refreshSources: async () => {}, triageSources: async () => {}, collectResources: async () => {}, indexHistory: async () => {},
      async codingJob(occurrence, signal) {
        plannedJobs.push(occurrence);
        const input = request(occurrence.id, "base"); input.cause.origin = "job";
        return policy(occurrence, { type: "managed", request: input, authority: app.authority, change, stillPermitted: () => true }, signal);
      },
      async jobActor(candidate) { lookups.push(candidate.id); return undefined; },
      async runJob(occurrence) { runs.push(occurrence); onRun?.(); },
    });
    const due = async () => {
      app.session.resume();
      await pump(async () => (await scheduler.getJob(job.id)).schedules[0]?.next_at === START + DAY);
      clock.advance(DAY);
    };
    const receipts = async () => (await (await app.session.root(context)).entries({}, 100, undefined, context)).items.filter(JobRunReceiptEntry.is);
    return { ...app, scheduler, due, receipts };
  }
  let app = await open();
  async function close() {
    await app.close();
    assert.equal(app.faux.state.callCount, 0);
    assert.deepEqual(app.reports, []);
  }
  t.after(async () => { try { await close(); } finally { await rm(directory, { recursive: true, force: true }); } });
  async function reopen() { await close(); app = await open(); return app; }
  const pending = await beginCodingDrain(app.tasks, app.authority, changeScopes(request("fixture", "base"), change));
  await completeCodingDrain(app.tasks, app.authority, pending, { token: pending.token, inventoryRef: "fixture-empty", observedAt: Date.now(), quiescent: true });
  await app.scheduler.syncJobs([job, other]);
  return { ...app, reopen, lookups, runs, plannedJobs };
}

test("two job causes and chat race for one lead; manual receipts survive replay and catalog removal", async t => {
  const app = await fixture(t);
  const [a, b, chat, retry] = await Promise.all([app.scheduler.runJob(run("a")), app.scheduler.runJob(run("b", other.id)),
    admitChange(app.tasks, app.authority, request("chat", "base"), change), app.scheduler.runJob(run("a"))]);
  assert.ok(chat.type === "created" || chat.type === "joined");
  assert.equal(a.task_id, chat.parentId); assert.equal(b.task_id, chat.parentId);
  assert.deepEqual(retry, a);
  assert.equal((await app.parent(a.task_id)).intake?.length, 3);
  assert.equal((await app.live()).length, 1);
  assert.deepEqual((await app.tasks.get(a.task_id)).pending, []);
  assert.equal((await app.scheduler.status()).pending, 0);
  await assert.rejects(app.scheduler.runJob(run("a", other.id)), /another selection/u);
  await app.scheduler.syncJobs([]);
  const again = await app.reopen();
  assert.deepEqual(await again.scheduler.runJob(run("a")), a);
  assert.deepEqual(await again.scheduler.runJob(run("b", other.id)), b);
  assert.equal((await again.receipts()).length, 2);
  assert.equal((await again.tasks.list()).length, 1);
  assert.deepEqual(app.lookups, []); assert.deepEqual(app.runs, []);
});

test("a managed manual admission stores its receipt with the new supervisor, never a queued actor", async t => {
  const app = await fixture(t);
  const commits: string[][] = [];
  const observer = app.session.observeCommits({ advance({ changes }) {
    commits.push(changes.map(item => item.type === "submission" ? item.value.requestId ?? "" : item.type === "task" ? item.value.kind : item.type));
  }, end() {} });
  const receipt = await app.scheduler.runJob(run("owner"));
  observer.detach();
  assert.ok(commits.some(commit => commit.includes("job-run:owner") && commit.includes("agent.coding.reconcile")));
  assert.equal((await app.parent(receipt.task_id)).cause.requestId, "manual:owner");
  assert.equal((await app.scheduler.getJob(job.id)).task_id, undefined);
  const saved = await app.session.commit(tx => tx.submissionByRequest(ROOT_CONVERSATION_ID, "job-run:owner"), context);
  assert.ok(saved?.type === "write" && saved.status === "done");
  assert.deepEqual((await app.session.commit(tx => tx.entry(JobRunReceiptEntry, saved.entry), context))?.data, receipt);
  assert.deepEqual(app.lookups, []); assert.deepEqual(app.runs, []);
});

test("held, obsolete and paused occurrences leave no receipt or native fallback, even after policy changes", async t => {
  let changed = false;
  const app = await fixture(t, async (occurrence, plan) => {
    if (changed) return native;
    if (occurrence.id === "manual:held") return { type: "held" };
    if (occurrence.id === "manual:obsolete") return { ...plan, change: { ...change, state: "merged" } };
    return plan;
  });
  const owner = await app.scheduler.runJob(run("lead"));
  const lane = { coordinator: "fixture", lane: "owner", epoch: "7" };
  await controlCoding(app.tasks, { authority: app.authority, current: () => ({ ...lane, principal: "fixture-owner", isolation: "private", destination: "1" }),
    admissionGrant: () => "private-grant" }, { ...lane, parentId: owner.task_id, requestId: "pause", expectedRevision: 1,
    expectedActivation: 1, expectedControlVersion: 0, action: "pause" });
  const held = [run("held"), run("obsolete"), run("paused")];
  for (const command of held) await assert.rejects(app.scheduler.runJob(command), TaskError);
  changed = true;
  const again = await app.reopen();
  for (const command of held) await assert.rejects(again.scheduler.runJob(command), TaskError);
  assert.deepEqual(await again.scheduler.runJob(run("lead")), owner);
  assert.equal((await again.receipts()).length, 1);
  assert.equal((await again.parent(owner.task_id)).intake?.length, 1);
  assert.deepEqual(app.lookups, []); assert.deepEqual(app.runs, []);
});

test("a sidechat job cannot open a Main lead and a Main job cannot open a sidechat lead", async t => {
  const app = await fixture(t, async (occurrence, plan) => occurrence.job.id === other.id ? plan
    : { ...plan, request: { ...plan.request, destination: "27" } });
  await app.scheduler.syncJobs([job, { ...other, delivery_sidechat: "private" }]);
  await assert.rejects(app.scheduler.runJob(run("private", other.id)), TaskError);
  await assert.rejects(app.scheduler.runJob(run("foreign")), TaskError);
  assert.deepEqual(await app.receipts(), []); assert.deepEqual(await app.tasks.list(), []);
  assert.deepEqual(app.lookups, []); assert.deepEqual(app.runs, []);
});

test("the admission commit fences a changed revision, same-revision content, schedule, cause and stale authority", async t => {
  const app = await fixture(t, async (occurrence, plan) => {
    const saved = occurrence.job;
    if (occurrence.id === "manual:revision") await app.scheduler.syncJobs([{ ...saved, revision: "two" }]);
    if (occurrence.id === "manual:content") await app.scheduler.syncJobs([{ ...saved, prompt: "Changed" }]);
    if (occurrence.id === "manual:schedule") await app.scheduler.syncJobs([{ ...saved, schedules: saved.schedules.map(item => ({ ...item, focus: "Changed" })) }]);
    if (occurrence.id === "manual:cause") return { ...plan, request: request("unrelated", "base") };
    if (occurrence.id === "manual:expired") return { ...plan, stillPermitted: () => false };
    return plan;
  });
  for (const id of ["revision", "content", "schedule", "cause", "expired"]) await assert.rejects(app.scheduler.runJob(run(id)), TaskError);
  assert.deepEqual(await app.receipts(), []); assert.deepEqual(await app.tasks.list(), []);
  assert.deepEqual(app.lookups, []); assert.deepEqual(app.runs, []);
});

test("revoking authority before commit rolls back both the lead and the manual receipt", async t => {
  let current = true;
  const app = await fixture(t, async (_occurrence, plan) => ({ ...plan, stillPermitted() {
    const granted = current; current = false; return granted;
  } }));
  await assert.rejects(app.scheduler.runJob(run("revoked")), TaskError);
  assert.deepEqual(await app.receipts(), []); assert.deepEqual(await app.tasks.list(), []);
  assert.deepEqual(await app.live(), []); assert.deepEqual(app.lookups, []); assert.deepEqual(app.runs, []);
});

test("an old pending input on a reused actor cannot become a fresh managed run", async t => {
  const app = await fixture(t);
  const actor = await app.tasks.create({ title: job.title, outcome: job.prompt, job_id: job.id });
  await app.tasks.enqueueScheduled(actor.id, job.prompt, { id: "manual:old", job, schedule_id: "daily", scheduled_at: START });
  await assert.rejects(app.scheduler.runJob(run("old")), TaskError);
  assert.deepEqual(await app.live(), []); assert.deepEqual(await app.receipts(), []);
  assert.equal((await app.tasks.get(actor.id)).pending.length, 1);
  assert.deepEqual(app.lookups, []); assert.deepEqual(app.runs, []);
});

test("a due occurrence resumes after interruption, joins an existing lead and stays settled on reopen", async t => {
  let arrive = () => {};
  const arrived = new Promise<void>(resolve => { arrive = resolve; });
  let interrupted = true;
  const app = await fixture(t, async (occurrence, plan, signal) => {
    if (signal && interrupted) {
      arrive();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    return { ...plan, change: { ...change, evidenceId: occurrence.id } };
  });
  await app.scheduler.syncJobs([job]);
  const lead = await app.scheduler.runJob(run("before"));
  await app.due(); await arrived;
  interrupted = false;
  const again = await app.reopen(); again.session.resume();
  await pump(async () => (await again.scheduler.status()).pending === 0);
  const last = (await again.scheduler.getJob(job.id)).last_run;
  assert.equal(last?.scheduled_at, START + DAY); assert.equal(last?.task_id, lead.task_id);
  assert.equal(last?.state.status, "completed");
  assert.equal((await again.parent(lead.task_id)).intake?.length, 2);
  assert.equal(app.plannedJobs.length, 3); assert.deepEqual(app.plannedJobs[1], app.plannedJobs[2]);
  const final = await app.reopen(); final.session.resume();
  assert.equal((await final.scheduler.getJob(job.id)).schedules[0]?.next_at, START + 2 * DAY);
  assert.equal((await final.live()).length, 1); assert.equal((await final.tasks.list()).length, 1);
  assert.deepEqual(app.lookups, []); assert.deepEqual(app.runs, []);
});

test("a due job edited during planning is held; the next occurrence uses the new revision", async t => {
  const app = await fixture(t, async (occurrence, plan) => {
    if (occurrence.job.revision === "one") await app.scheduler.syncJobs([exampleJob("two")]);
    return plan;
  });
  await app.scheduler.syncJobs([job]);
  await app.due();
  await pump(async () => (await app.scheduler.getJob(job.id)).last_run?.state.status === "failed");
  assert.deepEqual(await app.tasks.list(), []);
  app.clock.advance(DAY);
  await pump(async () => (await app.scheduler.getJob(job.id)).last_run?.state.status === "completed");
  assert.equal((await app.scheduler.getJob(job.id)).last_run?.revision, "two");
  assert.equal((await app.live()).length, 1);
  assert.deepEqual(app.lookups, []); assert.deepEqual(app.runs, []);
});

test("a native actor memo cannot become a managed run on retry after reopen", async t => {
  let managed = false;
  const app = await fixture(t, async (_occurrence, plan) => managed ? plan : native, () => { throw new Error("Interrupted native run"); });
  await app.scheduler.syncJobs([job]);
  await app.due();
  await pump(async () => (await app.scheduler.getJob(job.id)).last_run?.state.status === "retrying");
  const original = (await app.scheduler.getJob(job.id)).last_run; assert.ok(original?.task_id);
  managed = true;
  const next = await app.reopen(); next.session.resume(); next.clock.advance(60_000);
  await pump(async () => (await next.scheduler.getJob(job.id)).last_run?.state.status === "failed");
  assert.equal((await next.scheduler.getJob(job.id)).last_run?.task_id, original.task_id);
  assert.equal(app.runs.length, 1); assert.deepEqual(app.lookups, [job.id]);
  assert.deepEqual(await next.live(), []);
});

test("manual work already linked to a native receipt cannot create a managed lead on recovery", async t => {
  const app = await fixture(t, async (_occurrence, plan, signal) => signal ? plan : native);
  const original = await app.scheduler.runJob(run("native"));
  await pump(async () => (await app.scheduler.getJob(job.id)).last_run?.state.status === "failed");
  assert.deepEqual(await app.scheduler.runJob(run("native")), original);
  assert.deepEqual(await app.live(), []); assert.deepEqual(app.runs, []);
  assert.deepEqual(app.lookups, [job.id]);
});

test("a replaced timer cannot replay a held occurrence as native after clock rollback", async t => {
  let changed = false;
  const app = await fixture(t, async () => changed ? native : { type: "held" });
  await app.scheduler.syncJobs([job]);
  await app.due();
  await pump(async () => (await app.scheduler.getJob(job.id)).last_run?.state.status === "failed");
  await app.scheduler.syncJobs([]);
  changed = true; app.clock.advance(-DAY);
  await app.scheduler.syncJobs([exampleJob("new", "A new prompt")]);
  await app.due();
  await pump(async () => (await app.scheduler.getJob(job.id)).schedules[0]?.next_at === START + 2 * DAY && (await app.scheduler.status()).pending === 0);
  assert.deepEqual(app.lookups, []); assert.equal(app.runs.length, 0);
  app.clock.advance(DAY);
  await pump(async () => app.runs.length === 1);
  assert.equal(app.runs[0]?.scheduled_at, START + 2 * DAY);
});

test("cancelling a pending resolution cannot admit either actor or strand the next due occurrence", async t => {
  const app = await fixture(t, async (occurrence, plan, signal) => {
    if (signal && occurrence.scheduled_at === START + DAY) {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    return plan;
  });
  await app.scheduler.syncJobs([job]);
  await app.due(); await pump(() => app.plannedJobs.length === 1);
  const work = (await app.session.inspect(context)).tasks.find(item => item.record.kind === "agent.background" && item.state.kind === "running");
  assert.ok(work);
  await app.session.abortTask(work.record.id, context);
  await pump(async () => (await app.scheduler.getJob(job.id)).last_run?.state.status === "stopped");
  assert.deepEqual(await app.tasks.list(), []);
  app.clock.advance(DAY);
  await pump(async () => (await app.live()).length === 1);
  assert.deepEqual(app.lookups, []); assert.deepEqual(app.runs, []);
});

test("a legacy occurrence task is never adopted as new managed work; unrelated jobs still select their actor", async t => {
  const app = await fixture(t, async (occurrence, plan) => {
    if (occurrence.job.id === other.id) return native;
    await app.tasks.create({ id: scheduledTaskId(occurrence.id), title: job.title, outcome: job.prompt, job_id: job.id });
    return plan;
  });
  const receipt = await app.scheduler.runJob(run("ordinary", other.id));
  await pump(async () => app.runs.length === 1 && (await app.scheduler.status()).pending === 0);
  assert.deepEqual(await app.scheduler.runJob(run("ordinary", other.id)), receipt);
  await app.due();
  await pump(async () => (await app.scheduler.getJob(job.id)).last_run?.state.status === "failed" && (await app.scheduler.status()).pending === 0);
  assert.deepEqual(app.lookups, [other.id]); assert.deepEqual(app.runs.map(item => item.job.id), [other.id, other.id]);
  assert.deepEqual(await app.live(), []);
});
