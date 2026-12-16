import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { admitChange, changeScopes } from "../src/coding/admission.js";
import { beginFenceDrain, completeCodingDrain } from "../src/coding/scopes.js";
import { SourceJournal } from "../src/sources.js";
import { settlement } from "./fixtures/coding-settlement.js";
import { localForge } from "./fixtures/publication-forge.js";
import { stagePublication } from "../src/coding/publisher.js";
import { assignmentIn, codingDigest, CodingError } from "../src/coding/records.js";
import { handoffStatus, recordHandoff } from "../src/coding/handoff.js";
import type { CodingProof } from "../src/generated/CodingProof.js";
import type { CodingCondition } from "../src/generated/CodingCondition.js";
import type { CodingHandoffState } from "../src/generated/CodingHandoffState.js";
import { openCoding, request } from "./fixtures/coding-runtime.js";
import { binding, node } from "./fixtures/scheduled-runtime.js";
import { fixtureModel } from "./model.js";

const armed = { type: "armed", next: "draftReply" } as const;

async function setup(t: TestContext, mode: "mixed" | "codingOnly" | "repair" = "mixed") {
  const directory = await mkdtemp(join(tmpdir(), "coding-handback-"));
  let app = await openCoding(directory);
  t.after(async () => {
    try { await app.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const input = request();
  input.mode = mode === "codingOnly" ? mode : "mixed";
  const forge = mode === "repair" ? localForge(directory, app.clock.now, "mergePull") : undefined;
  const git = forge ? { head: forge.head, base: forge.base } : undefined;
  const target = { forge: "example.invalid", baseRepositoryId: "first", headRepositoryId: "first", baseRef: "main", branch: "feature" };
  for (const spec of input.assignments) spec.subject = git?.head ?? codingDigest("artifact");
  async function create() {
    if (!git) return app.admit(input);
    const change = { ...target, checkout: "fixture:checkout", pullNumber: 12, head: git.head, partition: "team", intent: "repair",
      evidenceId: "fixture-test", evidenceVersion: "v1", state: "open" } as const;
    const drain = await beginFenceDrain(app.tasks, app.authority, changeScopes(input, change));
    await completeCodingDrain(app.tasks, app.authority, drain, { token: drain.token, quiescent: true,
      observedAt: Date.now(), inventoryRef: codingDigest([]) });
    const created = await admitChange(app.tasks, app.authority, input, change);
    assert.ok(created.type === "created");
    return created.parentId;
  }
  const parentId = await create();
  const [producer] = (await app.parent(parentId)).assignments; assert.ok(producer);
  await app.parked(producer.id);
  const condition: CodingCondition = { parentId, producerId: producer.id, revision: 1, activation: 1, writerGeneration: 1,
    principal: input.cause.principal, destination: input.destination, grantRef: input.grantRef, isolation: input.isolation,
    subject: producer.spec.subject, predicate: producer.spec.predicate };
  const installed = { assignmentId: producer.id, writer: "writer", verifier: "independent", predicate: condition.predicate,
    predicateVersion: 1, environment: "fixture", procedure: "artifact-check" };
  const bytes = forge?.inspectCandidate() ?? Buffer.from("artifact"), digest = createHash("sha256").update(bytes).digest("hex");
  const proof: CodingProof = { ...installed, ...(git && { git }), parentId, revision: 1, activation: 1, writerGeneration: 1, sequence: 1,
    subject: condition.subject, artifactDigest: forge ? forge.evidence(forge.head) : condition.subject, startedAt: app.clock.now(), finishedAt: app.clock.now(),
    provenance: "fixture", checks: [{ name: "digest", verdict: "pass" }], evidence: [{ ref: "retained", digest }], verdict: "pass", prerequisiteResultIds: [] };
  const trust = { valid: true };
  const policy = { ...installed, grantRef: "grant-to-verify", maxAgeMs: 60_000, checks: ["digest"] };
  const proofs = () => app.authority.installProofs({
    policy: () => trust.valid ? policy : undefined,
    observe: () => ({ ...(git && { git }), assignmentId: producer.id, verifier: installed.verifier, subject: proof.subject, artifactDigest: proof.artifactDigest,
      observedAt: proof.finishedAt, expiresAt: proof.finishedAt + 60_000, proofDigest: codingDigest(proof), policyDigest: codingDigest(policy) }),
    evidence: ref => ref === "retained" ? bytes : undefined,
  });
  return {
    get app() { return app; }, parentId, condition, trust, proofs, forge, target,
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

async function runMixedRepair(t: TestContext, reply: ReturnType<typeof fauxAssistantMessage>) {
  const state = await setup(t, "repair");
  const { change, condition, parentId, forge, target } = state;
  assert.ok(forge);
  await change(armed);
  const verified = await state.verify();
  const { head, base } = forge, assignmentId = condition.producerId;
  const subject = { ...target, head, base, parentId, assignmentId, fingerprint: (await state.app.parent(parentId)).fingerprint,
    revision: 1, activation: 1, writerGeneration: 1, result: verified.result, action: forge.selection };
  const publisher = { ...forge.receiver(subject).host, authority: state.app.authority, tasks: state.app.tasks, closed: t.signal, proofs: state.proofs() };
  state.app.authority.connectPublisher(publisher);
  const key = await stagePublication(publisher, subject);
  await state.app.parked(assignmentId, 1, 2);
  assert.equal(forge.main(), head);
  const resolve = async () => (await settlement(state.app, parentId, state.proofs(), verified.result, "mergePull")).resolve();
  new SourceJournal(state.app.session, state.app.tasks);
  await assert.rejects(resolve(), CodingError);
  await change(verified);
  await assert.rejects(resolve(), CodingError);
  await state.reopen();
  const { tasks, faux, session } = state.app;
  new SourceJournal(session, tasks);
  const recipient = await tasks.get(parentId);
  const [input] = recipient.pending; assert.ok(input);
  const conversation = await tasks.conversation(recipient.conversation_id);
  await tasks.selection(parentId, fixtureModel);
  await tasks.dispatch(parentId, { ...node, cwd: "/workspace/example" }, async () => ({ type: "spawned", binding }));
  faux.setResponses([reply]);
  tasks.useActorExecution({ available: () => true, extensions: () => [], bind: () => () => {},
    call: async () => { throw new Error("The handoff must not run a host command"); } });
  try {
    const start = await tasks.ensureActor({ task_id: parentId });
    assert.equal(start.state, "started");
    await start.exit;
    assert.equal(faux.state.callCount, 1);
    const native = await session.commit(tx => tx.submissionByRequest(conversation.id, input.id), context);
    assert.ok(native?.type === "input" && native.status === "done");
    assert.equal(native.requestId, input.id);
  } finally { await tasks.detachActors(); }
  return { state, key, forge, resolve, verified };
}

for (const reply of ["blank", "length-stopped"] as const) {
  test("a mixed repair cannot settle with a " + reply + " native answer", { timeout: 15_000 }, async t => {
    const answer = reply === "blank" ? fauxAssistantMessage("   ") : fauxAssistantMessage("The reply is drafted", { stopReason: "length" });
    const { state, resolve } = await runMixedRepair(t, answer);
    await state.reopen();
    const { app, parentId } = state;
    const journal = new SourceJournal(app.session, app.tasks);
    for (const { outcome } of await journal.events({ provider: "task_outcomes", thread_id: parentId, pending: true })) {
      if (outcome) await app.session.commit(tx => journal.deliveredIn(tx, outcome), context);
    }
    await assert.rejects(resolve(), /Coding continuation has no native answer/);
    assert.equal((await app.tasks.get(parentId)).state.state, "open");
  });
}

test("a mixed repair waits for one native answer and child delivery after the conditional merge", { timeout: 15_000 }, async t => {
  const { state, key, forge, resolve, verified } = await runMixedRepair(t, fauxAssistantMessage("The reply is drafted, not sent."));
  const { change, condition, parentId } = state;
  assert.equal(await handoffStatus(state.app.tasks, condition), "answered");
  await change(verified);
  await change(armed);
  assert.deepEqual((await state.app.tasks.get(parentId)).pending, []);
  assert.equal(state.app.faux.state.callCount, 1);
  await state.reopen();
  assert.equal(await handoffStatus(state.app.tasks, condition), "answered");
  const journal = new SourceJournal(state.app.session, state.app.tasks);
  const [pending] = await journal.events({ provider: "task_outcomes", thread_id: parentId, pending: true });
  const outcome = pending?.outcome;
  assert.ok(outcome);
  await assert.rejects(resolve(), /Native result delivery/);
  await state.app.session.commit(tx => journal.deliveredIn(tx, outcome), context);
  const child = await state.app.tasks.createAgent(parentId, { id: "terms", title: "Terms", outcome: "Check the draft",
    input: "Review the terms", inputId: "review-terms", model: fixtureModel });
  await state.app.session.commit(tx => state.app.tasks.withdrawIn(tx, parentId, child.id, () => true), context);
  await state.app.tasks.reportAgent(parentId, child.id, "Terms confirmed.");
  const [report] = await journal.events({ provider: "task_outcomes", thread_id: parentId, pending: true });
  assert.ok(report?.outcome);
  await journal.decide([report.key], { type: "task", task_id: parentId });
  await assert.rejects(resolve(), /Native result delivery/);
  const childOutcome = report.outcome;
  await state.app.session.commit(tx => journal.deliveredIn(tx, childOutcome), context);
  assert.equal(await resolve(), "delivered");
  await state.reopen();
  assert.equal(state.app.authority.held, false);
  assert.equal((await state.app.tasks.get(parentId)).state.state, "resolved");
  assert.deepEqual(forge.consumed, [key]);
  await assert.rejects(state.app.tasks.update(parentId, task => { task.state = { state: "open" }; }));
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
  const { app, change, parentId, verify } = await setup(t, "codingOnly");
  const verified = await verify();
  await assert.rejects(change(armed), CodingError);
  await assert.rejects(change(verified), CodingError);
  assert.deepEqual((await app.tasks.get(parentId)).pending, []);
});
