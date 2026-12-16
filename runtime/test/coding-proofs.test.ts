import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { admitChange, changeScopes } from "../src/coding/admission.js";
import { assignmentIn, codingDigest, CodingError } from "../src/coding/records.js";
import { beginCodingDrain, completeCodingDrain } from "../src/coding/scopes.js";
import type { CodingChange } from "../src/generated/CodingChange.js";
import type { CodingProof } from "../src/generated/CodingProof.js";
import type { CodingProofObservation } from "../src/generated/CodingProofObservation.js";
import type { CodingProofPolicyInput } from "../src/generated/CodingProofPolicyInput.js";
import type { CodingVerifiedResult } from "../src/generated/CodingVerifiedResult.js";
import { pump } from "./fixtures/background-runtime.js";
import { openCoding, producer, request } from "./fixtures/coding-runtime.js";

const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

async function fixture(t: TestContext, mode: "single" | "graph" | "managed" | "failure" | "artifact" = "single") {
  const directory = await mkdtemp(join(tmpdir(), "coding-proof-"));
  const cwd = join(directory, "candidate");
  await mkdir(join(cwd, "src/lib"), { recursive: true });
  const path = "src/lib/answer.txt";
  let app = await openCoding(directory);
  t.after(async () => {
    try { await app.close(); assert.deepEqual(app.reports, []); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  git("init", "--quiet", "--initial-branch=feature");
  async function commit(answer: string) {
    await writeFile(join(cwd, path), answer);
    git("add", path);
    git("commit", "--quiet", "-m", "Write candidate answer");
    return git("rev-parse", "HEAD").trim();
  }
  const base = await commit("pending\n");
  const head = await commit(mode === "failure" ? "41\n" : "42\n");
  const input = request("original", "source", ...(mode === "graph" ? ["consumer", "sibling"] : []));
  for (const spec of input.assignments) spec.subject = mode === "artifact" ? hash(git("show", head + ":" + path)) : head;
  const [source, consumer] = input.assignments; assert.ok(source);
  if (consumer) consumer.prerequisites.push({ producer: source.slot, revision: 1, predicate: source.predicate, subject: head });
  const change: CodingChange = { forge: "example.invalid", baseRepositoryId: "source", headRepositoryId: "source", baseRef: "main",
    branch: "feature", checkout: "private:fixture", pullNumber: 12, head, partition: "team", intent: "repair",
    evidenceId: "review", evidenceVersion: "1", state: "open" };
  let parentId: string;
  if (mode === "managed") {
    const drain = await beginCodingDrain(app.tasks, app.authority, changeScopes(input, change));
    await completeCodingDrain(app.tasks, app.authority, drain, { token: drain.token, inventoryRef: "disposable", quiescent: true, observedAt: Date.now() });
    const match = await admitChange(app.tasks, app.authority, input, change);
    assert.ok(match.type === "created");
    parentId = match.parentId;
  } else parentId = await app.admit(input);
  await pump(async () => (await app.parent(parentId)).seeded === input.assignments.length);
  const members = (await app.parent(parentId)).assignments;
  const [first] = members; assert.ok(first);
  const id = first.id;
  const policies = new Map<string, CodingProofPolicyInput>();
  const observations = new Map<string, CodingProofObservation>();
  const retained = new Map<string, Uint8Array>();
  for (const member of members) {
    await app.parked(member.id);
    policies.set(member.id, { assignmentId: member.id, grantRef: "grant-to-verify", writer: producer.id, verifier: "independent-checker", predicate: "clean-check",
      predicateVersion: 1, environment: "isolated-git", procedure: "inspect-committed-answer", checks: ["scope", "answer"], maxAgeMs: 60_000 });
  }
  const proofs = () => app.authority.installProofs({
    policy: id => policies.get(id), observe: id => observations.get(id), evidence: ref => retained.get(ref),
  });
  function inspect(assignmentId = id, sequence = 1, prerequisiteResultIds: string[] = [], available = true) {
    const startedAt = app.clock.now();
    const subject = git("rev-parse", "HEAD").trim();
    const answer = git("show", subject + ":" + path);
    const checks: CodingProof["checks"] = [];
    if (available) {
      const paths = git("diff", "--name-only", base, subject);
      checks.push({ name: "scope", verdict: paths === path + "\n" ? "pass" : "fail" });
      checks.push({ name: "answer", verdict: answer === "42\n" ? "pass" : "fail" });
    }
    const bytes = Buffer.from(JSON.stringify({ subject, base, answer, checks, available }));
    const digest = hash(bytes), ref = "retained:" + digest;
    writeFileSync(join(directory, ref), bytes);
    retained.set(ref, bytes);
    const proof: CodingProof = { parentId, assignmentId, revision: 1, activation: 1, writerGeneration: 1, sequence,
      writer: producer.id, verifier: "independent-checker", predicate: "clean-check", predicateVersion: 1,
      ...(mode === "artifact" ? { subject: hash(answer) } : { subject, git: { head: subject, base } }),
      artifactDigest: hash(answer), environment: "isolated-git", procedure: "inspect-committed-answer",
      startedAt, finishedAt: app.clock.now(), provenance: "fixture-git-reader", evidence: [{ ref, digest }], checks, prerequisiteResultIds,
      verdict: !available ? "inconclusive" : checks.some(check => check.verdict === "fail") ? "fail" : "pass" };
    const current = git("rev-parse", "HEAD").trim();
    const artifactDigest = hash(git("show", current + ":" + path));
    const policy = policies.get(assignmentId); assert.ok(policy);
    const observation: CodingProofObservation = { assignmentId, verifier: "independent-checker", policyDigest: codingDigest(policy),
      proofDigest: codingDigest(proof), artifactDigest,
      ...(mode === "artifact" ? { subject: artifactDigest } : { subject: current, git: { head: current, base } }),
      observedAt: app.clock.now(), expiresAt: app.clock.now() + 20_000 };
    observations.set(assignmentId, observation);
    return { proof, observation, ref, bytes };
  }
  const record = (proof: CodingProof) => proofs().record(proof);
  async function accept(proof: CodingProof) {
    const result = await record(proof);
    assert.ok(result);
    assert.equal(result.artifactDigest, proof.artifactDigest);
    return result;
  }
  return { get app() { return app; }, proofGate: proofs, parentId, id: first.id, members, policies, observations, retained,
    inspect, record, accept, commit, change,
    current: (id = first.id) => app.session.commit(tx => proofs().latestPassIn(tx, id), context),
    lookup: (result: CodingVerifiedResult, id = first.id) => app.session.commit(async tx => (await proofs().authorizationIn(tx, id, result)).proof, context),
    async reopen() {
      await app.close(); assert.deepEqual(app.reports, []);
      for (const ref of retained.keys()) retained.set(ref, readFileSync(join(directory, ref)));
      app = await openCoding(directory, app.clock);
    },
  };
}

test("the exact independent result commits with its consumer, rolls back with it and survives a concurrent replay and SQLite reopen", async t => {
  const f = await fixture(t);
  const { proof } = f.inspect();
  assert.equal(await f.current(), undefined);
  const gate = f.proofGate();
  await assert.rejects(gate.record(proof, async (tx, staged) => {
    assert.deepEqual((await gate.authorizationIn(tx, f.id, staged)).proof, proof);
    throw new Error("consumer refused");
  }), /consumer refused/u);
  assert.equal(await f.current(), undefined);
  const [result, replay] = await Promise.all([f.accept(proof), f.accept(structuredClone(proof))]);
  assert.deepEqual(replay, result);
  await f.reopen();
  assert.equal(f.app.authority.held, false);
  assert.deepEqual((await f.app.parent(f.parentId)).acceptedEvidence, [result.resultId]);
  assert.deepEqual((await f.app.assignment(f.id)).proofRefs, [result.resultId]);
  assert.deepEqual(await f.current(), result);
  assert.deepEqual(await f.lookup(result), proof);
  assert.deepEqual(await f.record(proof), result);
  await assert.rejects(f.lookup({ ...result, resultId: hash("other") }), CodingError);
  await assert.rejects(f.lookup({ ...result, artifactDigest: hash("other") }), CodingError);
  assert.doesNotMatch(JSON.stringify(await f.app.tasks.get(f.parentId)), /proofs|independent-checker|fixture-git-reader/u);
  assert.equal(f.app.faux.state.callCount, 0);
});

test("an artifact-only predicate binds the content hash and never trusts a mutable subject label", async t => {
  const f = await fixture(t, "artifact");
  const { proof } = f.inspect();
  assert.equal(proof.git, undefined);
  await assert.rejects(f.record({ ...proof, subject: "working-tree" }), CodingError);
  const result = await f.accept(proof);
  assert.equal((await f.lookup(result)).subject, hash("42\n"));
});

test("two racing executions cannot overwrite one another or reuse an execution sequence", async t => {
  const f = await fixture(t);
  const earlier = f.inspect();
  const newer = f.inspect(f.id, 2);
  const [stale, current] = await Promise.allSettled([f.record(earlier.proof), f.accept(newer.proof)]);
  assert.ok(stale.status === "rejected" && stale.reason instanceof CodingError);
  assert.ok(current.status === "fulfilled");
  f.app.clock.advance(1);
  const conflict = f.inspect(f.id, 2);
  await assert.rejects(f.record(conflict.proof), /Replaced/u);
  await f.reopen();
  const owner = await f.app.assignment(f.id);
  assert.deepEqual(owner.proofs?.map(record => record.proof), [newer.proof]);
  assert.deepEqual(owner.proofRefs, [current.value.resultId]);
});

test("a candidate cannot supply the verifier, checks, policy, context or subject; every lookup needs fresh authenticated evidence", async t => {
  const f = await fixture(t);
  const { proof, observation, ref, bytes } = f.inspect();
  const policy = f.policies.get(f.id); assert.ok(policy && proof.git);
  const self = { ...policy, grantRef: "private-grant" };
  f.policies.set(f.id, self);
  f.observations.set(f.id, { ...observation, policyDigest: codingDigest(self) });
  await assert.rejects(f.record(proof), /writer cannot grant/u);
  f.observations.set(f.id, observation);
  f.policies.set(f.id, { ...policy, grantRef: "reissued-before-recording" });
  await assert.rejects(f.record(proof), CodingError);
  f.policies.set(f.id, policy);
  f.observations.delete(f.id);
  await assert.rejects(f.record(proof), CodingError);
  f.observations.set(f.id, observation);
  f.policies.delete(f.id);
  await assert.rejects(f.record(proof), CodingError);
  f.policies.set(f.id, policy);
  for (const patch of [{ parentId: "other" }, { assignmentId: "other" }, { verifier: producer.id }, { verifier: "unknown" },
    { writerGeneration: 2 }, { revision: 2 }, { activation: 2 }, { predicateVersion: 2 }, { predicate: "other" },
    { procedure: "edited-by-writer" }, { environment: "other" }, { checks: [] }, { checks: proof.checks.slice(1) },
    { subject: proof.git.base }, { git: { ...proof.git, base: proof.git.head } }, { startedAt: proof.finishedAt + 1 },
    { artifactDigest: hash("wrong") }, { evidence: [] }, { provenance: "substitution" }]) {
    await assert.rejects(f.record({ ...proof, ...patch }), CodingError);
  }
  const model = { requested: "required", effective: "required", effort: "high" };
  f.policies.set(f.id, { ...policy, model });
  await assert.rejects(f.record(proof), CodingError);
  await assert.rejects(f.record({ ...proof, model: { ...model, effective: "substituted" } }), CodingError);
  f.policies.set(f.id, policy);
  assert.deepEqual((await f.app.assignment(f.id)).proofRefs, []);
  f.retained.delete(ref);
  await assert.rejects(f.record(proof), /evidence/u);
  f.retained.set(ref, bytes);
  const result = await f.accept(proof);
  f.retained.set(ref, Buffer.from("corrupt"));
  await assert.rejects(f.lookup(result), /evidence/u);
  f.retained.set(ref, bytes);
  for (const patch of [{ verifier: "foreign" }, { proofDigest: hash("wrong") }, { artifactDigest: hash("changed") },
    { subject: proof.git.base }, { git: { ...proof.git, base: proof.git.head } }, { observedAt: observation.observedAt + 1 }]) {
    f.observations.set(f.id, { ...observation, ...patch });
    await assert.rejects(f.lookup(result), CodingError);
  }
  f.observations.set(f.id, observation);
  f.policies.delete(f.id);
  await f.reopen();
  await assert.rejects(f.lookup(result), CodingError);
  const replacement = { ...policy, grantRef: "replacement" };
  f.policies.set(f.id, replacement);
  f.observations.set(f.id, { ...observation, policyDigest: codingDigest(replacement) });
  await assert.rejects(f.lookup(result), /Replaced/u);
  f.observations.set(f.id, observation);
  f.policies.set(f.id, { ...policy, maxAgeMs: policy.maxAgeMs + 1 });
  await assert.rejects(f.lookup(result), CodingError);
  f.policies.set(f.id, policy);
  f.app.clock.advance(20_000);
  await assert.rejects(f.lookup(result), CodingError);
  f.app.clock.advance(40_000);
  f.observations.set(f.id, { ...observation, observedAt: f.app.clock.now(), expiresAt: f.app.clock.now() + 1 });
  await assert.rejects(f.lookup(result), CodingError);
});

test("failed executions and zero-step inconclusive attempts notify the same owner once per finding, never a second writer", async t => {
  const f = await fixture(t, "failure");
  const { proof } = f.inspect();
  assert.equal(proof.verdict, "fail");
  const consume = async () => assert.fail("A finding cannot run a consumer in the signal commit");
  const gate = f.proofGate();
  assert.deepEqual(await Promise.all([gate.record(proof, consume), gate.record(proof, consume)]), [undefined, undefined]);
  await f.app.parked(f.id, 1, 2);
  assert.equal(await f.record(f.inspect(f.id, 2).proof), undefined);
  assert.equal((await f.app.assignment(f.id)).factRev, 1);
  const blocked = f.inspect(f.id, 3, [], false).proof;
  assert.equal(blocked.verdict, "inconclusive");
  assert.deepEqual(blocked.checks, []);
  await assert.rejects(f.record({ ...blocked, verdict: "pass" }), CodingError);
  assert.equal(await f.record(blocked), undefined);
  await f.app.parked(f.id, 1, 3);
  await f.reopen();
  const owner = await f.app.assignment(f.id);
  assert.equal(owner.factRev, 2);
  assert.equal(owner.processedRev, 2);
  assert.equal(owner.proofs?.filter(record => record.notifiedFindingId).length, 2);
  assert.deepEqual(owner.proofs?.map(record => record.proof.verdict), ["fail", "fail", "inconclusive"]);
  assert.deepEqual((await f.app.parent(f.parentId)).acceptedEvidence, []);
  assert.equal(await f.current(), undefined);
  assert.equal((await f.app.live()).length, 1);
});

test("a new result invalidates the dependent edge only; an independent sibling keeps its exact result across reopen", async t => {
  const f = await fixture(t, "graph");
  const [, child, sibling] = f.members; assert.ok(child && sibling);
  const original = f.inspect();
  const first = await f.accept(original.proof);
  const [dependent, independent] = await Promise.all([
    f.accept(f.inspect(child.id, 1, [first.resultId]).proof), f.accept(f.inspect(sibling.id).proof),
  ]);
  assert.deepEqual(await f.current(child.id), dependent);
  const next = f.inspect(f.id, 2);
  const second = await f.accept(next.proof);
  assert.notEqual(first.resultId, second.resultId);
  f.observations.set(f.id, original.observation);
  await assert.rejects(f.record(original.proof), /Superseded/u);
  f.observations.set(f.id, next.observation);
  await f.reopen();
  await assert.rejects(f.lookup(first), CodingError);
  await assert.rejects(f.lookup(dependent, child.id), CodingError);
  assert.deepEqual(await f.current(sibling.id), independent);
  assert.deepEqual((await f.app.assignment(f.id)).proofRefs, [first.resultId, second.resultId]);
  const renewed = await f.accept(f.inspect(child.id, 2, [second.resultId]).proof);
  assert.deepEqual(await f.current(child.id), renewed);
  assert.equal(await f.record(f.inspect(f.id, 3, [], false).proof), undefined);
  await assert.rejects(f.lookup(second), CodingError);
  await assert.rejects(f.lookup(renewed, child.id), CodingError);
  assert.deepEqual(await f.current(sibling.id), independent);
});

test("a newly admitted Git head invalidates the old result even with its unexpired observer and keeps both executions", async t => {
  const f = await fixture(t, "managed");
  const original = f.inspect();
  const first = await f.accept(original.proof);
  const head = await f.commit("43\n");
  const changed = { ...f.change, head, evidenceVersion: "2" };
  const joined = await admitChange(f.app.tasks, f.app.authority, request("review", "source"), changed);
  assert.deepEqual(joined, { type: "joined", parentId: f.parentId, assignmentId: f.id });
  await assert.rejects(f.lookup(first), CodingError);
  await assert.rejects(f.record(original.proof), CodingError);
  const inspected = f.inspect(f.id, 2);
  assert.equal(inspected.proof.verdict, "fail");
  assert.equal(await f.record(inspected.proof), undefined);
  await f.reopen();
  assert.equal(await f.current(), undefined);
  assert.deepEqual((await f.app.assignment(f.id)).proofs?.map(item => item.proof.subject), [original.proof.subject, head]);
  await assert.rejects(f.lookup(first), CodingError);
});

test("the ledger refuses overflow without eviction and recovery quarantines corrupted historical evidence", async t => {
  const f = await fixture(t);
  for (let sequence = 1; sequence <= 32; sequence++) await f.accept(f.inspect(f.id, sequence).proof);
  const before = await f.app.assignment(f.id);
  assert.equal(before.proofs?.length, 32);
  await assert.rejects(f.record(f.inspect(f.id, 33).proof), /full/u);
  assert.deepEqual((await f.app.assignment(f.id)).proofs, before.proofs);
  await assert.rejects(f.current(), CodingError);
  await f.app.session.commit(async tx => {
    const first = (await assignmentIn(tx, f.id)).proofs?.[0]; assert.ok(first);
    first.proof.provenance = "changed-after-acceptance";
  }, context);
  await f.reopen();
  assert.equal(f.app.authority.held, true);
  await assert.rejects(f.current(), /incomplete history/u);
});
