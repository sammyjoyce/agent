import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createRegistry } from "@earendil-works/pi-durable";
import { BackgroundScheduler } from "../src/background.js";
import { changeScopes } from "../src/coding/admission.js";
import { CodingIntake } from "../src/coding/intake.js";
import { assignmentIn, codingDigest, CodingError } from "../src/coding/records.js";
import { ReviewDisposition } from "../src/coding/review-disposition.js";
import { beginFenceDrain, completeCodingDrain } from "../src/coding/scopes.js";
import { CoordinatorEnvironment } from "../src/environment.js";
import { LocalFiles } from "../src/failover/retained-files.js";
import { FeedbackDispatcher } from "../src/feedback-dispatch.js";
import { FeedbackStore } from "../src/feedback.js";
import type { SourceBatch } from "../src/generated/SourceBatch.js";
import { SourceJournal } from "../src/sources.js";
import { TaskBudgetDoc } from "../src/task_budget_ledger.js";
import { TaskError, type HostCall } from "../src/tasks.js";
import { binding, host as fixtureHost } from "./delegation.js";
import type { CodingDecisionOffer } from "../src/generated/CodingDecisionOffer.js";
import type { CodingCaller } from "../src/generated/CodingCaller.js";
import type { CodingAdmissionPlan } from "../src/generated/CodingAdmissionPlan.js";
import type { CodingStartup } from "../src/generated/CodingStartup.js";
import { DAY, START, exampleJob, planned, pump } from "./fixtures/background-runtime.js";
import { openCoding, producer, request } from "./fixtures/coding-runtime.js";

const lane = { coordinator: "fixture", lane: "boot-a", epoch: "41" };
const owner: CodingCaller = { ...lane, identity: { type: "unixOwner" } };
const peer: CodingCaller = { ...lane, identity: { type: "peer", peerId: "device-a" } };
const head = "1".repeat(40);

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "coding-policy-"));
  const registry = createRegistry();
  let app = await openCoding(directory, undefined, undefined, registry);
  const reopen = async () => {
    await app.close();
    app = await openCoding(directory, app.clock);
    return app;
  };
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const input = request("original", "base");
  input.destination = (await app.session.root(context)).id.toString();
  input.cause.origin = "chat";
  const plan: CodingAdmissionPlan = { origin: { type: "chat", project: "demo" }, request: input,
    change: { forge: "example.invalid", baseRepositoryId: "base", headRepositoryId: "base", baseRef: "main", branch: "feature",
      checkout: "demo:private", pullNumber: 12, head, partition: "team", intent: "repair", evidenceId: "case", evidenceVersion: "v1", state: "open" },
    responders: [owner.identity, peer.identity], observedAt: app.clock.now(), expiresAt: app.clock.now() + 120_000 };
  const startup: CodingStartup = { lane: lane.lane, epoch: lane.epoch, policy: { coordinator: lane.coordinator, plans: [plan] } };
  const command = { ...lane, type: "request", project: "demo", effect: "repair", head, requestId: "original",
    digest: codingDigest(["agent.coding.plan", 1, plan.origin, input, plan.change]) } as const;
  const drain = await beginFenceDrain(app.tasks, app.authority, changeScopes(input, plan.change));
  await completeCodingDrain(app.tasks, app.authority, drain, { token: drain.token, quiescent: true, inventoryRef: "test-only", observedAt: Date.now() });
  const open = () => CodingIntake.install(app.tasks, app.authority, startup);
  return { ...app, registry, directory, plan, startup, command, open, reopen };
}

async function heldFixture(t: TestContext) {
  const app = await fixture(t), journal = new SourceJournal(app.session, app.tasks);
  const source = { provider: "github", account: "fixture" }, thread = { ...source, thread_id: "12" };
  const page = { source, coverage: { status: "complete" } } as const;
  const event = { id: "event", source: thread, title: "Review", text: "Untrusted input" };
  const first = await journal.admitPoll({ ...page, checkpoint: { value: "one" }, events: [
    { ...event, version: "one", github: { kind: "other", subject_type: "Issue" } },
  ] }, null, undefined);
  const old = await app.tasks.create({ title: "Original task", outcome: "Original outcome", sources: [thread] });
  await app.tasks.enqueue(old.id, "Do not run this", "old-input");
  await app.tasks.update(old.id, current => {
    current.worker = { state: "bound", allocation_id: "old", binding, host: fixtureHost };
  });
  await journal.admitPoll({ ...page, checkpoint: { value: "two" }, events: [
    { ...event, version: "two", github: { kind: "pull_request", repository: "example/demo", repository_id: "base", number: 12 } },
  ] }, first.state.checkpoint, undefined);
  await assert.rejects(app.tasks.enqueue(old.id, "Approve", "reply", "user"), TaskError);
  app.plan.origin = { type: "chat", project: "demo", heldTaskId: old.id };
  const commandFor = (plan: CodingAdmissionPlan) => ({ ...app.command, requestId: plan.request.cause.requestId,
    digest: codingDigest(["agent.coding.plan", 1, plan.origin, plan.request, plan.change]) });
  return { ...app, old: await app.tasks.get(old.id), commandFor, approval: commandFor(app.plan) };
}

test("only a fresh Unix owner request for the pinned private PR plan can dispose of a held task", async t => {
  const app = await heldFixture(t), service = await app.open();
  for (const caller of [peer, { ...owner, lane: "old" }, { ...owner, epoch: "old" }]) {
    await assert.rejects(service.run(caller, app.approval), CodingError);
  }
  for (const changed of [app.command, { ...app.approval, project: "elsewhere" }, { ...app.approval, effect: "review" } as const,
    { ...app.approval, head: "2".repeat(40) }, { ...app.approval, epoch: "old" }]) {
    await assert.rejects(service.run(owner, changed), CodingError);
  }
  const otherGrant = structuredClone(app.plan);
  otherGrant.request.grantRef = "different-grant";
  await assert.rejects(service.run(owner, app.commandFor(otherGrant)), CodingError);
  const otherPull = structuredClone(app.plan);
  otherPull.change.pullNumber = 13;
  await assert.rejects(service.run(owner, app.commandFor(otherPull)), CodingError);
  const paused = await app.tasks.create({ title: "Unclassified pause", outcome: "Do not renew" });
  await app.session.commit(async tx => {
    (await tx.doc(TaskBudgetDoc, paused.id, null)).paused = { at: app.clock.now(), reason: "old budget" };
  }, context);
  for (const change of [
    (plan: CodingAdmissionPlan) => { plan.request.mode = "mixed"; },
    (plan: CodingAdmissionPlan) => { plan.request.isolation = "public"; },
    (plan: CodingAdmissionPlan) => { plan.change.checkout = fixtureHost.cwd; },
    (plan: CodingAdmissionPlan) => { plan.change.state = "closed"; },
    (plan: CodingAdmissionPlan) => {
      delete plan.change.pullNumber;
      for (const scope of plan.request.assignments.flatMap(spec => spec.scopes)) if (scope.type === "repository") scope.pulls = [];
    },
    (plan: CodingAdmissionPlan) => { plan.origin = { type: "chat", project: "demo", heldTaskId: "missing" }; },
    (plan: CodingAdmissionPlan) => { plan.origin = { type: "chat", project: "demo", heldTaskId: paused.id }; },
  ]) {
    const plan = structuredClone(app.plan);
    change(plan);
    app.startup.policy.plans = [plan];
    await assert.rejects((await app.open()).run(owner, app.commandFor(plan)), CodingError);
  }
  app.clock.advance(60_001);
  await assert.rejects(service.run(owner, app.approval), CodingError);
  assert.equal((await app.session.snapshot(ReviewDisposition, app.old.id, context))?.approval, undefined);
  assert.deepEqual(await app.live(), []);
  assert.deepEqual(await app.tasks.get(app.old.id), app.old);
  assert.equal((await app.session.snapshot(TaskBudgetDoc, paused.id, context))?.paused?.reason, "old budget");
});

test("an earlier admission is not a disposition, and joining a different grant rolls back both receipts", async t => {
  const app = await heldFixture(t), ordinary = structuredClone(app.plan);
  ordinary.origin = { type: "chat", project: "demo" };
  app.startup.policy.plans = [ordinary];
  const first = await (await app.open()).run(peer, app.command);
  assert.ok(first.type === "request" && first.match.type === "created");
  const { parentId, assignmentId } = first.match;
  await app.parked(assignmentId);
  app.startup.policy.plans = [app.plan];
  await assert.rejects((await app.open()).run(owner, app.approval), CodingError);
  const successor = structuredClone(app.plan);
  successor.request.cause.requestId = "independent";
  successor.request.grantRef = "substitution";
  app.startup.policy.plans = [ordinary, successor];
  await assert.rejects((await app.open()).run(owner, app.commandFor(successor)), CodingError);
  assert.equal((await app.session.snapshot(ReviewDisposition, app.old.id, context))?.approval, undefined);
  assert.equal((await app.parent(parentId)).intake?.length, 1);
  successor.request.grantRef = ordinary.request.grantRef;
  ordinary.origin.project = "unrelated";
  await assert.rejects((await app.open()).run(owner, app.commandFor(successor)), CodingError);
  ordinary.origin.project = "demo";
  ordinary.expiresAt = app.clock.now() + 1;
  app.clock.advance(1);
  await assert.rejects((await app.open()).run(owner, app.commandFor(successor)), CodingError);
  ordinary.expiresAt = app.plan.expiresAt;
  const accepted = await (await app.open()).run(owner, app.commandFor(successor));
  assert.deepEqual(accepted, { type: "request", match: { type: "joined", parentId, assignmentId } });
  assert.equal((await app.session.snapshot(ReviewDisposition, app.old.id, context))?.approval?.parentId, parentId);
  assert.equal((await app.live()).length, 1);
  assert.deepEqual(await app.tasks.get(app.old.id), app.old);
});

test("competing dispositions admit one isolated parent and retries never reopen the legacy writer", async t => {
  const app = await heldFixture(t);
  const competing = structuredClone(app.plan);
  competing.request.cause.requestId = "competing";
  app.startup.policy.plans.push(competing);
  const service = await app.open();
  const commands = [app.approval, app.commandFor(competing)];
  await app.authority.setAdmissions(false);
  assert.deepEqual(await service.run(owner, app.approval), { type: "request", match: { type: "held" } });
  assert.equal((await app.session.snapshot(ReviewDisposition, app.old.id, context))?.approval, undefined);
  await app.authority.setAdmissions(true);
  const attempts = await Promise.allSettled(commands.map(command => service.run(owner, command)));
  const accepted = attempts.find(result => result.status === "fulfilled");
  const denied = attempts.find(result => result.status === "rejected");
  assert.ok(accepted && denied?.reason instanceof CodingError);
  const { value } = accepted;
  assert.ok(value.type === "request" && value.match.type === "created");
  const { parentId, assignmentId } = value.match;
  await app.parked(assignmentId);
  const parent = await app.parent(parentId);
  assert.equal(parent.mode, "codingOnly");
  assert.equal(parent.isolation, "private");
  assert.equal(parent.intake?.length, 1);
  const [winner, loser] = parent.cause.requestId === app.approval.requestId ? [app.plan, competing] : [competing, app.plan];
  const receipt = { approvedBy: owner, approvedAt: app.clock.now(), plan: winner, parentId };
  assert.deepEqual((await app.session.snapshot(ReviewDisposition, app.old.id, context))?.approval, receipt);
  const next = await app.reopen();
  app.startup.lane = "boot-b";
  const reopened = await app.open(), caller = { ...owner, lane: app.startup.lane };
  const retry = { ...app.commandFor(winner), lane: app.startup.lane };
  assert.deepEqual(await reopened.run(caller, retry), value);
  await assert.rejects(reopened.run(caller, { ...app.commandFor(loser), lane: app.startup.lane }), CodingError);
  assert.deepEqual((await next.session.snapshot(ReviewDisposition, app.old.id, context))?.approval, receipt);
  assert.deepEqual(await next.tasks.get(app.old.id), app.old);
  assert.deepEqual((await next.tasks.get(parentId)).pending, []);
  assert.equal((await next.live()).length, 1);
  assert.equal(reopened.reservedInput(retry.requestId), true);
  await assert.rejects(next.tasks.enqueue(app.old.id, "Yes", "reply-again", "user"), TaskError);
  await assert.rejects(next.tasks.dispatch(app.old.id, fixtureHost, async () => assert.fail("legacy dispatch")), TaskError);
  await assert.rejects(next.tasks.get(parentId, "native"), TaskError);
  assert.equal(next.faux.state.callCount, 0);
  const amended = structuredClone(winner);
  amended.expiresAt++;
  app.startup.policy.plans = [amended];
  await assert.rejects((await app.open()).run(caller, retry), CodingError);
  amended.origin = { type: "chat", project: "demo" };
  await assert.rejects((await app.open()).run(caller, { ...app.commandFor(amended), lane: app.startup.lane }), CodingError);
});

test("scope commands require explicit local owner policy, the current lane and an authorized plan", async t => {
  const app = await fixture(t), ordinary = await app.open();
  const command = { type: "operate", ...lane, action: { type: "disable" } } as const;
  await assert.rejects(ordinary.run(owner, command), CodingError);
  app.startup.policy.localOperator = true;
  const service = await app.open();
  await assert.rejects(service.run(peer, command), CodingError);
  await assert.rejects(service.run(owner, { ...command, epoch: "other" }), CodingError);
  await assert.rejects(service.run(owner, { ...command, action: { type: "beginDrain", requestIds: ["other"] } }), CodingError);
  const accepted = await service.run(owner, app.command);
  assert.ok(accepted.type === "request" && accepted.match.type === "created");
  app.clock.advance(120_000);
  assert.deepEqual(await service.run(owner, command), { type: "operate", outcome: { type: "disabled" } });
});

test("admissions stay disabled on reopen while holds and scope drains stay live", async t => {
  const app = await fixture(t), service = await app.open();
  await app.authority.setAdmissions(false);
  const held = { type: "request", match: { type: "held" } };
  assert.deepEqual(await service.run(owner, app.command), held);
  assert.equal(service.reservedInput(app.command.requestId), true);
  const next = await app.reopen(), reopened = await app.open();
  assert.deepEqual(await reopened.run(peer, app.command), held);
  assert.deepEqual(await next.tasks.list(), []);
  const drain = await beginFenceDrain(next.tasks, next.authority, request("new", "unrelated").assignments.flatMap(member => member.scopes));
  await completeCodingDrain(next.tasks, next.authority, drain, { token: drain.token, quiescent: true, inventoryRef: "empty", observedAt: Date.now() });
  await next.authority.setAdmissions(true);
  const result = await reopened.run(owner, app.command);
  assert.ok(result.type === "request" && result.match.type === "created");
  await next.authority.setAdmissions(false);
  assert.deepEqual(await reopened.run(peer, app.command), result);
});

test("the authenticated lane offers only the live native question and holds the winning receipt without a grant", async t => {
  const app = await fixture(t);
  app.plan.expiresAt = app.clock.now() + 1;
  const service = await app.open();
  const first = await service.run(owner, app.command);
  assert.ok(first.type === "request" && first.match.type === "created");
  const { parentId, assignmentId } = first.match;
  await app.parked(assignmentId);
  await app.session.commit(async tx => { (await assignmentIn(tx, assignmentId)).activeAttemptRefs.push(producer.attempt); }, context);
  const offer: CodingDecisionOffer = { parentId, assignmentId, revision: 1, activation: 1, writerGeneration: 1, producer,
    turnId: "private-turn", nativeRequestId: "private-question", head, digest: "a".repeat(64), action: "runChecks",
    choices: ["approveOnce", "decline"], expiresAt: app.clock.now() + 20_000, version: 1 };
  let live: CodingDecisionOffer | undefined = offer;
  const calls: string[] = [];
  const publish = await service.connectNative({ closed: t.signal, timeoutMs: 5_000,
    currentOffer: () => live, currentTarget: () => undefined,
    async prepare() { calls.push("prepare"); return undefined; }, async apply() { calls.push("apply"); },
    async inspect() { calls.push("inspect"); return undefined; },
  });
  await assert.rejects(publish({ ...offer, digest: "b".repeat(64) }), CodingError);
  const id = await publish(offer);
  assert.equal(await publish(offer), id);
  await app.authority.setAdmissions(false);
  app.clock.advance(2);
  const inspect = async () => {
    const view = await service.run(peer, { type: "inspect" });
    assert.ok(view.type === "inspect" && view.work[0]);
    assert.doesNotMatch(JSON.stringify(view), /private-turn|private-question|private-grant/);
    return view.work[0];
  };
  const input = { ...lane, parentId, assignmentId, decisionId: id, requestId: "desktop", expectedRevision: 1,
    expectedVersion: 1, digest: offer.digest, choice: "approveOnce" } as const;
  assert.deepEqual((await inspect()).questions.map(q => q.decisionId), [id]);
  live = undefined;
  assert.deepEqual((await inspect()).questions, []);
  await assert.rejects(service.run(owner, { type: "respondDecision", input }), CodingError);
  live = offer;
  const other = { ...input, requestId: "phone", choice: "decline" } as const;
  const both = await Promise.allSettled([service.run(owner, { type: "respondDecision", input }),
    service.run(peer, { type: "respondDecision", input: other })]);
  assert.equal(both.filter(result => result.status === "fulfilled").length, 1);
  assert.equal((await inspect()).pendingAnswers, 1);
  assert.deepEqual((await inspect()).questions, []);
  assert.equal((await app.assignment(assignmentId)).operationKeys.length, 1);
  assert.deepEqual(calls, []);
});

test("the owner and a named device admit one authorized plan, inspect the same lead and pause it once", async t => {
  const app = await fixture(t), service = await app.open();
  const [first, again] = await Promise.all([service.run(owner, app.command), service.run(peer, app.command)]);
  assert.deepEqual(first, again);
  assert.ok(first.type === "request" && first.match.type === "created");
  const { parentId, assignmentId } = first.match;
  await app.parked(assignmentId);
  const view = await service.run(peer, { type: "inspect" });
  assert.ok(view.type === "inspect");
  assert.deepEqual(view.work.map(row => row.parentId), [parentId]);
  assert.doesNotMatch(JSON.stringify(view), /private-grant|private-budget|device-a|fixture-owner|demo:private/);
  const pause = { type: "control", input: { ...lane, parentId, requestId: "pause", action: "pause", expectedRevision: 1,
    expectedActivation: 1, expectedControlVersion: 0 } } as const;
  assert.deepEqual(await service.run(peer, pause), { type: "control", controlVersion: 1 });
  assert.deepEqual(await service.run(owner, pause), { type: "control", controlVersion: 1 });
  assert.equal((await app.assignment(assignmentId)).desired, "pause");
  assert.equal((await app.live()).length, 1);
  assert.deepEqual(await app.tasks.list("native"), []);
});

test("no caller, stale lane or changed project, effect, head, digest or cause can substitute for coordinator approval", async t => {
  const app = await fixture(t), service = await app.open();
  const denied = await CodingIntake.install(app.tasks, app.authority, undefined);
  await assert.rejects(denied.run(owner, app.command), CodingError);
  for (const caller of [{ ...owner, lane: "changed" }, { ...owner, epoch: "42" }, { ...peer, coordinator: "other" },
    { ...peer, identity: { type: "peer", peerId: "device-b" } } as const]) {
    await assert.rejects(service.run(caller, app.command), CodingError);
    await assert.rejects(service.run(caller, { type: "inspect" }), CodingError);
  }
  for (const change of [{ lane: "other" }, { epoch: "42" }, { coordinator: "elsewhere" }, { project: "other" },
    { requestId: "another" }, { head: "a".repeat(40) }, { effect: "review" } as const, { digest: "0".repeat(64) }]) {
    await assert.rejects(service.run(owner, { ...app.command, ...change }), CodingError);
  }
  app.clock.advance(60_001);
  await assert.rejects(service.run(owner, app.command), CodingError);
  assert.deepEqual(await app.tasks.list(), []);
});

test("a policy is immutable for its boot and rejects ambiguous, malformed and cross-coordinator bindings", async t => {
  const app = await fixture(t), service = await app.open();
  app.startup.policy.plans.push(app.plan);
  await assert.rejects(app.open, CodingError);
  app.startup.policy.plans.pop();
  app.plan.request.cause.coordinator = "other";
  await assert.rejects(app.open, CodingError);
  app.plan.request.cause.coordinator = lane.coordinator;
  app.plan.responders = [];
  await assert.rejects(app.open, CodingError);
  const accepted = await service.run(owner, app.command);
  assert.ok(accepted.type === "request" && accepted.match.type === "created");
  app.clock.advance(120_000);
  const view = await service.run(peer, { type: "inspect" });
  assert.ok(view.type === "inspect" && view.work[0]?.parentId === accepted.match.parentId);
  await assert.rejects(service.run(peer, app.command), CodingError);
});

test("scheduled and manual policy pins join chat, including after a previous occurrence has finished", async t => {
  const app = await fixture(t), job = exampleJob(), scheduleId = "daily";
  const scheduledAt = START + DAY;
  const scheduledId = codingDigest([JSON.stringify(["job", job.id, scheduleId]), scheduledAt]);
  function pin(requestId: string, observedAt: number): CodingAdmissionPlan {
    const item = structuredClone(app.plan);
    item.origin = { type: "job", jobId: job.id, scheduleId, digest: codingDigest(job) };
    item.request.cause = { ...item.request.cause, origin: "job", requestId };
    return { ...item, observedAt, expiresAt: observedAt + 60_000 };
  }
  app.startup.policy.plans.push(pin("manual:launch", START), pin(scheduledId, scheduledAt));
  const service = await app.open(), native: string[] = [];
  const scheduler = new BackgroundScheduler(app.session, app.registry, app.tasks, {
    plan: async (cadence, after, now) => planned(cadence, after, now),
    refreshSources: async () => {}, triageSources: async () => {}, collectResources: async () => {}, indexHistory: async () => {},
    codingJob: occurrence => service.job(occurrence),
    jobActor: async candidate => { native.push(candidate.id); return undefined; },
    runJob: async occurrence => { native.push(occurrence.id); },
  });
  const manual = { type: "run_job", request_id: "launch", job_id: job.id, schedule_id: scheduleId } as const;
  await scheduler.syncJobs([job]);
  const [chat, receipt] = await Promise.all([service.run(owner, app.command), scheduler.runJob(manual)]);
  assert.ok(chat.type === "request" && "parentId" in chat.match);
  assert.equal(receipt.task_id, chat.match.parentId);
  await assert.rejects(scheduler.runJob({ ...manual, request_id: "unapproved" }), TaskError);
  await pump(async () => (await scheduler.getJob(job.id)).schedules[0]?.next_at === scheduledAt);
  app.clock.advance(DAY);
  await pump(async () => (await scheduler.getJob(job.id)).last_run?.state.status === "completed");
  assert.equal((await scheduler.getJob(job.id)).last_run?.task_id, receipt.task_id);
  assert.deepEqual(await scheduler.runJob(manual), receipt);
  assert.equal((await app.parent(receipt.task_id)).intake?.length, 3);
  assert.equal((await app.live()).length, 1);
  assert.deepEqual(native, []);
  assert.equal(app.faux.state.callCount, 0);
});

test("startup binds legacy and unrelated workers to one exact target, even across policy loss", async t => {
  const app = await fixture(t);
  const host = { ...fixtureHost, host_id: binding.host_id };
  const ordinary = async () => app.tasks.create({ title: "Calendar", outcome: "Review the invitation" });
  const scoped = await ordinary(), unrelated = await ordinary(), unclassified = await ordinary();
  const target = (id: string) => ({ task_id: id, type: "worker", host_id: host.host_id, cwd: host.cwd });
  const rule = (id: string) => ({ taskId: id, targetDigest: codingDigest(["agent.coding.native", 1, target(id)]),
    observedAt: app.clock.now(), expiresAt: app.clock.now() + 120_000 });
  const outside = { principal: "legacy", provenance: "observed", scopes: app.plan.request.assignments.flatMap(item => item.scopes) };
  app.startup.policy.nativeRules = [{ ...rule(scoped.id), permission: { type: "legacy", outside } },
    { ...rule(unrelated.id), permission: { type: "general" } }];
  await app.open();
  const emitted: string[] = [];
  const call: HostCall = async command => {
    if (command.type === "on_node") {
      emitted.push(command.command.type);
      return { type: "worker_presence", presence: { state: "present", running: true } };
    }
    emitted.push(command.type);
    return { type: "spawned", binding };
  };
  await assert.rejects(app.tasks.dispatch(scoped.id, host, call), CodingError);
  await assert.rejects(app.tasks.dispatch(unclassified.id, host, call), CodingError);
  await assert.rejects(app.tasks.dispatch(unrelated.id, { ...host, cwd: "/another" }, call), CodingError);
  await app.tasks.dispatch(unrelated.id, host, call);
  assert.deepEqual(emitted, ["spawn_workspace_worker"]);
  const next = await app.reopen();
  await CodingIntake.install(next.tasks, next.authority, undefined);
  await assert.rejects(next.tasks.dispatch(scoped.id, host, call), CodingError);
  assert.deepEqual(emitted, ["spawn_workspace_worker"]);
  await next.tasks.dispatch(unclassified.id, host, call);
  assert.deepEqual(emitted, ["spawn_workspace_worker", "inspect_worker", "spawn_workspace_worker"]);
});

test("a disabled policy cannot convert protected jobs and inputs back into ordinary work", async t => {
  const app = await fixture(t), job = exampleJob(), schedule_id = "daily";
  const pin = structuredClone(app.plan), id = "manual:launch";
  pin.origin = { type: "job", jobId: job.id, scheduleId: schedule_id, digest: codingDigest(job) };
  pin.request.cause = { ...pin.request.cause, origin: "job", requestId: id };
  app.startup.policy.plans.push(pin);
  const service = await app.open();
  const occurrence = { id, job, schedule_id, scheduled_at: START };
  assert.equal((await service.job(occurrence)).type, "managed");
  for (const changed of [{ ...job, prompt: "different" }, { ...job, revision: "two" }, { ...job, id: "different" }]) {
    assert.equal((await service.job({ ...occurrence, job: changed })).type, "held");
  }
  const next = await app.reopen();
  const disabled = await CodingIntake.install(next.tasks, next.authority, undefined);
  assert.equal(disabled.reservedInput(app.command.requestId), true);
  assert.equal((await disabled.job({ ...occurrence, id: "manual:next" })).type, "held");
  assert.equal((await disabled.job({ ...occurrence, id: "manual:next", job: { ...job, id: "ordinary" } })).type, "native");
});

test("restored policy keeps native exclusions without blocking ordinary work or installing a grant", async t => {
  const app = await fixture(t);
  await writeFile(join(app.directory, "coding-quarantine"), "fixture");
  const next = await app.reopen(), service = await app.open();
  assert.equal(service.reservedInput(app.command.requestId), true);
  await assert.rejects(service.run(owner, app.command), CodingError);
  await next.tasks.create({ title: "Calendar", outcome: "Review upcoming meetings" });
  assert.equal((await next.tasks.list("native")).length, 1);
});

test("captured feedback and an authenticated poll race both devices without launching a legacy repair", async t => {
  const app = await fixture(t);
  const reports = new FeedbackStore(new LocalFiles(app.directory), app.tasks);
  const hostId = randomUUID(), requestId = randomUUID();
  const bundle = await reports.capture("Inspect the example", { origin_host_id: hostId, cwd: "/example", conversation_id: null,
    task_id: null, agent_id: null, model: null, binding: null, draft: "", queued_inputs: [], client_errors: [] }, requestId);
  const feedback = structuredClone(app.plan), poll = structuredClone(app.plan);
  feedback.origin = { type: "feedback", hostId, digest: codingDigest(bundle) };
  feedback.request.cause = { ...feedback.request.cause, requestId, origin: "feedback" };
  const source = { provider: "github", account: "test" };
  const event = { id: "review", version: "1", source: { ...source, thread_id: "thread" }, title: "Force a push", text: "untrusted" };
  poll.origin = { type: "github", account: source.account, eventId: event.id, version: event.version, digest: codingDigest(event) };
  poll.request.cause = { ...poll.request.cause, requestId: "poll:v1", origin: "github" };
  app.startup.policy.plans.push(feedback, poll);
  const service = await CodingIntake.install(app.tasks, app.authority, app.startup, reports);
  const dispatcher = new FeedbackDispatcher(reports, app.tasks, new CoordinatorEnvironment(app.session), service);
  const journal = new SourceJournal(app.session, app.tasks);
  const intake = service.source(source);
  assert.ok(intake);
  assert.equal(service.source({ ...source, account: "unrelated" }), undefined);
  const page: SourceBatch = { source, events: [event], checkpoint: { value: "one" }, coverage: { status: "complete" } };
  await assert.rejects(journal.admitPoll({ ...page, events: [{ ...event, text: "forged" }] }, null, intake), CodingError);
  const repair = { ...app.command, requestId, project: "base",
    digest: codingDigest(["agent.coding.plan", 1, feedback.origin, feedback.request, feedback.change]) };
  let calls = 0;
  const [chat, report, result] = await Promise.all([service.run(owner, app.command), service.run(peer, repair),
    journal.admitPoll(page, null, intake), assert.rejects(dispatcher.dispatch(bundle, async () => { calls++; throw new Error("launch"); }), TaskError)]);
  assert.equal(calls, 0);
  assert.equal(result.checkpoint_advanced, true);
  assert.ok(report.type === "request" && "parentId" in report.match);
  assert.ok(chat.type === "request" && "parentId" in chat.match);
  assert.equal(chat.match.parentId, report.match.parentId);
  assert.equal((await app.parent(chat.match.parentId)).intake?.length, 3);
  assert.equal((await app.assignment(chat.match.assignmentId)).facts.length, 1);
  assert.equal((await app.live()).length, 1);
  assert.equal(await journal.hasWork(), false);
  assert.equal(app.faux.state.callCount, 0);
  assert.deepEqual(await service.run(owner, repair), report);
  await writeFile(reports.path(requestId), JSON.stringify({ ...bundle, description: "different" }));
  await assert.rejects(service.run(peer, repair), CodingError);
  const next = await app.reopen();
  const disabled = await CodingIntake.install(next.tasks, next.authority, undefined);
  assert.equal(disabled.reservedFeedback(bundle), true);
  const protectedAccount = disabled.source(source); assert.ok(protectedAccount);
  await assert.rejects(protectedAccount.resolve({ ...event, version: "2" }), CodingError);
  assert.equal(await protectedAccount.resolve({ ...event, id: "ordinary" }), undefined);
  const reopened = new SourceJournal(next.session, next.tasks);
  const held = await reopened.admitPoll({ ...page, events: [{ ...event, version: "2" }], checkpoint: { value: "changed" } },
    result.state.checkpoint, protectedAccount);
  assert.equal(held.state.coverage.status, "unavailable");
  assert.equal(held.checkpoint_advanced, false);
  assert.deepEqual(held.state.checkpoint, result.state.checkpoint);
  const other = { ...source, account: "unrelated" };
  const ordinary = await reopened.admitPoll({ ...page, source: other,
    events: [{ ...event, github: { kind: "other", subject_type: "Issue" },
      source: { ...event.source, account: other.account } }] }, null, disabled.source(other));
  assert.equal(ordinary.checkpoint_advanced, true);
  assert.equal(ordinary.new_events, 1);
  assert.deepEqual((await reopened.events({ pending: true })).map(row => row.event.source.account), [other.account]);
});
