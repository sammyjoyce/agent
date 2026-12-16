import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { controlCoding, offerCodingDecision, publishCodingNotice, readCodingWork, recordLegacyResolution,
  respondCodingDecision, withdrawCodingDecision, type CodingAccess } from "../src/coding/decisions.js";
import { recordCodingFact } from "../src/coding/facts.js";
import { assignmentIn, codingClaims, codingOperations, CodingError } from "../src/coding/records.js";
import { inspectCoding } from "../src/coding/recovery.js";
import { recoverAborted } from "../src/coding/supervisor.js";
import { openConversationDatabase } from "../src/conversation-database.js";
import type { CodingControlCommand } from "../src/generated/CodingControlCommand.js";
import type { CodingDecisionOffer } from "../src/generated/CodingDecisionOffer.js";
import type { CodingDecisionReply } from "../src/generated/CodingDecisionReply.js";
import { readTaskGraph, watchTaskGraph } from "../src/task-graph.js";
import { transcript } from "../src/transcript.js";
import { heldCall } from "./delegation.js";
import { START, pump } from "./fixtures/background-runtime.js";
import { fact, openCoding, producer, request } from "./fixtures/coding-runtime.js";

type App = Awaited<ReturnType<typeof openCoding>>;
const lane = { coordinator: "fixture", lane: "owner", epoch: "7" };
const audience = { ...lane, principal: "fixture-owner", isolation: "private", destination: "1" };
function access(app: App, who = audience): CodingAccess {
  return { authority: app.authority, current: () => who, admissionGrant: () => "private-grant" };
}

async function fixture(t: TestContext, ready?: (signal: AbortSignal) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "agent-coding-decision-"));
  let app = await openCoding(directory, undefined, ready);
  t.after(async () => {
    try { await app.close(); assert.deepEqual(app.reports, []); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  await app.session.root(context);
  const parentId = await app.admit(request("objective", "writer", "sibling"));
  await pump(async () => (await app.parent(parentId)).seeded === 2);
  const [first, second] = (await app.parent(parentId)).assignments; assert.ok(first && second);
  for (const member of [first, second]) await app.parked(member.id);
  const assignmentId = first.id;
  await app.session.commit(async tx => {
    const saved = await assignmentIn(tx, assignmentId);
    saved.activeAttemptRefs.push(producer.attempt);
    saved.proofRefs.push("private-proof");
  }, context);
  const offer: CodingDecisionOffer = { parentId, assignmentId, revision: 1, activation: 1, writerGeneration: 1, producer,
    turnId: "private-turn", nativeRequestId: "private-request", head: "test-subject", digest: "a".repeat(64),
    action: "runChecks", choices: ["approveOnce", "decline"], expiresAt: START + 60_000, version: 1 };
  function reply(decisionId: string, requestId = "phone"): CodingDecisionReply {
    return { ...lane, parentId, assignmentId, decisionId, requestId, expectedRevision: 1, expectedVersion: 1,
      choice: "approveOnce", digest: offer.digest };
  }
  function command(action: CodingControlCommand["action"], expectedControlVersion: number): CodingControlCommand {
    return { ...lane, parentId, requestId: action + expectedControlVersion, expectedRevision: 1, expectedActivation: 1, expectedControlVersion, action };
  }
  async function reopen(beforeResume?: (reopened: App) => Promise<void>) {
    await app.close(); assert.deepEqual(app.reports, []);
    const storage = await SqliteStorage.open(await openConversationDatabase(join(directory, "session.sqlite")));
    const report = await inspectCoding(storage).finally(() => storage.close(context));
    assert.doesNotMatch(JSON.stringify(report), /private|fixture|test-subject/u);
    app = await openCoding(directory, app.clock);
    await beforeResume?.(app);
    app.session.resume();
    return { app, reasons: report.holds.map(hold => hold.reason) };
  }
  return { app, offer, reply, command, reopen, parentId, assignmentId, sibling: second.id };
}

test("two devices reserve one answer with the real claims, and reopen returns only the exact receipt", async t => {
  const { app, offer, reply, reopen, assignmentId } = await fixture(t);
  const id = await offerCodingDecision(app.tasks, access(app), offer);
  const attempts = [reply(id), { ...reply(id, "desktop"), choice: "decline" as const }];
  const commits: string[][] = [];
  const observer = app.session.observeCommits({ advance({ changes }) {
    commits.push(changes.flatMap(change => change.type === "document" ? [change.record.kind] : []));
  }, end() {} });
  const results = await Promise.allSettled(attempts.map(input => respondCodingDecision(app.tasks, access(app), input)));
  observer.detach();
  const winners = results.flatMap((result, index) => result.status === "fulfilled" ? [{ receipt: result.value, input: attempts[index] }] : []);
  assert.equal(winners.length, 1);
  const [winner] = winners; assert.ok(winner?.input);
  assert.equal(winner.receipt.status, "pending");
  assert.ok(results.some(result => result.status === "rejected" && result.reason instanceof CodingError));
  const reserved = commits.filter(changes => changes.includes("agent.coding.operation.records"));
  assert.equal(reserved.length, 1);
  assert.ok(reserved[0]?.includes("agent.coding.assignment.records") && reserved[0].includes("agent.coding.claim.records"));
  const saved = await app.assignment(assignmentId);
  assert.equal(saved.operationKeys.length, 1);
  const [key] = saved.operationKeys, [claim] = saved.claimKeys; assert.ok(key && claim);
  assert.deepEqual((await codingOperations.get(app.session, key))?.ordinals, []);
  assert.deepEqual((await codingClaims.get(app.session, claim))?.reservations[0]?.operationKeys, [key]);
  const { app: next, reasons } = await reopen();
  assert.ok(reasons.includes("pending_decision") && reasons.includes("pending_operation"));
  assert.deepEqual(await respondCodingDecision(next.tasks, access(next), winner.input), winner.receipt);
  await assert.rejects(respondCodingDecision(next.tasks, access(next), { ...winner.input, requestId: "another" }), CodingError);
  await assert.rejects(respondCodingDecision(next.tasks, access(next), { ...winner.input, choice: winner.input.choice === "decline" ? "approveOnce" : "decline" }), CodingError);
  await assert.rejects(respondCodingDecision(next.tasks, access(app), winner.input), CodingError);
  const [work] = await readCodingWork(next.tasks, access(next));
  assert.deepEqual(work?.questions, []); assert.equal(work?.state, "answerPending");
  assert.equal((await next.session.snapshot(codingOperations.directory, context))?.count, 1);
  assert.equal(next.faux.state.callCount, 0);
});

test("only matching server authority can see or answer a current native question", async t => {
  const { app, offer, reply, assignmentId, sibling, parentId } = await fixture(t);
  await recordCodingFact(app.session, { ...fact(assignmentId, 1), evidenceRef: "stalled-budget-exhausted-no-answer" });
  assert.ok((await readCodingWork(app.tasks, access(app))).every(row => !row.questions.length));
  for (const changed of [{ writerGeneration: 9 }, { activation: 2 }, { revision: 5 }, { head: "changed" },
    { producer: { ...producer, incarnation: "wrong-link" } }, { choices: [] }]) {
    await assert.rejects(offerCodingDecision(app.tasks, access(app), { ...offer, ...changed }), CodingError);
  }
  const id = await offerCodingDecision(app.tasks, access(app), offer);
  const valid = reply(id);
  for (const changed of [{ expectedRevision: 2 }, { expectedVersion: 2 }, { epoch: "6" }, { coordinator: "foreign" },
    { lane: "wrong" }, { assignmentId: sibling }, { digest: "c".repeat(64) }, { choice: "cancel" as const }, { authorization: true }]) {
    await assert.rejects(respondCodingDecision(app.tasks, access(app), { ...valid, ...changed }), CodingError);
  }
  for (const changed of [{ principal: "outsider" }, { isolation: "public" }, { destination: "2" }, { epoch: "8" }, { lane: "other" }]) {
    const other = access(app, { ...audience, ...changed });
    assert.ok((await readCodingWork(app.tasks, other)).every(row => !row.questions.length));
    await assert.rejects(respondCodingDecision(app.tasks, other, valid), CodingError);
    assert.ok(!(await readTaskGraph(app.tasks, undefined, 1, other)).work.some(item => item.status === "waiting_owner"));
  }
  await app.session.commit(async tx => {
    const saved = await app.tasks.codingIn(tx, parentId); assert.ok(saved?.parent.assignments[0]);
    saved.parent.assignments[0].spec.subject = "changed-head";
  }, context);
  await assert.rejects(respondCodingDecision(app.tasks, access(app), valid), CodingError);
  assert.ok((await readCodingWork(app.tasks, access(app))).every(row => !row.questions.length));
  assert.deepEqual((await app.assignment(assignmentId)).operationKeys, []);
  const updated = await offerCodingDecision(app.tasks, access(app), { ...offer, head: "changed-head", version: 2 });
  assert.equal((await respondCodingDecision(app.tasks, access(app), { ...reply(updated), expectedVersion: 2 })).status, "pending");
});

test("a queued answer loses its epoch before commit, and a changed head never refreshes a prior reservation", async t => {
  const { app, offer, reply, parentId, assignmentId } = await fixture(t);
  const route = { ...audience }, a = access(app, route);
  const decision = await offerCodingDecision(app.tasks, a, offer);
  let start = () => {}, release = () => {};
  const entered = new Promise<void>(resolve => { start = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const blocking = app.session.commit(async () => { start(); await gate; }, context);
  await entered;
  const queued = respondCodingDecision(app.tasks, a, reply(decision));
  route.epoch = "8";
  release(); await blocking;
  await assert.rejects(queued, CodingError);
  await assert.rejects(respondCodingDecision(app.tasks, a, { ...reply(decision), epoch: "8" }), CodingError);
  assert.deepEqual((await app.assignment(assignmentId)).operationKeys, []);
  const updated = await offerCodingDecision(app.tasks, a, { ...offer, version: 2 });
  const command = { ...reply(updated), expectedVersion: 2, epoch: "8" };
  await respondCodingDecision(app.tasks, a, command);
  await app.session.commit(async tx => {
    const saved = await app.tasks.codingIn(tx, parentId); assert.ok(saved?.parent.assignments[0]);
    saved.parent.assignments[0].spec.subject = "new-head";
  }, context);
  await assert.rejects(respondCodingDecision(app.tasks, a, command), CodingError);
  const [work] = await readCodingWork(app.tasks, a);
  assert.deepEqual(work?.questions, []); assert.equal(work?.pendingAnswers, 1);
  assert.equal((await app.assignment(assignmentId)).operationKeys.length, 1);
});

test("a replacement owner hides the old prompt but retains the outstanding answer and uncertain delivery", async t => {
  const { app, assignmentId, parentId, offer, reply, reopen } = await fixture(t);
  const decisionId = await offerCodingDecision(app.tasks, access(app), offer);
  const answer = await respondCodingDecision(app.tasks, access(app), reply(decisionId));
  const { app: next } = await reopen();
  const successor = access(next, { ...audience, lane: "next", epoch: "8" });
  const row = async () => (await readCodingWork(next.tasks, successor)).find(item => item.assignmentId === assignmentId);
  assert.equal((await row())?.pendingAnswers, 1);
  assert.deepEqual((await row())?.questions, []);
  await assert.rejects(respondCodingDecision(next.tasks, successor, reply(decisionId)), CodingError);
  await recordLegacyResolution(next.tasks, next.authority, { assignmentId, parentId, decisionId, receiptId: answer.receiptId },
    { type: "unknown" });
  assert.equal((await row())?.unknownAnswers, 1);
  assert.deepEqual(await readCodingWork(next.tasks, access(next, { ...audience, principal: "different" })), []);
});

test("independent questions outrank a busy sibling without projecting grants or native request data", async t => {
  let held = false;
  const { app, offer, reply, sibling } = await fixture(t, async signal => {
    if (held) await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const a = access(app), graphs: string[] = [];
  const detach = await watchTaskGraph(app.tasks, graph => graphs.push(JSON.stringify(graph.work)), error => app.reports.push(error), undefined, 1, a);
  try {
    held = true;
    await recordCodingFact(app.session, fact(sibling, 1));
    const [first, second] = await Promise.all([offerCodingDecision(app.tasks, a, offer),
      offerCodingDecision(app.tasks, a, { ...offer, nativeRequestId: "private-independent", action: "continueReview" })]);
    assert.notEqual(first, second);
    assert.equal(await offerCodingDecision(app.tasks, a, offer), first);
    const work = await readCodingWork(app.tasks, a);
    assert.deepEqual(work[0]?.questions.map(item => item.decisionId).sort(), [first, second].sort());
    const graph = await readTaskGraph(app.tasks, undefined, 1, a);
    assert.equal(graph.work[0]?.status, "waiting_owner"); assert.equal(graph.work[1]?.status, "running");
    assert.equal(graph.work[0]?.conversation_id, (await app.tasks.get(offer.parentId)).conversation_id);
    assert.doesNotMatch(JSON.stringify([graph, work]), /private|fixture-owner|test-subject|link-alpha|briefRef|proofRefs|grantRef|arm|operationKeys/u);
    assert.ok(!(await readTaskGraph(app.tasks)).work.some(item => item.status === "waiting_owner"));
    await pump(() => graphs.some(view => view.includes("2 coding decisions")));
    await respondCodingDecision(app.tasks, a, reply(first));
    assert.deepEqual((await readCodingWork(app.tasks, a))[0]?.questions.map(item => item.decisionId), [second]);
    await assert.rejects(respondCodingDecision(app.tasks, a, reply(second)), CodingError);
    await respondCodingDecision(app.tasks, a, reply(second, "tablet"));
    assert.equal((await readCodingWork(app.tasks, a))[0]?.state, "answerPending");
    await pump(() => graphs.at(-1)?.includes("Answer pending") === true);
  } finally { await detach(); }
});

test("one authorized display per episode survives reopen before and after admission with no model input", async t => {
  const { app, offer, reopen, assignmentId } = await fixture(t);
  const id = await offerCodingDecision(app.tasks, access(app), offer);
  const { app: next } = await reopen();
  const root = await next.session.root(context);
  const other = await next.tasks.conversation((await next.tasks.get(offer.parentId)).conversation_id);
  await assert.rejects(publishCodingNotice(next.tasks, access(next), other, assignmentId, id), CodingError);
  const [left, right] = await Promise.all([1, 2].map(() => publishCodingNotice(next.tasks, access(next), root, assignmentId, id)));
  assert.ok(left); assert.equal(left, right);
  const { app: reopened, reasons } = await reopen();
  assert.ok(!reasons.includes("missing_link"));
  const current = await reopened.session.root(context);
  assert.equal(await publishCodingNotice(reopened.tasks, access(reopened), current, assignmentId, id), left);
  const history = await current.context(context);
  assert.equal(history.entries.length, 1);
  const entry = history.entries[0]; assert.ok(entry);
  assert.equal(entry.model, undefined);
  assert.equal(transcript(entry)[0]?.role, "notice");
  assert.doesNotMatch(JSON.stringify(transcript(entry)), /fixture|private|test-subject|approveOnce|link-alpha/u);
  assert.equal(reopened.faux.state.callCount, 0);
});

test("a display queued behind a real reset is adopted by submission ID after restart", { timeout: 15_000 }, async t => {
  const { app, offer, assignmentId, reopen } = await fixture(t);
  const id = await offerCodingDecision(app.tasks, access(app), offer);
  const root = await app.session.root(context), held = heldCall("A general reply");
  await root.configure({ model: { provider: "openai", modelId: "fixture" } }, context);
  app.faux.setResponses([held.step]);
  await root.submit({ type: "input", content: "Ordinary general work" }, context);
  await held.started;
  await root.submit({ type: "write", requestId: "queued-reset", entry: { kind: "test.reset", head: "self" } }, context);
  const submissionId = await publishCodingNotice(app.tasks, access(app), root, assignmentId, id);
  assert.ok(submissionId);
  const { app: next } = await reopen(async reopened => {
    const saved = (await reopened.session.inspect(context)).submissions.find(item => item.id.toString() === submissionId);
    assert.equal(saved?.status, "queued");
    const target = await reopened.session.root(context);
    assert.equal(await publishCodingNotice(reopened.tasks, access(reopened), target, assignmentId, id), submissionId);
    reopened.faux.setResponses([fauxAssistantMessage("The general reply after restart")]);
  });
  const target = await next.session.root(context);
  await pump(async () => (await target.context(context)).entries.some(entry => entry.kind === "agent.user_notice"));
  assert.equal(await publishCodingNotice(next.tasks, access(next), target, assignmentId, id), submissionId);
  assert.equal((await target.context(context)).entries.filter(entry => entry.kind === "agent.user_notice").length, 1);
});

test("a withdrawn or expired native question cannot be answered or republished", async t => {
  const { app, offer, assignmentId, reply } = await fixture(t);
  const a = access(app), id = await offerCodingDecision(app.tasks, a, offer);
  await withdrawCodingDecision(app.tasks, app.authority, assignmentId, id);
  await withdrawCodingDecision(app.tasks, app.authority, assignmentId, id);
  await assert.rejects(respondCodingDecision(app.tasks, a, reply(id)), CodingError);
  const root = await app.session.root(context);
  assert.equal(await publishCodingNotice(app.tasks, a, root, assignmentId, id), undefined);
  const expiring = await offerCodingDecision(app.tasks, a, { ...offer, nativeRequestId: "other" });
  app.clock.advance(60_000);
  await assert.rejects(respondCodingDecision(app.tasks, a, reply(expiring)), CodingError);
  assert.equal(await publishCodingNotice(app.tasks, a, root, assignmentId, expiring), undefined);
  assert.equal((await root.context(context)).entries.length, 0);
});

test("supersession keeps answer uncertainty protected until matching resolution; expiry wakes without a new question", async t => {
  const { app, offer, reply, reopen, assignmentId, parentId } = await fixture(t);
  const decisionId = await offerCodingDecision(app.tasks, access(app), offer);
  const { receiptId } = await respondCodingDecision(app.tasks, access(app), reply(decisionId));
  const address = { decisionId, assignmentId, parentId, receiptId };
  await recordLegacyResolution(app.tasks, app.authority, address, { type: "unknown" });
  const nextId = await offerCodingDecision(app.tasks, access(app), { ...offer, version: 2, digest: "b".repeat(64) });
  const { app: next, reasons } = await reopen();
  assert.ok(reasons.includes("uncertain_operation"));
  assert.equal((await readCodingWork(next.tasks, access(next)))[0]?.state, "answerUnknown");
  await assert.rejects(respondCodingDecision(next.tasks, access(next), { ...reply(nextId, "next"), expectedVersion: 2, digest: "b".repeat(64) }), CodingError);
  await assert.rejects(recordLegacyResolution(next.tasks, next.authority, { ...address, receiptId: "not-this-answer" }, { type: "resolved", resolutionRef: "proof" }), CodingError);
  await recordLegacyResolution(next.tasks, next.authority, address, { type: "resolved", resolutionRef: "private-resolution" });
  assert.equal((await readCodingWork(next.tasks, access(next)))[0]?.questions[0]?.decisionId, nextId);
  await pump(async () => (await next.parked(assignmentId)).state.until === offer.expiresAt);
  next.clock.advance(60_000);
  await assert.rejects(respondCodingDecision(next.tasks, access(next), { ...reply(nextId, "expired"), expectedVersion: 2, digest: "b".repeat(64) }), CodingError);
  await pump(async () => (await next.assignment(assignmentId)).decisions?.[1]?.closed === "expired");
  const { app: final, reasons: remaining } = await reopen();
  assert.ok(!remaining.some(reason => ["pending_decision", "uncertain_operation", "pending_operation"].includes(reason)));
  assert.equal((await readCodingWork(final.tasks, access(final)))[0]?.questions.length, 0);
});

test("pause and stop fence siblings before wakes, resume requires a fresh grant, and stop retains answers", async t => {
  const { app, command, offer, reply, reopen, assignmentId, sibling } = await fixture(t);
  const a = access(app), pause = command("pause", 0), resume = command("resume", 1), stop = command("stop", 2);
  for (const changed of [{ expectedRevision: 9 }, { expectedActivation: 3 }, { epoch: "old" }, { lane: "foreign" }]) {
    await assert.rejects(controlCoding(app.tasks, a, { ...pause, ...changed }), CodingError);
  }
  const id = await offerCodingDecision(app.tasks, a, offer);
  const commits: string[][] = [];
  const observer = app.session.observeCommits({ advance({ changes }) {
    commits.push(changes.map(change => change.type === "document" ? change.record.kind : change.type));
  }, end() {} });
  assert.equal(await controlCoding(app.tasks, a, pause), 1);
  observer.detach();
  const fence = commits.find(changes => changes.includes("agent.task.records")); assert.ok(fence);
  assert.equal(fence.filter(kind => kind === "agent.coding.assignment.records").length, 2);
  assert.ok(!fence.includes("task"));
  await assert.rejects(respondCodingDecision(app.tasks, a, reply(id)), CodingError);
  assert.deepEqual((await readCodingWork(app.tasks, a)).map(item => item.state), ["paused", "paused"]);
  await pump(async () => (await readCodingWork(app.tasks, a)).every(item => item.controls.includes("resume")));
  await app.authority.setAdmissions(false);
  assert.ok((await readCodingWork(app.tasks, a)).every(item => !item.controls.includes("resume")));
  await assert.rejects(controlCoding(app.tasks, a, resume), CodingError);
  await app.authority.setAdmissions(true);
  await assert.rejects(controlCoding(app.tasks, { ...a, admissionGrant: () => "revoked" }, resume), CodingError);
  assert.equal(await controlCoding(app.tasks, a, resume), 2);
  assert.equal(await controlCoding(app.tasks, a, pause), 1, "replay cannot pause a later activation");
  await pump(async () => (await readCodingWork(app.tasks, a)).every(item => item.state === "waiting"));
  await assert.rejects(respondCodingDecision(app.tasks, a, reply(id)), CodingError);
  const fresh = await offerCodingDecision(app.tasks, a, { ...offer, version: 2 });
  await respondCodingDecision(app.tasks, a, { ...reply(fresh), expectedVersion: 2 });
  assert.equal(await controlCoding(app.tasks, a, stop), 3);
  const { app: next, reasons } = await reopen();
  assert.ok(reasons.includes("stop_debt") && reasons.includes("pending_decision") && reasons.includes("pending_operation"));
  assert.equal(await controlCoding(next.tasks, access(next), stop), 3);
  await assert.rejects(controlCoding(next.tasks, access(next), command("resume", 3)), CodingError);
  for (const id of [assignmentId, sibling]) assert.equal((await next.assignment(id)).desired, "drain");
  await assert.rejects(next.admit(request("new", "writer")), CodingError);
});

test("aborting the supervisor invalidates its question, and recovering it cannot restore a grant", async t => {
  const { app, assignmentId, offer, reply, command } = await fixture(t);
  const a = access(app), id = await offerCodingDecision(app.tasks, a, offer);
  const task = await app.parked(assignmentId, 1, 2);
  await app.session.abortTask(task.id, context);
  assert.equal((await app.session.waitForTask(task.id, context)).state.outcome.status, "aborted");
  assert.equal(await recoverAborted(app.tasks, app.authority, assignmentId, 1), true);
  await app.parked(assignmentId, 2);
  await assert.rejects(respondCodingDecision(app.tasks, a, reply(id)), CodingError);
  await assert.rejects(controlCoding(app.tasks, a, command("resume", 0)), CodingError);
  assert.equal((await readCodingWork(app.tasks, a))[0]?.state, "stopping");
  assert.deepEqual((await app.assignment(assignmentId)).activeAttemptRefs, [producer.attempt]);
});
