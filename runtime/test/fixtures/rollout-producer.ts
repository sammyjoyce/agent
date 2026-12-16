import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { changeScopes, codingTaskId } from "../../src/coding/admission.js";
import type { NativeReceiver } from "../../src/coding/answers.js";
import type { CodingAuthority } from "../../src/coding/authority.js";
import { answerReceipt, episodeId, nativeQuestion } from "../../src/coding/decision-state.js";
import { CodingIntake } from "../../src/coding/intake.js";
import { assignmentIn, codingDigest, parseCoding, piTaskId } from "../../src/coding/records.js";
import type { CodingDecisionOffer } from "../../src/generated/CodingDecisionOffer.js";
import type { CodingProof } from "../../src/generated/CodingProof.js";
import type { TaskStore } from "../../src/tasks.js";
import { producer } from "./coding-runtime.js";
import { loadGraph, loadReservations } from "./rollout-pressure.js";
import { settlement } from "./coding-settlement.js";

async function wait(directory: string, name: string) {
  const signal = AbortSignal.timeout(90_000);
  while (!existsSync(join(directory, name))) await delay(30, undefined, { signal });
}

async function finish(tasks: TaskStore, authority: CodingAuthority, offer: CodingDecisionOffer, directory: string) {
  const { parentId, assignmentId, head } = offer;
  await wait(directory, "reconcile");
  const taskId = await tasks.session.commit(async tx => {
    const assignment = await assignmentIn(tx, assignmentId);
    assert.equal(assignment.decisions?.[0]?.answer?.delivery.type, "resolved");
    assert.equal(assignment.route.type, "current");
    assert.deepEqual(assignment.activeAttemptRefs.splice(0), [producer.attempt]);
    return assignment.route.taskId;
  }, context);
  const bytes = await readFile(join(directory, "consumed.jsonl"));
  const digest = createHash("sha256").update(bytes).digest("hex"), now = Date.now();
  const installed = { assignmentId, writer: "writer", verifier: "independent", predicate: "clean-check", predicateVersion: 1,
    environment: "disposable", procedure: "inspect-receipts" };
  const proof: CodingProof = { ...installed, parentId, revision: 1, activation: 1, writerGeneration: 1, sequence: 1, subject: head,
    git: { head, base: codingDigest("base") }, artifactDigest: digest, startedAt: now, finishedAt: now, provenance: "inventory",
    checks: [{ name: "receipts", verdict: "pass" }], evidence: [{ ref: "snapshot", digest }], verdict: "pass", prerequisiteResultIds: [] };
  const policy = { ...installed, grantRef: "grant-to-verify", maxAgeMs: 60_000, checks: ["receipts"] };
  const proofs = authority.installProofs({
    policy: id => id === assignmentId ? policy : undefined,
    observe: () => ({ assignmentId, verifier: installed.verifier, subject: head, artifactDigest: digest, git: { head, base: codingDigest("base") },
      observedAt: now, expiresAt: now + 60_000, proofDigest: codingDigest(proof), policyDigest: codingDigest(policy) }),
    evidence: ref => ref === "snapshot" ? bytes : undefined,
  });
  const result = await proofs.record(proof);
  assert.ok(result);
  const check = await settlement({ tasks, authority }, parentId, proofs, result, "none");
  assert.equal(await check.resolve(), "delivered");
  const terminal = await tasks.session.waitForTask(piTaskId(taskId), context);
  assert.equal(terminal.state.outcome.status, "completed");
  await writeFile(join(directory, "retired"), result.resultId);
  await wait(directory, "graph");
  await loadGraph(tasks);
  await writeFile(join(directory, "loaded"), result.resultId);
}

// Install the fixture producer in the serving bridge. A second Harness on the same store would bypass the owner lock.
const install = CodingIntake.install;
CodingIntake.install = async (tasks, authority, startup, feedback) => {
  const intake = await install(tasks, authority, startup, feedback);
  if (!startup || authority.held) return intake;
  const { policy, lane, epoch } = parseCoding("startup", startup);
  const [plan, , canary] = policy.plans;
  assert.ok(plan && canary);
  const { request, change } = plan;
  const parentId = codingTaskId(request.cause);
  const assignmentId = await tasks.session.commit(async tx => {
    const member = (await tasks.codingIn(tx, parentId))?.parent.assignments[0];
    if (!member) return;
    const assignment = await assignmentIn(tx, member.id);
    assert.equal(assignment.route.type, "current");
    assert.ok(assignment.route.arm);
    assert.equal((await tx.task(piTaskId(assignment.route.taskId)))?.state.status, "sleeping");
    assignment.activeAttemptRefs.push(producer.attempt);
    return member.id;
  }, context);
  const directory = process.env.HOME; assert.ok(directory);
  const report = (error: unknown) => writeFile(join(directory, "producer-error"), error instanceof Error ? error.stack ?? error.message : String(error));
  if (!assignmentId) {
    void wait(directory, "pressure").then(async () => {
      await loadReservations(tasks, authority, canary.request);
      await writeFile(join(directory, "full"), "64");
    }).catch(report);
    return intake;
  }
  const offer: CodingDecisionOffer = { parentId, assignmentId, revision: 1, activation: 1, writerGeneration: 1, producer,
    turnId: "fixture-turn", nativeRequestId: "fixture-question", head: change.head, digest: codingDigest("Run checks?"), action: "runChecks",
    choices: ["approveOnce", "decline"], expiresAt: Date.now() + 60_000, version: 1 };
  const address = { coordinator: policy.coordinator, lane, epoch };
  const audience = { ...address, principal: request.cause.principal, isolation: request.isolation, destination: request.destination };
  const decisionId = episodeId(audience, offer), choice = "approveOnce";
  const receiptId = answerReceipt({ ...address, parentId, assignmentId, decisionId, requestId: "rollout-answer", expectedRevision: 1,
    expectedVersion: 1, digest: offer.digest, choice });
  const target = { receiverBoot: randomUUID(), channelId: randomUUID(), grantRef: request.grantRef, budgetRef: request.budgetRef,
    head: change.head, target: nativeQuestion(offer), scopeDigest: codingDigest(changeScopes(request, change)), choice, receiptId,
    expiresAt: offer.expiresAt } as const;
  let consumed: Awaited<ReturnType<NativeReceiver["inspect"]>>;
  const publish = await intake.connectNative({ closed: AbortSignal.timeout(90_000), timeoutMs: 20_000,
    currentOffer: () => offer, currentTarget: () => target,
    async prepare(subject) {
      assert.equal(subject.receiptId, receiptId);
      return { subject, receiverBoot: target.receiverBoot, channelId: target.channelId, nonce: randomUUID(), grantDigest: codingDigest(target),
        expiresAt: Math.min(offer.expiresAt, Date.now() + 10_000) };
    },
    async apply(take) {
      const frame = take(); assert.ok(frame);
      consumed = { subject: frame.subject, challengeDigest: codingDigest(frame), resolutionRef: codingDigest(randomUUID()) };
      const observed = { ...consumed, boot: frame.receiverBoot, inputDigest: codingDigest([frame.subject.offer.digest, frame.subject.choice]) };
      await appendFile(join(directory, "consumed.jsonl"), JSON.stringify(observed) + "\n", { flush: true });
    },
    async inspect(key) { return consumed?.subject.key === key ? consumed : undefined; },
  });
  assert.equal(await publish(offer), decisionId);
  void finish(tasks, authority, offer, directory).catch(report);
  return intake;
};
