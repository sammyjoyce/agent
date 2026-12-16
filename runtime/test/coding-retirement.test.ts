import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineDoc } from "@earendil-works/pi-durable";
import { admitChange, changeScopes } from "../src/coding/admission.js";
import { offerCodingDecision, respondCodingDecision, withdrawCodingDecision } from "../src/coding/decisions.js";
import { recordCodingFact } from "../src/coding/facts.js";
import { assignmentIn, codingClaims, codingDigest, CodingError, codingOpen, piTaskId, reservationIn } from "../src/coding/records.js";
import { codingDeliveryStatus } from "../src/coding/resolution.js";
import { RetirementAccess, type RetirementHost, type RetirementRoute } from "../src/coding/retirement.js";
import { releaseCodingScope } from "../src/coding/release.js";
import { beginFenceDrain, completeCodingDrain, protectOutside, reserveLegacy } from "../src/coding/scopes.js";
import type { CleanupPlan } from "../src/generated/CleanupPlan.js";
import type { CodingChange } from "../src/generated/CodingChange.js";
import type { CodingResourceDisposition } from "../src/generated/CodingResourceDisposition.js";
import type { CodingRetirementPermissionInput } from "../src/generated/CodingRetirementPermissionInput.js";
import type { ResourceRecord } from "../src/generated/ResourceRecord.js";
import type { CodingProof } from "../src/generated/CodingProof.js";
import { ResourceStore } from "../src/resources.js";
import { TaskError, type HostCall } from "../src/tasks.js";
import { fact, openCoding, producer, request, spec } from "./fixtures/coding-runtime.js";
import { settlement } from "./fixtures/coding-settlement.js";
import { pump } from "./fixtures/background-runtime.js";

const host = "fixture-node", head = codingDigest("fixture content");
const change: CodingChange = { forge: "example.invalid", baseRepositoryId: "base", headRepositoryId: "base", baseRef: "main",
  branch: "feature", checkout: "fixture:checkout", pullNumber: 12, head, partition: "team", intent: "repair",
  evidenceId: "fixture-test", evidenceVersion: "v1", state: "open" };

function worktree(parentId: string, branch = change.branch): ResourceRecord {
  return { id: randomUUID(), task_id: parentId, host_id: host, repository: "/fixture/main", branch, consumers: [parentId],
    state: { state: "ready", identity: { primary: "/fixture/main", top: "/fixture/" + branch, common_dir: "/fixture/main/.git",
      git_dir: "/fixture/main/.git/worktrees/" + branch, branch, head } } };
}

async function database(t: TestContext, ready?: (signal: AbortSignal) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "coding-retirement-"));
  let app = await openCoding(directory, undefined, ready);
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const open = () => {
    const resources = new ResourceStore(app.session, app.tasks);
    app.tasks.guardResources(resources);
    return { ...app, resources };
  };
  return { ...open(), async reopen() {
    await app.close();
    app = await openCoding(directory, app.clock);
    assert.equal(app.authority.held, false);
    return open();
  } };
}

async function inventory(t: TestContext, ready?: (signal: AbortSignal) => Promise<void>) {
  const app = await database(t, ready);
  const input = request("retirement", "base");
  input.outcome = "Verify the isolated worktree inventory against the saved resources";
  const drain = await beginFenceDrain(app.tasks, app.authority, changeScopes(input, change));
  const prior = await app.resources.list();
  assert.equal(prior.length, 0);
  await completeCodingDrain(app.tasks, app.authority, drain, { token: drain.token, quiescent: true,
    observedAt: Date.now(), inventoryRef: codingDigest(prior) });
  const result = await admitChange(app.tasks, app.authority, input, change);
  assert.ok(result.type === "created");
  const { parentId, assignmentId } = result;
  await app.parked(assignmentId);
  const active = worktree(parentId), retained = worktree(parentId, "archive");
  const decisions: CodingResourceDisposition[] = [{ type: "retained", resourceId: retained.id, owner: "team-archive" },
    { type: "cleanupPending", resourceId: active.id, finalRemovalRef: "deliver-clean-tree" }];
  await app.session.commit(async tx => {
    await app.resources.recordCodingResourceIn(tx, { ...active, consumers: [] });
    await app.resources.recordCodingResourceIn(tx, active);
    await app.resources.recordCodingResourceIn(tx, retained);
  }, context);
  const outside = { principal: "fixture", provenance: "rollback", scopes: changeScopes(input, change) };
  const legacy = () => reserveLegacy(app.tasks, app.authority, outside);
  const release = () => releaseCodingScope(app.tasks, app.authority, drain, { token: drain.token, inventoryRef: "after",
    observedAt: Date.now(), quiescent: true });
  return { ...app, parentId, assignmentId, active, retained, decisions, release, legacy, outside, input, result };
}

test("rollback needs a fresh managed inventory and refuses outside reservations", async t => {
  const f = await database(t);
  const scopes = spec("base").scopes;
  const drain = await beginFenceDrain(f.tasks, f.authority, scopes);
  const proof = { token: drain.token, inventoryRef: "first", observedAt: Date.now(), quiescent: true } as const;
  const release = (patch: Partial<typeof proof> = {}) => releaseCodingScope(f.tasks, f.authority, drain, { ...proof, ...patch });
  await assert.rejects(release(), /not managed/);
  await completeCodingDrain(f.tasks, f.authority, drain, proof);
  await assert.rejects(release(), /fresh scope inventory/);
  await assert.rejects(release({ observedAt: Date.now() - 60_001 }), /fresh scope inventory/);
  await assert.rejects(release({ token: randomUUID() }), /fresh scope inventory/);
  await protectOutside(f.session, { principal: "fixture", provenance: "external", scopes });
  await assert.rejects(releaseCodingScope(f.tasks, f.authority, drain, { ...proof, inventoryRef: "latest", observedAt: Date.now() }), /outside reservation/);
});

test("rollback checks both directions of the claim index and the whole inventory batch", async t => {
  const f = await database(t);
  const scopes = [...spec("base").scopes, ...spec("other").scopes];
  const drain = await beginFenceDrain(f.tasks, f.authority, scopes);
  const proof = { token: drain.token, observedAt: Date.now(), inventoryRef: "fixture", quiescent: true } as const;
  await completeCodingDrain(f.tasks, f.authority, drain, proof);
  const fresh = { ...proof, inventoryRef: "rollback", observedAt: Date.now() };
  const release = () => releaseCodingScope(f.tasks, f.authority, drain, fresh);
  await assert.rejects(releaseCodingScope(f.tasks, f.authority, { ...drain, keys: drain.keys.slice(1) }, fresh), /Stale coding drain/);
  const outside = { principal: "other", provenance: "protected", scopes: scopes.slice(1) };
  await protectOutside(f.session, outside);
  await f.session.commit(async tx => { (await tx.doc(codingOpen)).outside = []; }, context);
  await assert.rejects(release(), /outstanding reservations/);
  await assert.rejects(reserveLegacy(f.tasks, f.authority, { ...outside, scopes: scopes.slice(0, 1) }), /not available/);
  await f.session.commit(async tx => {
    for (const key of drain.keys) {
      const claim = await codingClaims.valueIn(tx, key);
      assert.ok(claim);
      claim.reservations = [];
    }
    (await tx.doc(codingOpen)).leads = [{ id: "missing", fingerprint: head, claimKeys: drain.keys }];
  }, context);
  await assert.rejects(release(), /assignment/);
});

test("rollback never hands a live lead to a legacy writer", async t => {
  const f = await inventory(t);
  await assert.rejects(f.release(), /live coding lead/);
  await assert.rejects(f.legacy(), /not available/);
  const { resolve } = await verified(f);
  await resolve();
  await assert.rejects(f.release(), /pending retirement/);
  await assert.rejects(f.legacy(), /not available/);
});

test("rollback releases only settled claims and preserves proof and admission receipts across reopen", async t => {
  const f = await fixture(t);
  await f.plan();
  await f.resources.collect(host, f.access);
  const route = (await f.assignment(f.assignmentId)).route;
  assert.equal(route.type, "retired");
  await f.session.waitForTask(piTaskId(route.previousTaskId), context);
  const saved = await f.assignment(f.assignmentId);
  await f.session.commit(async tx => { (await assignmentIn(tx, f.assignmentId)).proofRefs = []; }, context);
  await assert.rejects(f.release(), /proof/);
  await assert.rejects(f.legacy(), /not available/);
  await f.session.commit(async tx => { (await assignmentIn(tx, f.assignmentId)).proofRefs = saved.proofRefs; }, context);
  await f.release();
  const next = await f.reopen();
  assert.deepEqual((await next.assignment(f.assignmentId)).proofs, saved.proofs);
  assert.deepEqual(await admitChange(next.tasks, next.authority, f.input, change), { type: "replayed", original: f.result });
  assert.deepEqual(await admitChange(next.tasks, next.authority, request("another", "base"), change), { type: "held" });
  assert.equal(await reserveLegacy(next.tasks, next.authority, f.outside), "reserved");
  await f.reopen();
});

const forbidden: HostCall = async () => { throw new Error("Generic host must not receive protected work"); };

test("only producer resolution can seal the exact inventory, atomically and without granting cleanup", async t => {
  const f = await inventory(t);
  const { access, reads, subjectDigest } = await verified(f);
  const record = (items: CodingResourceDisposition[]) => f.tasks.resolveCodingProducer(f.parentId, subjectDigest, items, access);
  for (const consumers of [[randomUUID()], [f.parentId, f.parentId], [f.parentId, randomUUID()]]) {
    const resource = { ...worktree(f.parentId, "foreign"), consumers };
    await assert.rejects(f.session.commit(tx => f.resources.recordCodingResourceIn(tx, resource), context), /owned coding worktree/);
  }
  const [retained, pending] = f.decisions;
  assert.ok(retained?.type === "retained" && pending?.type === "cleanupPending");
  for (const invalid of [[pending], [pending, pending], [retained, { ...pending, resourceId: randomUUID() }],
    [{ ...retained, owner: "  " }, pending], [{ ...retained, owner: "" }, pending], [retained, { ...pending, finalRemovalRef: " " }]]) {
    await assert.rejects(record(invalid), CodingError);
  }
  await assert.rejects(f.tasks.update(f.parentId, task => { task.state = { state: "resolved", evidence: "denied" }; }), TaskError);
  const unproved = f.authority.installResolution({ ...reads, evidence: () => undefined });
  await assert.rejects(f.tasks.resolveCodingProducer(f.parentId, subjectDigest, f.decisions, unproved), /Missing coding settlement evidence/);
  assert.equal((await f.parent(f.parentId)).retirements, undefined);
  assert.equal((await f.tasks.get(f.parentId)).state.state, "open");
  const early = RetirementAccess.install(f.tasks, f.authority, { closed: t.signal, resourceId: f.active.id,
    current() { assert.fail("An open task cannot release a consumer"); }, authorizedIn: async () => false,
    confirmOwner: async () => assert.fail() });
  await f.resources.collect(host, early);
  assert.deepEqual(await f.resources.collect(host, forbidden), [f.active, f.retained]);
  assert.equal(await record(f.decisions), "removalPending");
  assert.equal(await record([...f.decisions].reverse()), "removalPending");
  await assert.rejects(record([{ ...retained, owner: "another-owner" }, pending]), /Conflicting retirement/);
  await assert.rejects(f.session.commit(tx => f.resources.recordCodingResourceIn(tx, worktree(f.parentId, "later")), context), /sealed/);
  assert.equal("coding" in await f.tasks.get(f.parentId), false);
  const next = await f.reopen();
  const parent = await next.parent(f.parentId);
  assert.deepEqual(parent.retirements?.map(entry => entry.disposition), [pending, retained]);
  assert.equal((await next.tasks.get(f.parentId)).state.state, "resolved");
});

async function verified(f: Awaited<ReturnType<typeof inventory>>) {
  const { parentId, assignmentId, clock } = f;
  const installed = { assignmentId, writer: "writer", verifier: "independent", predicate: "clean-check", predicateVersion: 1,
    environment: "disposable", procedure: "inspect-worktrees" };
  const bytes = Buffer.from(JSON.stringify(await f.resources.list())), digest = createHash("sha256").update(bytes).digest("hex");
  const proof: CodingProof = { ...installed, parentId, revision: 1, activation: 1, writerGeneration: 1, sequence: 1, subject: head,
    git: { head, base: codingDigest("base") }, artifactDigest: digest, startedAt: clock.now(), finishedAt: clock.now(), provenance: "inventory",
    checks: [{ name: "worktrees", verdict: "pass" }], evidence: [{ ref: "snapshot", digest }], verdict: "pass", prerequisiteResultIds: [] };
  const trust = { valid: true };
  const policy = { ...installed, grantRef: "grant-to-verify", maxAgeMs: 60_000, checks: ["worktrees"] };
  const proofs = f.authority.installProofs({
    policy: id => trust.valid && id === assignmentId ? policy : undefined,
    observe: () => ({ assignmentId, verifier: installed.verifier, subject: head, artifactDigest: digest, git: { head, base: codingDigest("base") },
      observedAt: proof.finishedAt, expiresAt: proof.finishedAt + 60_000, proofDigest: codingDigest(proof), policyDigest: codingDigest(policy) }),
    evidence: ref => ref === "snapshot" ? bytes : undefined,
  });
  const result = await proofs.record(proof);
  assert.ok(result);
  const inspection = await settlement(f, parentId, proofs, result, "none", f.decisions);
  return { ...inspection, trust, result, proofs };
}

test("only an exact, fresh independent observation can finish a managed producer", async t => {
  const f = await inventory(t), { parentId } = f;
  const { observation, resolve, trust, reads, access, subjectDigest } = await verified(f);
  const original = structuredClone(observation);
  for (const change of [{ observer: "writer" }, { observer: " writer " }, { observer: "fixture.snapshot" }, { writersQuiescent: false },
    { descendantsQuiescent: false }, { inputsSettled: false }, { observedAt: f.clock.now() + 1 }, { expiresAt: f.clock.now() },
    { observedAt: f.clock.now() - 60_001 }, { publication: "mergePull" }, { destination: "elsewhere" },
    { quiescenceDigest: codingDigest("missing") }, { deliveryDigest: codingDigest("missing") },
    { subjectDigest: codingDigest("old") }, { result: { ...original.result, resultId: codingDigest("stale") } }]) {
    Object.assign(observation, original, change);
    await assert.rejects(resolve(), CodingError);
  }
  Object.assign(observation, original);
  trust.valid = false;
  await assert.rejects(resolve(), CodingError);
  trust.valid = true;
  await assert.rejects(f.tasks.resolveCodingProducer(parentId, subjectDigest, [], access), CodingError);
  const missing = f.authority.installResolution({ ...reads, current: () => undefined });
  await assert.rejects(f.tasks.resolveCodingProducer(parentId, subjectDigest, f.decisions, missing), CodingError);
  const revoked = new AbortController();
  const expired = f.authority.installResolution({ ...reads, closed: revoked.signal,
    evidence(digest) { revoked.abort(); return access.evidence(digest); } });
  await assert.rejects(f.tasks.resolveCodingProducer(parentId, subjectDigest, f.decisions, expired), CodingError);
  assert.equal((await f.parent(parentId)).retirements, undefined);
  assert.equal((await f.tasks.get(parentId)).state.state, "open");
  await recordCodingFact(f.session, fact(f.assignmentId, 1));
  await f.parked(f.assignmentId, 1, 2);
  await assert.rejects(resolve(), CodingError);
  const next = await f.reopen();
  await assert.rejects(next.tasks.resolveCodingProducer(parentId, subjectDigest, f.decisions, access), /another session/);
  assert.equal((await next.tasks.get(parentId)).state.state, "open");
  assert.equal((await next.parent(parentId)).resolution, undefined);
});

test("the requesting principal cannot attest to writer quiescence", async t => {
  const f = await inventory(t);
  const { observation, resolve } = await verified(f);
  const independent = observation.observer;
  observation.observer = (await f.parent(f.parentId)).cause.principal;
  await assert.rejects(resolve(), /Missing independent writer quiescence/);
  assert.equal((await f.tasks.get(f.parentId)).state.state, "open");
  observation.observer = independent;
  assert.equal(await resolve(), "removalPending");
});

test("resolution retires a supervisor once, keeps claim conflicts and cannot be reopened by new facts", async t => {
  const f = await inventory(t), { parentId, assignmentId } = f;
  const { resolve } = await verified(f);
  assert.deepEqual(await Promise.all([resolve(), resolve()]), ["removalPending", "removalPending"]);
  const { route } = await f.assignment(assignmentId);
  assert.ok(route.type === "retired");
  await f.session.waitForTask(piTaskId(route.previousTaskId), context);
  const state = (await f.session.getTask(piTaskId(route.previousTaskId), context))?.state;
  assert.ok(state?.status === "terminal" && state.outcome.status === "completed");
  await assert.rejects(recordCodingFact(f.session, fact(assignmentId, 1)), CodingError);
  const next = await f.reopen();
  assert.equal(codingDeliveryStatus(await next.parent(parentId)), "removalPending");
  assert.equal((await next.assignment(assignmentId)).route.type, "retired");
  assert.deepEqual(await next.live(), []);
  assert.deepEqual(await admitChange(next.tasks, next.authority, request("conflict", "base"), change), { type: "held" });
  assert.equal(next.faux.state.callCount, 0);
});

test("a withdrawn question cannot hide an undelivered native answer", async t => {
  const f = await inventory(t), { parentId, assignmentId, tasks, authority } = f;
  const { proofs, result } = await verified(f);
  const lane = { coordinator: "fixture", lane: "owner", epoch: "1" };
  const access = { authority, current: () => ({ ...lane, principal: "fixture-owner", isolation: "private", destination: "1" }) };
  await f.session.commit(async tx => { (await assignmentIn(tx, assignmentId)).activeAttemptRefs.push(producer.attempt); }, context);
  const digest = codingDigest("question");
  const decisionId = await offerCodingDecision(tasks, access, { parentId, assignmentId, revision: 1, activation: 1, writerGeneration: 1,
    producer, turnId: "turn", nativeRequestId: "request", head, digest, action: "runChecks", choices: ["decline"],
    expiresAt: f.clock.now() + 30_000, version: 1 });
  await respondCodingDecision(tasks, access, { ...lane, parentId, assignmentId, decisionId, expectedRevision: 1,
    expectedVersion: 1, digest, choice: "decline", requestId: "choice" });
  await withdrawCodingDecision(tasks, authority, assignmentId, decisionId);
  await pump(async () => {
    const current = await f.assignment(assignmentId);
    return current.processedRev === current.factRev && current.route.type === "current" && !!current.route.arm;
  });
  const active = await settlement(f, parentId, proofs, result, "none", f.decisions);
  await assert.rejects(active.resolve(), /Unresolved coding obligations/);
  await f.session.commit(async tx => {
    const assignment = await assignmentIn(tx, assignmentId);
    assignment.activeAttemptRefs = [];
    assignment.priorAttemptRefs.push(producer.attempt);
  }, context);
  const pending = await settlement(f, parentId, proofs, result, "none", f.decisions);
  await assert.rejects(pending.resolve(), /Outstanding coding decision/);
  const next = await f.reopen();
  assert.equal((await next.tasks.get(parentId)).state.state, "open");
  assert.equal((await next.assignment(assignmentId)).decisions?.[0]?.answer?.delivery.type, "pending");
});

test("restart after the resolution commit finishes the interrupted retirement without a new grant", async t => {
  let pause: () => void;
  const paused = new Promise<void>(resolve => { pause = resolve; });
  let interrupt = false;
  const f = await inventory(t, async signal => {
    if (!interrupt) return;
    pause();
    await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const { resolve } = await verified(f);
  interrupt = true;
  assert.equal(await resolve(), "removalPending");
  await paused;
  const next = await f.reopen();
  const { route } = await next.assignment(f.assignmentId);
  assert.ok(route.type === "retired");
  next.session.resume();
  await next.session.waitForTask(piTaskId(route.previousTaskId), context);
  assert.deepEqual(await next.live(), []);
  assert.equal(codingDeliveryStatus(await next.parent(f.parentId)), "removalPending");
  assert.deepEqual(await next.resources.collect(host, forbidden), [f.active, f.retained]);
});

async function fixture(t: TestContext) {
  const f = await inventory(t);
  const { active, retained, parentId, assignmentId } = f;
  const trees = new Map([active, retained].map(record => [record.id, record]));
  const snapshot = await f.resources.list();
  assert.deepEqual(snapshot, [...trees.values()]);
  assert.equal(await f.session.commit(tx => f.tasks.canReleaseIn(tx, parentId), context), false);
  const { resolve } = await verified(f);
  assert.equal(await resolve(), "removalPending");
  assert.equal((await f.tasks.get(parentId)).state.state, "resolved");
  assert.equal(await f.session.commit(tx => f.tasks.canReleaseIn(tx, parentId), context), true);
  const ledger = async () => (await f.parent(parentId)).retirements?.find(entry => entry.disposition.resourceId === active.id);
  const entry = await ledger();
  assert.ok(entry);
  const grant: CodingRetirementPermissionInput = { grantRef: "separate-retirement", targetDigest: entry.targetDigest,
    observedAt: f.clock.now(), expiresAt: f.clock.now() + 30_000 };
  const trace: string[] = [];
  const plans = new Map<string, CleanupPlan>();
  const spent = new Set<string>();
  const receiver: RetirementHost = {
    async review(command) {
      trace.push(command.type);
      const { record } = command;
      assert.deepEqual(record, { ...active, consumers: [] });
      assert.deepEqual(trees.get(record.id), active);
      if (command.type === "resource_inspect") return { type: "observed", record };
      assert.ok(record.state.state === "ready");
      const plan = { id: randomUUID(), resource_id: record.id, identity: record.state.identity,
        fingerprint: codingDigest(record), path: "/fixture/private/" + record.id };
      plans.set(plan.id, plan);
      return { type: "planned", record: { ...record, state: { state: "retiring", identity: plan.identity, plan_id: plan.id } }, plan };
    },
    async apply(command) {
      trace.push(command.type);
      const { record, plan } = command;
      assert.ok(grant.removal);
      assert.equal(grant.removal.planDigest, codingDigest(plan));
      assert.equal(spent.has(grant.removal.challengeDigest), false);
      spent.add(grant.removal.challengeDigest);
      assert.deepEqual(plan, plans.get(plan.id));
      assert.deepEqual(record.consumers, []);
      const tree = trees.get(record.id);
      assert.ok(tree?.state.state === "ready");
      assert.deepEqual(tree.state.identity, plan.identity);
      assert.deepEqual(record, { ...tree, consumers: [], state: { state: "retiring", identity: plan.identity, plan_id: plan.id } });
      const removed = trees.delete(record.id);
      assert.ok(removed && !trees.has(record.id));
      const permissionDigest = codingDigest(grant);
      return { permissionDigest, proofRef: codingDigest([permissionDigest, [...trees.keys()]]), report: { type: "collected",
        record: { ...record, state: { state: "removed", identity: plan.identity } }, receipt: { status: "completed", worktree_removed: removed,
          branch_deleted: tree.branch, primary_worktree: tree.state.identity.primary, retained_submodules: null, summary: "Fixture retired" } } };
    },
  };
  const route: RetirementRoute = {
    resourceId: active.id, closed: t.signal, current: () => grant,
    async authorizedIn(tx, permissionDigest) {
      if (permissionDigest !== codingDigest(grant)) return false;
      const assignment = await assignmentIn(tx, assignmentId);
      for (const key of assignment.claimKeys) {
        const { claim, reservation } = await reservationIn(tx, assignment, key);
        if (claim.gate?.type !== "managed" || reservation.releaseEvidence.length) return false;
      }
      return assignment.parentId === parentId;
    },
    async confirmOwner(action) {
      if (action === "resource_collect") {
        const attempt = (await ledger())?.attempt;
        assert.equal(attempt?.state.type, "possiblySent");
        assert.equal(attempt?.permissionDigest, codingDigest(grant), "durable exclusion precedes handoff");
      }
      return receiver;
    },
  };
  const install = (patch: Partial<RetirementRoute>) => RetirementAccess.install(f.tasks, f.authority, { ...route, ...patch });
  const access = RetirementAccess.install(f.tasks, f.authority, route);
  const plan = async () => {
    await f.resources.collect(host, access);
    assert.deepEqual(trace, ["resource_inspect", "resource_plan_cleanup"]);
    const reviewed = await f.resources.retirementPlan(active.id);
    assert.ok(reviewed);
    assert.deepEqual(reviewed, plans.get(reviewed.id));
    assert.equal((await ledger())?.attempt, undefined);
    grant.removal = { planDigest: codingDigest(reviewed), challengeDigest: codingDigest(randomUUID()) };
    return reviewed;
  };
  return { ...f, trees, ledger, grant, access, install, route, receiver, trace, plan, resolve };
}

test("a new scope drain fences a reviewed removal even when its independent grant is still current", async t => {
  const f = await fixture(t);
  await f.plan();
  const member = (await f.parent(f.parentId)).assignments[0]; assert.ok(member);
  await beginFenceDrain(f.tasks, f.authority, member.spec.scopes);
  await f.resources.collect(host, f.install({ authorizedIn: async () => true }));
  assert.deepEqual(f.trace, ["resource_inspect", "resource_plan_cleanup"]);
  assert.equal(f.trees.size, 2);
  assert.equal((await f.ledger())?.attempt, undefined);
  assert.equal(codingDeliveryStatus(await f.parent(f.parentId)), "removalPending");
});

test("only exact, independently approved retirement can consume the plan; retention and proof survive reopen", async t => {
  const f = await fixture(t);
  const { resources, access, grant, active, retained } = f;
  await resources.collect(host, forbidden);
  const retainedEntry = (await f.parent(f.parentId)).retirements?.find(item => item.disposition.resourceId === retained.id);
  assert.ok(retainedEntry);
  await resources.collect(host, f.install({ resourceId: retained.id, current: () => ({ ...grant, targetDigest: retainedEntry.targetDigest }) }));
  await resources.collect("other-host", access);
  await resources.collect(host, f.install({ current: () => undefined }));
  for (const denied of [{ ...grant, targetDigest: codingDigest("another") }, { ...grant, expiresAt: f.clock.now() },
    { ...grant, observedAt: f.clock.now() + 1 }, { ...grant, grantRef: "private-grant" }]) {
    await resources.collect(host, f.install({ current: () => denied, authorizedIn: async () => true }));
  }
  assert.deepEqual(f.trace, []);
  assert.deepEqual(await resources.list(), [active, retained]);
  const plan = await f.plan();
  assert.ok(grant.removal);
  const original = { ...grant.removal };
  const substituted = { ...plan, fingerprint: codingDigest("other") };
  grant.removal.planDigest = codingDigest(substituted);
  const [retiring] = await resources.list();
  assert.ok(retiring);
  assert.equal(await access.dispatch(f.tasks, { type: "resource_collect", record: retiring, plan: substituted }), undefined);
  await resources.collect(host, access);
  grant.removal = original;
  await resources.collect(host, f.install({ authorizedIn: async () => false }));
  await resources.collect(host, forbidden);
  assert.equal((await f.ledger())?.attempt, undefined);
  assert.equal(f.trees.size, 2);
  const competing = new ResourceStore(f.session, f.tasks);
  await Promise.all([resources.collect(host, access), competing.collect(host, access)]);
  assert.deepEqual(f.trace, ["resource_inspect", "resource_plan_cleanup", "resource_collect"]);
  assert.deepEqual([...f.trees.keys()], [retained.id]);
  const proof = { type: "proven", proofRef: codingDigest([codingDigest(grant), [retained.id]]) };
  assert.deepEqual((await f.ledger())?.attempt?.state, proof);
  assert.equal(await f.resolve(), "delivered");
  const next = await f.reopen();
  assert.deepEqual((await next.parent(f.parentId)).retirements?.[0]?.attempt?.state, proof);
  assert.equal(codingDeliveryStatus(await next.parent(f.parentId)), "delivered");
  await next.resources.collect(host, RetirementAccess.install(next.tasks, next.authority, f.route));
  const [removed, held] = await next.resources.collect(host, forbidden);
  assert.equal(removed?.state.state, "removed");
  assert.deepEqual(removed?.consumers, []);
  assert.deepEqual(held, retained);
  assert.equal(f.trace.length, 3);
});

const inventoryDoc = defineDoc<{ resources: { record: ResourceRecord; plan: CleanupPlan | null }[] }>({
  kind: "agent.resources", scope: "session", version: 1, initial: () => ({ resources: [] }), checkpointWhen: () => true,
});

const sentFaults = ["lost", "wrong-receipt", "wrong-proof", "partial", "refused"] as const;
for (const fault of [...sentFaults, "revoked", "expired", "changed-task", "owner-unconfirmed", "closed",
  "new-consumer", "changed-identity", "changed-plan"] as const) {
  test("retirement is not repeatable after " + fault, async t => {
    const f = await fixture(t);
    await f.plan();
    let invoked = 0;
    const channel = new AbortController();
    const access = f.install({ closed: channel.signal, async confirmOwner(action, signal) {
      const receiver = await f.route.confirmOwner(action, signal);
      assert.ok(receiver);
      invoked++;
      if (fault === "closed") channel.abort();
      if (fault === "revoked") f.grant.grantRef = "replaced";
      if (fault === "expired") f.clock.advance(30_000);
      if (fault === "changed-task") await f.session.commit(async tx => {
        const stored = await f.tasks.codingIn(tx, f.parentId);
        assert.ok(stored);
        stored.parent.stopped = true;
      }, context);
      if (fault === "new-consumer" || fault === "changed-identity" || fault === "changed-plan") {
        await f.session.commit(async tx => {
          const item = (await tx.doc(inventoryDoc)).resources.find(candidate => candidate.record.id === f.active.id);
          assert.ok(item?.plan && item.record.state.state === "retiring");
          if (fault === "new-consumer") item.record.consumers.push(randomUUID());
          if (fault === "changed-identity") item.record.state.identity.head = codingDigest("updated head");
          if (fault === "changed-plan") item.plan.path = "/fixture/private/different";
        }, context);
      }
      if (fault === "owner-unconfirmed") return;
      return { ...receiver, async apply(command, closed) {
        const result = await receiver.apply(command, closed);
        assert.ok(result && result.report.type === "collected" && result.report.receipt);
        if (fault === "lost") throw new Error("Lost acknowledgement");
        if (fault === "wrong-receipt") result.report.receipt.worktree_removed = false;
        if (fault === "partial" || fault === "refused") result.report.receipt.status = fault;
        if (fault === "wrong-proof") result.permissionDigest = codingDigest("unrelated");
        return result;
      } };
    } });
    const collect = () => f.resources.collect(host, access);
    if (fault === "lost") await assert.rejects(collect(), /Lost acknowledgement/);
    else await collect();
    assert.equal(invoked, 1);
    const sent = sentFaults.some(name => name === fault);
    assert.equal(f.trees.has(f.active.id), !sent);
    if (fault === "lost") await assert.rejects(f.release(), /uncertain removal/);
    const next = await f.reopen();
    const attempt = (await next.parent(f.parentId)).retirements?.[0]?.attempt;
    assert.deepEqual(attempt?.state, { type: "possiblySent" });
    assert.equal(codingDeliveryStatus(await next.parent(f.parentId)), "removalPending");
    assert.equal((await next.tasks.get(f.parentId)).state.state, "resolved");
    await next.resources.collect(host, forbidden);
    const retry = RetirementAccess.install(next.tasks, next.authority, { ...f.route,
      confirmOwner: async () => assert.fail("A stored attempt is not a new permission") });
    const inventory = await next.resources.collect(host, retry);
    assert.equal(inventory[0]?.state.state, "retiring");
    assert.deepEqual(inventory[1], f.retained);
    assert.equal(f.trace.filter(name => name === "resource_collect").length, sent ? 1 : 0);
  });
}

test("dirty, changed and unverified absent inspections cannot become a managed plan or removal", async t => {
  const f = await fixture(t);
  for (const fault of ["changed", "missing", "dirty"] as const) {
    const receiver: RetirementHost = { ...f.receiver, async review(command) {
      assert.ok(command.type === "resource_inspect" && command.record.state.state === "ready");
      const { record } = command, { identity } = command.record.state;
      if (fault === "changed") return { type: "observed", record: { ...record, state: { state: "ready", identity: { ...identity, head: codingDigest("new") } } } };
      if (fault === "missing") return { type: "collected", record: { ...record, state: { state: "removed", identity } }, receipt: null };
      return { type: "observed", record: { ...record, state: { state: "held", identity, reason: "Uncommitted changes" } } };
    } };
    await f.resources.collect(host, f.install({ confirmOwner: async () => receiver }));
    assert.equal((await f.resources.list())[0]?.state.state, fault === "dirty" ? "held" : "ready");
    assert.equal(await f.resources.retirementPlan(f.active.id), null);
    assert.equal((await f.ledger())?.attempt, undefined);
  }
  assert.equal(f.trees.size, 2);
});

test("a scoped legacy allocation pin protects only that allocation after reopen", async t => {
  const f = await database(t);
  const task = await f.tasks.create({ title: "Inspect", outcome: "Inventory two fixture trees" });
  const scoped = worktree(task.id), general = worktree(task.id, "ordinary");
  f.tasks.useLegacyPolicy(f.authority, target => target.type === "worktree" && target.allocation_id === scoped.id
    ? { principal: "fixture", provenance: "legacy", scopes: spec("base").scopes } : "general");
  for (const record of [scoped, general]) {
    await f.resources.allocate({ allocation_id: record.id, task_id: task.id, host_id: host, repository: record.repository, branch: record.branch },
      async () => ({ type: "resource", report: { type: "observed", record } }));
  }
  const actual = await f.resources.list();
  assert.deepEqual(actual, [scoped, general]);
  await f.tasks.update(task.id, item => { item.state = { state: "resolved", evidence: codingDigest(actual) }; });
  const next = await f.reopen();
  const inspected: string[] = [];
  const inventory = await next.resources.collect(host, async command => {
    assert.ok(command.type === "resource_inspect" && command.record.state.state === "ready");
    inspected.push(command.record.id);
    return { type: "resource", report: { type: "observed", record: { ...command.record, state: {
      state: "held", identity: command.record.state.identity, reason: "Still in use" } } } };
  });
  assert.deepEqual(inspected, [general.id]);
  assert.deepEqual(inventory[0], scoped);
  assert.equal(inventory[1]?.state.state, "held");
});
