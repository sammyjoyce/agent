import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { assignmentIn, codingDigest, CodingError } from "../src/coding/records.js";
import { handoffStatus, recordHandoff } from "../src/coding/handoff.js";
import type { CodingProof } from "../src/generated/CodingProof.js";
import type { CodingCondition } from "../src/generated/CodingCondition.js";
import type { CodingHandoffState } from "../src/generated/CodingHandoffState.js";
import { openCoding, request } from "./fixtures/coding-runtime.js";
import { binding, node } from "./fixtures/scheduled-runtime.js";
import { fixtureModel } from "./model.js";

const armed = { type: "armed", next: "draftReply" } as const;

async function setup(t: TestContext, mixed = true) {
  const directory = await mkdtemp(join(tmpdir(), "coding-handback-"));
  let app = await openCoding(directory);
  t.after(async () => {
    try { await app.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const input = request();
  if (mixed) input.mode = "mixed";
  for (const spec of input.assignments) spec.subject = codingDigest("artifact");
  const parentId = await app.admit(input);
  const [producer] = (await app.parent(parentId)).assignments; assert.ok(producer);
  await app.parked(producer.id);
  const condition: CodingCondition = { parentId, producerId: producer.id, revision: 1, activation: 1, writerGeneration: 1,
    principal: input.cause.principal, destination: input.destination, grantRef: input.grantRef, isolation: input.isolation,
    subject: producer.spec.subject, predicate: producer.spec.predicate };
  const installed = { assignmentId: producer.id, writer: "writer", verifier: "independent", predicate: condition.predicate,
    predicateVersion: 1, environment: "fixture", procedure: "artifact-check" };
  const bytes = Buffer.from("artifact"), digest = createHash("sha256").update(bytes).digest("hex");
  const proof: CodingProof = { ...installed, parentId, revision: 1, activation: 1, writerGeneration: 1, sequence: 1,
    subject: condition.subject, artifactDigest: condition.subject, startedAt: app.clock.now(), finishedAt: app.clock.now(),
    provenance: "fixture", checks: [{ name: "digest", verdict: "pass" }], evidence: [{ ref: "retained", digest }], verdict: "pass", prerequisiteResultIds: [] };
  const trust = { valid: true };
  const policy = { ...installed, grantRef: "grant-to-verify", maxAgeMs: 60_000, checks: ["digest"] };
  const proofs = () => app.authority.installProofs({
    policy: () => trust.valid ? policy : undefined,
    observe: () => ({ assignmentId: producer.id, verifier: installed.verifier, subject: proof.subject, artifactDigest: proof.artifactDigest,
      observedAt: proof.finishedAt, expiresAt: proof.finishedAt + 60_000, proofDigest: codingDigest(proof), policyDigest: codingDigest(policy) }),
    evidence: ref => ref === "retained" ? bytes : undefined,
  });
  return {
    get app() { return app; }, parentId, condition, trust,
    async verify() {
      const result = await proofs().record(proof);
      assert.ok(result);
      return { type: "verified", result } as const;
    },
    change(state: Exclude<CodingHandoffState, { type: "admitted" }>, patch: Partial<CodingCondition> = {}) {
      return recordHandoff(app.tasks, app.authority, proofs(), { condition: { ...condition, ...patch }, state });
    },
    async reopen() { await app.close(); app = await openCoding(directory, app.clock); },
  };
}

for (const early of [true, false]) {
  test(`result ${early ? "before" : "after"} its condition survives restart and queues one native continuation`, async t => {
    const state = await setup(t);
    const { change, condition, parentId } = state;
    if (!early) await change(armed);
    const verified = await state.verify(), { result } = verified;
    if (early) await change(verified);
    assert.deepEqual((await state.app.tasks.get(parentId)).pending, []);
    await state.reopen();
    assert.deepEqual((await state.app.parent(parentId)).handoffs, [{ condition, state: early ? verified : armed }]);
    await Promise.all([change(armed), change(verified), change(verified), change(armed)]);
    const original = await state.app.tasks.get(parentId);
    assert.equal(original.pending.length, 1);
    const [delivery] = original.pending; assert.ok(delivery);
    assert.match(delivery.content, /draft/i);
    assert.ok(delivery.content.includes(result.artifactDigest));
    assert.ok(!JSON.stringify(original).includes(condition.grantRef));
    assert.equal(await handoffStatus(state.app.tasks, condition), "pending");
    assert.equal((await state.app.session.inspect(context)).submissions.length, 0);
    await state.reopen();
    await change(verified);
    assert.deepEqual((await state.app.tasks.get(parentId)).pending, original.pending);
    await assert.rejects(change({ type: "armed", next: "summarize" }), CodingError);
    await assert.rejects(change({ type: "verified", result: { ...result, artifactDigest: codingDigest("different") } }), CodingError);
    assert.equal(state.app.faux.state.callCount, 0);
  });
}

test("a pending result resumes one actual Pi input and replays do not submit another", { timeout: 15_000 }, async t => {
  const state = await setup(t);
  const { change, condition, parentId } = state;
  await change(armed);
  const verified = await state.verify();
  await change(verified);
  await state.reopen();
  const { tasks, faux, session } = state.app;
  const recipient = await tasks.get(parentId);
  const [input] = recipient.pending; assert.ok(input);
  const conversation = await tasks.conversation(recipient.conversation_id);
  await tasks.selection(parentId, fixtureModel);
  await tasks.dispatch(parentId, { ...node, cwd: "/workspace/example" }, async () => ({ type: "spawned", binding }));
  faux.setResponses([fauxAssistantMessage("The reply is drafted, not sent.")]);
  tasks.useActorExecution({ available: () => true, extensions: () => [], bind: () => () => {},
    call: async () => { throw new Error("The handoff must not run a host command"); } });
  try {
    const start = await tasks.ensureActor({ task_id: parentId });
    assert.equal(start.state, "started");
    await start.exit;
    assert.equal(await handoffStatus(tasks, condition), "answered");
    await change(verified);
    await change(armed);
    assert.deepEqual((await tasks.get(parentId)).pending, []);
    assert.equal(faux.state.callCount, 1);
    const native = await session.commit(tx => tx.submissionByRequest(conversation.id, input.id), context);
    assert.ok(native?.type === "input" && native.status === "done");
    assert.equal(native.requestId, input.id);
  } finally { await tasks.detachActors(); }
  await state.reopen();
  assert.equal(await handoffStatus(state.app.tasks, condition), "answered");
});

test("arming reads a committed early proof even without a delivery signal", async t => {
  const state = await setup(t);
  await state.verify();
  await state.reopen();
  await state.change(armed);
  assert.equal((await state.app.tasks.get(state.parentId)).pending.length, 1);
});

test("a revoked verifier cannot deliver an early result", async t => {
  const state = await setup(t);
  await state.change(await state.verify());
  state.trust.valid = false;
  await assert.rejects(state.change(armed), CodingError);
  assert.deepEqual((await state.app.tasks.get(state.parentId)).pending, []);
});

test("a stale, foreign or redirected proof cannot resume the native parent", async t => {
  const { change, parentId, app, verify } = await setup(t);
  await change(armed);
  const verified = await verify();
  for (const patch of [{ revision: 2 }, { activation: 2 }, { writerGeneration: 2 }, { principal: "other" },
    { destination: "different" }, { isolation: "public" }, { grantRef: "new" }, { predicate: "other" }, { subject: "moved" }]) {
    await assert.rejects(change(verified, patch), CodingError);
  }
  await app.tasks.setDeliveryConversation(parentId, "different");
  await assert.rejects(change(verified), CodingError);
  assert.deepEqual((await app.tasks.get(parentId)).pending, []);
  assert.equal((await app.parent(parentId)).handoffs?.[0]?.state.type, "armed");
});

test("recovery holds delivery when a verified handoff loses its producer backlink", async t => {
  const state = await setup(t);
  await state.change(await state.verify());
  await state.app.session.commit(async tx => {
    const producer = await assignmentIn(tx, state.condition.producerId);
    producer.proofRefs = [];
  }, context);
  await state.reopen();
  assert.throws(() => state.change(armed), /incomplete history/u);
  assert.deepEqual((await state.app.tasks.get(state.parentId)).pending, []);
});

test("a coding-only parent never receives a native continuation", async t => {
  const { app, change, parentId, verify } = await setup(t, false);
  const verified = await verify();
  await assert.rejects(change(armed), CodingError);
  await assert.rejects(change(verified), CodingError);
  assert.deepEqual((await app.tasks.get(parentId)).pending, []);
});
