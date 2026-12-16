import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { admitChange, changeScopes } from "../src/coding/admission.js";
import { recordCodingFact } from "../src/coding/facts.js";
import { stagePublication, type PublisherAccess } from "../src/coding/publisher.js";
import { codingDigest, CodingError, codingOperations } from "../src/coding/records.js";
import { releaseCodingScope } from "../src/coding/release.js";
import { beginFenceDrain, completeCodingDrain } from "../src/coding/scopes.js";
import type { CodingChange } from "../src/generated/CodingChange.js";
import type { CodingProof } from "../src/generated/CodingProof.js";
import type { CodingPublication } from "../src/generated/CodingPublication.js";
import { fact, openCoding, request } from "./fixtures/coding-runtime.js";
import { localForge } from "./fixtures/publication-forge.js";
import { settlement } from "./fixtures/coding-settlement.js";

async function fixture(t: TestContext, action: CodingPublication["action"]["type"] = "mergePull") {
  const directory = await mkdtemp(join(tmpdir(), "coding-publication-"));
  let app = await openCoding(directory);
  const clock = app.clock;
  const forge = localForge(directory, clock.now, action);
  let closed = new AbortController();
  async function close() {
    closed.abort();
    await app.close();
    assert.deepEqual(app.reports, []);
    assert.equal(app.faux.state.callCount, 0);
  }
  t.after(async () => {
    try { await close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const { head, base } = forge;
  const change: CodingChange = { forge: "example.invalid", baseRepositoryId: "base", headRepositoryId: "base", baseRef: "main",
    branch: "feature", checkout: "fixture:checkout", ...(action === "mergePull" ? { pullNumber: 12 } : {}), head,
    partition: "private", intent: "repair", evidenceId: "check:123", evidenceVersion: "v1", state: "open" };
  await app.session.root(context);
  const input = request("publication", "base");
  input.cause.origin = "chat";
  const member = input.assignments[0]; assert.ok(member);
  member.subject = head;
  for (const scope of member.scopes) if (scope.type === "repository") scope.pulls = change.pullNumber ? [change.pullNumber] : [];
  const drain = await beginFenceDrain(app.tasks, app.authority, changeScopes(input, change));
  await completeCodingDrain(app.tasks, app.authority, drain, { token: drain.token, inventoryRef: "fixture", quiescent: true, observedAt: Date.now() });
  const lead = await admitChange(app.tasks, app.authority, input, change);
  assert.equal(lead.type, "created");
  const { parentId, assignmentId } = lead;
  await app.parked(assignmentId);
  const { fingerprint } = await app.parent(parentId);
  const policy = { valid: true, grantRef: "grant-to-verify" };
  const bytes = forge.inspectCandidate(), digest = createHash("sha256").update(bytes).digest("hex");
  const installed = { assignmentId, writer: "writer", verifier: "verifier", predicate: member.predicate, predicateVersion: 1,
    environment: "private-git", procedure: "inspect-candidate" };
  const proof: CodingProof = { ...installed, parentId, revision: 1, activation: 1, writerGeneration: 1, sequence: 1, subject: head,
    git: { head, base }, artifactDigest: forge.evidence(head), startedAt: clock.now(), finishedAt: clock.now(), provenance: "git-show",
    checks: [{ name: "candidate", verdict: "pass" }], evidence: [{ ref: "candidate", digest }], verdict: "pass", prerequisiteResultIds: [] };
  const verifierPolicy = () => ({ ...installed, grantRef: policy.grantRef, checks: ["candidate"], maxAgeMs: 60_000 });
  const observation = { assignmentId, verifier: installed.verifier, policyDigest: codingDigest(verifierPolicy()), subject: head,
    git: { head, base }, artifactDigest: forge.evidence(head),
    observedAt: clock.now(), expiresAt: clock.now() + 20_000, proofDigest: codingDigest(proof) };
  const proofs = () => app.authority.installProofs({
    policy: id => policy.valid && id === assignmentId ? verifierPolicy() : undefined,
    observe: id => id === assignmentId ? observation : undefined, evidence: ref => ref === "candidate" ? bytes : undefined,
  });
  const result = await proofs().record(proof);
  assert.ok(result);
  const subject: CodingPublication = { parentId, assignmentId, fingerprint, revision: 1, activation: 1, writerGeneration: 1, result,
    forge: change.forge, baseRepositoryId: change.baseRepositoryId, headRepositoryId: change.headRepositoryId, baseRef: change.baseRef,
    branch: change.branch, head, base, action: forge.selection };
  const { host, view } = forge.receiver(subject);
  function connect(): PublisherAccess {
    const access: PublisherAccess = { authority: app.authority, tasks: app.tasks, closed: closed.signal, ...host, proofs: proofs() };
    app.authority.connectPublisher(access);
    return access;
  }
  let access = connect();
  async function reopen() {
    await close();
    app = await openCoding(directory, clock);
    assert.equal(app.authority.held, false);
    closed = new AbortController();
    access = connect();
    app.session.resume();
  }
  async function read(key: string, ordinal = 2) {
    await app.parked(assignmentId, 1, ordinal);
    const operation = await codingOperations.get(app.session, key); assert.ok(operation);
    assert.equal(operation.ordinals.length, 1);
    const dispatch = operation.ordinals[0]; assert.ok(dispatch);
    return dispatch;
  }
  async function sibling() {
    const other = await app.parent(await app.admit(request("other", "unrelated")));
    const [member] = other.assignments; assert.ok(member);
    await app.parked(member.id);
    return async () => { await recordCodingFact(app.session, fact(member.id, 1)); };
  }
  const release = () => releaseCodingScope(app.tasks, app.authority, drain, { token: drain.token, inventoryRef: "rollback",
    observedAt: Date.now(), quiescent: true });
  return { ...forge, view, subject, policy, sibling, release, admissions: (enabled: boolean) => app.authority.setAdmissions(enabled),
    stage: () => stagePublication(access, subject), reopen, read, clock,
    resolve: async () => (await settlement(app, parentId, proofs(), subject.result, action)).resolve(),
    parked: () => app.parked(assignmentId, 1, 2), keys: async () => (await app.assignment(assignmentId)).operationKeys };
}

for (const action of ["push", "openPull", "mergePull"] as const) {
  test("the separately authorized publisher verifies the actual Git result once for " + action, async t => {
    const f = await fixture(t, action);
    const [key, duplicate] = await Promise.all([f.stage(), f.stage()]);
    assert.equal(key, duplicate);
    const dispatch = await f.read(key);
    assert.equal(dispatch.disposition, "observed");
    assert.equal(dispatch.verificationRefs.length, 1);
    assert.deepEqual(f.consumed, [key]);
    assert.deepEqual(f.events, ["prepare", "apply", "inspect"]);
    assert.equal(f.feature(), f.head);
    if (action === "openPull") assert.equal(f.pull(), f.head);
    assert.equal(f.main(), action === "mergePull" ? f.head : f.base);
    await f.reopen();
    assert.deepEqual(await f.read(key), dispatch);
    assert.equal(await f.resolve(), "delivered");
    await f.reopen();
    assert.equal(await f.resolve(), "delivered");
    assert.deepEqual(f.consumed, [key]);
  });
}

for (const fault of ["head", "base", "approval", "no steps", "writer grant", "verifier grant", "missing grant",
  "grant over 60 seconds", "writer", "unverified", "PR only"] as const) {
  test("publisher refuses to stage changed or missing evidence: " + fault, async t => {
    const f = await fixture(t), { view, review } = f;
    switch (fault) {
      case "head": view.head = f.different; break;
      case "base": view.base = f.different; break;
      case "approval": review.approvalDigest = codingDigest("new review"); break;
      case "no steps": {
        const check = review.checks[0]; assert.ok(check);
        check.steps = 0;
        assert.equal(f.subject.action.type, "mergePull");
        f.subject.action.checksDigest = codingDigest(review.checks);
        view.grant.subjectDigest = codingDigest(f.subject);
        break;
      }
      case "writer grant": view.grant.grantRef = "private-grant"; break;
      case "verifier grant": view.grant.grantRef = f.policy.grantRef; break;
      case "missing grant": view.grant.grantRef = ""; break;
      case "grant over 60 seconds": view.grant.expiresAt = view.grant.observedAt + 60_001; break;
      case "writer": view.grant.publisher = "writer"; break;
      case "unverified": f.policy.valid = false; break;
      case "PR only": view.grant.subjectDigest = codingDigest({ ...f.subject, action: { type: "openPull", bodyDigest: codingDigest("draft") } }); break;
      default: fault satisfies never; assert.fail();
    }
    await assert.rejects(f.stage(), CodingError);
    assert.deepEqual(await f.keys(), []);
    assert.deepEqual(f.events, []);
    assert.equal(f.main(), f.base);
  });
}

test("disable fences publication grants, including one racing a receiver handoff", async t => {
  const f = await fixture(t);
  await f.admissions(false);
  await assert.rejects(f.stage(), /disabled/);
  assert.deepEqual(await f.keys(), []);
  await f.admissions(true);
  f.controls.onApply = () => f.admissions(false);
  const key = await f.stage();
  assert.equal((await f.read(key)).disposition, "unknown");
  assert.deepEqual(f.consumed, []);
  assert.equal(f.main(), f.base);
});

test("a 60-second publisher grant and a 15-second receiver challenge permit one merge", async t => {
  const f = await fixture(t);
  f.view.grant.expiresAt = f.view.grant.observedAt + 60_000;
  f.controls.challengeMs = 15_000;
  const key = await f.stage();
  assert.equal((await f.read(key)).disposition, "observed");
  assert.deepEqual(f.consumed, [key]);
  assert.equal(f.main(), f.head);
});

test("a receiver challenge over 15 seconds cannot authorize a merge", async t => {
  const f = await fixture(t);
  f.controls.challengeMs = 15_001;
  await f.stage();
  await f.parked();
  assert.deepEqual(f.events, ["prepare"]);
  assert.deepEqual(f.consumed, []);
  assert.equal(f.main(), f.base);
  await assert.rejects(f.resolve(), CodingError);
});

test("a sibling's progress during handoff cannot strand a confirmed publication", async t => {
  const f = await fixture(t);
  f.controls.onApply = await f.sibling();
  const key = await f.stage();
  assert.equal((await f.read(key)).disposition, "observed");
  assert.equal(f.main(), f.head);
  assert.deepEqual(f.consumed, [key]);
});

for (const fault of ["verifier revoked", "verifier grant replaced", "publisher grant replaced", "head changed only in publisher view"] as const) {
  test("the receiver cannot consume a stale publication: " + fault, async t => {
    const f = await fixture(t);
    f.controls.onApply = () => {
      switch (fault) {
        case "verifier revoked": f.policy.valid = false; break;
        case "verifier grant replaced": f.policy.grantRef = "replacement"; break;
        case "publisher grant replaced": f.view.grant.grantRef = "replacement"; break;
        case "head changed only in publisher view": f.view.head = f.different; break;
        default: fault satisfies never; assert.fail();
      }
    };
    const key = await f.stage();
    assert.equal((await f.read(key)).disposition, "unknown");
    assert.deepEqual(f.consumed, []);
    assert.equal(f.main(), f.base);
    assert.equal(f.pull(), f.head);
    await assert.rejects(f.resolve(), CodingError);
  });
}

test("revocation after prepare never reaches the publisher", async t => {
  const f = await fixture(t);
  f.controls.onPrepare = () => { f.policy.valid = false; };
  await f.stage();
  await f.parked();
  assert.deepEqual(f.events, ["prepare"]);
  f.policy.valid = true;
  await assert.rejects(f.resolve(), CodingError);
  assert.equal(f.main(), f.base);
});

for (const movement of ["head", "base", "grant"] as const) {
  test("conditional merge refuses a different " + movement + " at the final hop", async t => {
    const f = await fixture(t);
    f.controls.onApply = movement === "head" ? f.moveHead : movement === "base" ? f.moveBase : () => { f.controls.connected = false; };
    const key = await f.stage();
    const dispatch = await f.read(key);
    assert.equal(dispatch.disposition, "unknown");
    assert.deepEqual(dispatch.verificationRefs, []);
    assert.equal(f.main(), movement === "base" ? f.different : f.base);
    assert.equal(f.pull(), f.head);
    assert.deepEqual(f.consumed, movement === "grant" ? [] : [key]);
    await f.reopen();
    f.clock.advance(600_000);
    assert.equal((await f.read(key, 3)).disposition, "unknown");
    assert.deepEqual(f.events, ["prepare", "apply", "inspect", "inspect"]);
  });
}

for (const mismatch of ["artifact", "base", "receiver", "malformed"] as const) {
  test("a mismatched publication receipt cannot verify a merged result: " + mismatch, async t => {
    const f = await fixture(t);
    f.controls.mismatch = mismatch;
    const key = await f.stage();
    const uncertain = await f.read(key);
    assert.equal(uncertain.disposition, "unknown");
    assert.deepEqual(uncertain.receiptRefs, []);
    assert.deepEqual(uncertain.verificationRefs, []);
    assert.equal(f.main(), f.head);
    f.controls.mismatch = "";
    await f.reopen();
    f.clock.advance(600_000);
    const settled = await f.read(key, 3);
    assert.equal(settled.dispatchId, uncertain.dispatchId);
    assert.equal(settled.disposition, "observed");
    assert.deepEqual(f.consumed, [key]);
  });
}

test("a lost merge reply is read back after reopening without a second conditional update", async t => {
  const f = await fixture(t);
  f.controls.lost = true;
  f.controls.hide = true;
  const key = await f.stage();
  const pending = await f.read(key);
  assert.equal(pending.disposition, "unknown");
  await assert.rejects(f.release(), /uncertain publication/);
  await assert.rejects(f.resolve(), CodingError);
  assert.equal(f.main(), f.head);
  await f.reopen();
  f.controls.hide = false;
  f.clock.advance(600_000);
  const settled = await f.read(key, 3);
  assert.equal(settled.dispatchId, pending.dispatchId);
  assert.equal(settled.disposition, "observed");
  assert.equal(settled.publisher?.receipt?.outcome.type, "merged");
  assert.deepEqual(f.events, ["prepare", "apply", "inspect", "inspect"]);
  assert.deepEqual(f.consumed, [key]);
});
