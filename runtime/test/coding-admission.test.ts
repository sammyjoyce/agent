import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { admitChange, admitChangeIn, afterChangeCommit, changeScopes, claimKey, protectOutside } from "../src/coding/admission.js";
import { offerCodingDecision, readCodingWork, respondCodingDecision } from "../src/coding/decisions.js";
import { assignmentIn, codingClaims, CodingError, codingOpen, parseCoding } from "../src/coding/records.js";
import { beginCodingDrain, completeCodingDrain, reserveLegacy } from "../src/coding/scopes.js";
import { inspectCoding } from "../src/coding/recovery.js";
import { openConversationDatabase } from "../src/conversation-database.js";
import type { CodingChange } from "../src/generated/CodingChange.js";
import type { CodingRequest } from "../src/generated/CodingRequest.js";
import type { CodingScope } from "../src/generated/CodingScope.js";
import { openCoding, producer, request, spec } from "./fixtures/coding-runtime.js";

const head = "a".repeat(40), nextHead = "b".repeat(40);
const change: CodingChange = { forge: "example.invalid", baseRepositoryId: "base", headRepositoryId: "base", baseRef: "main",
  branch: "feature", checkout: "node:checkout-id", pullNumber: 12, head, partition: "team", intent: "repair",
  evidenceId: "check:123", evidenceVersion: "v1", state: "open" };

function plan(origin: string, target = change, paths = ["src/lib"]): CodingRequest {
  const input = request("cause-" + origin, "base");
  input.cause.origin = origin;
  input.title = "Fixture " + origin;
  const scopes: CodingScope[] = [...new Set([target.baseRepositoryId, target.headRepositoryId])].map(repositoryId => ({
    type: "repository", forge: target.forge, repositoryId, branch: target.branch, paths, pulls: [],
  }));
  input.assignments = [{ ...spec("lead"), scopes, ...(target.intent === "review" ? { role: "review", subject: target.head } : {}) }];
  return input;
}

const inventory = ({ token }: { token: string }) => ({ token, inventoryRef: "fixture-inventory", quiescent: true, observedAt: Date.now() } as const);
const scopes = (target = change) => changeScopes(plan("scope", target), target);
const outside = { principal: "external-owner", provenance: "rex:existing", scopes: scopes() };

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "coding-intake-"));
  const app = await openCoding(directory);
  let closed = false;
  const close = async () => { if (!closed) await app.close(); closed = true; };
  t.after(async () => { await close(); await rm(directory, { recursive: true, force: true }); });
  const drain = (set = scopes()) => beginCodingDrain(app.tasks, app.authority, set);
  const manage = async (set = scopes()) => {
    const pending = await drain(set);
    await completeCodingDrain(app.tasks, app.authority, pending, inventory(pending));
  };
  const admit = (origin: string, target = change, input = plan(origin, target)) => admitChange(app.tasks, app.authority, input, target);
  async function report() {
    await close();
    const storage = await SqliteStorage.open(await openConversationDatabase(join(directory, "session.sqlite")));
    try { return await inspectCoding(storage); } finally { await storage.close(context); }
  }
  return { ...app, directory, close, manage, drain, submit: admit, report };
}

test("a fresh inventory covers exactly one drain; neither path can slip a writer into the handoff", async t => {
  const app = await fixture(t);
  const legacy = () => reserveLegacy(app.tasks, app.authority, outside);
  assert.deepEqual(await app.submit("legacy"), { type: "held" });
  const stale = await app.drain(), current = await app.drain();
  await assert.rejects(legacy(), CodingError);
  assert.deepEqual(await app.submit("draining"), { type: "held" });
  for (const bad of [stale, { ...current, keys: current.keys.slice(1) }]) {
    await assert.rejects(completeCodingDrain(app.tasks, app.authority, bad, inventory(bad)), CodingError);
  }
  await assert.rejects(completeCodingDrain(app.tasks, app.authority, current, inventory(stale)), CodingError);
  await assert.rejects(completeCodingDrain(app.tasks, app.authority, current, { ...inventory(current), observedAt: current.since - 1 }), CodingError);
  await completeCodingDrain(app.tasks, app.authority, current, inventory(current));
  const [denied, allowed] = await Promise.allSettled([legacy(), app.submit("managed")]);
  assert.equal(denied.status, "rejected");
  assert.ok(allowed.status === "fulfilled" && allowed.value.type === "created");
  await assert.rejects(app.admit(plan("bypass")), CodingError);
  assert.deepEqual(await app.submit("legacy"), { type: "replayed", original: { type: "held" } });
  const again = await app.drain();
  await assert.rejects(completeCodingDrain(app.tasks, app.authority, again, inventory(again)), CodingError);
  assert.deepEqual(await app.submit("late"), { type: "held" });
  assert.equal((await app.live()).length, 1);
});

test("legacy wins before the drain, or is excluded after it; inventory cannot erase a prior writer", async t => {
  const app = await fixture(t);
  const claimed = reserveLegacy(app.tasks, app.authority, outside);
  const [reservation, drain] = await Promise.allSettled([claimed, app.drain()]);
  assert.deepEqual(reservation, { status: "fulfilled", value: "reserved" });
  assert.equal(drain.status, "fulfilled");
  await assert.rejects(completeCodingDrain(app.tasks, app.authority, drain.value, inventory(drain.value)), CodingError);
  assert.deepEqual(await app.submit("chat"), { type: "held" });
  assert.equal((await app.tasks.list()).length, 0);
  const report = await app.report();
  assert.deepEqual(report.holds.map(item => item.reason), ["protected_claim", "protected_claim"]);
});

test("the same legacy launch reservation has one winner across racing requests", async t => {
  const app = await fixture(t);
  const claims = await Promise.all([reserveLegacy(app.tasks, app.authority, outside), reserveLegacy(app.tasks, app.authority, outside)]);
  assert.deepEqual(claims.sort(), ["replayed", "reserved"]);
  assert.equal((await app.live()).length, 0);
});

test("one Pi commit owns the parent and first fact; rollback leaves no launch or receipt", async t => {
  const app = await fixture(t);
  await app.manage();
  await app.tasks.prepare();
  const input = plan("poll");
  await assert.rejects(app.session.commit(async tx => {
    await admitChangeIn(tx, app.tasks, app.authority, input, change);
    throw new Error("source checkpoint moved");
  }, context), /source checkpoint/u);
  assert.deepEqual(await app.tasks.list(), []);
  assert.equal((await app.live()).length, 0);
  const stage = await app.session.commit(tx => admitChangeIn(tx, app.tasks, app.authority, input, change), context);
  afterChangeCommit(app.tasks, stage);
  assert.equal(stage.result.type, "created");
  const task = await app.tasks.get(stage.result.parentId);
  assert.equal((await app.tasks.conversation(task.conversation_id)).id.toString(), task.conversation_id);
  assert.deepEqual(task.pending, []);
  assert.equal("coding" in task, false);
  assert.deepEqual(await app.submit("poll"), { type: "replayed", original: stage.result });
  for (const input of [{ ...plan("poll"), attachmentRefs: ["different"] }, { ...plan("poll"), isolation: "other" }]) {
    await assert.rejects(app.submit("poll", change, input), CodingError);
  }
  await assert.rejects(app.submit("poll", { ...change, partition: "other" }), CodingError);
  assert.equal(app.faux.state.callCount, 0);
});

test("racing origins share one lead, retain separate findings and replay without another supervisor after reopen", async t => {
  const app = await fixture(t);
  await app.manage();
  const origins = ["chat", "manual", "job", "poll", "webhook", "feedback"];
  const results = await Promise.all(origins.map(origin => app.submit(origin)));
  const lead = results.find(result => result.type === "created"); assert.ok(lead);
  assert.deepEqual(results.map(item => item.type).sort(), ["created", ...Array(5).fill("joined")]);
  for (const item of results) assert.ok((item.type === "joined" || item.type === "created") && item.parentId === lead.parentId);
  assert.equal((await app.assignment(lead.assignmentId)).facts.length, 1);
  const second = { ...change, evidenceId: "check:124" };
  const joined = await app.submit("another-finding", second);
  assert.equal(joined.type, "joined");
  await app.parked(lead.assignmentId);
  const assignment = await app.assignment(lead.assignmentId);
  assert.equal(assignment.processedRev, 2);
  assert.equal((await app.submit("revision", { ...second, evidenceVersion: "v2" })).type, "joined");
  assert.equal((await app.submit("new-head", { ...second, head: nextHead })).type, "joined");
  await app.parked(lead.assignmentId, 1, 2);
  assert.equal((await app.assignment(lead.assignmentId)).facts.length, 4);
  assert.equal((await app.parent(lead.parentId)).intake?.length, 9);
  assert.equal((await app.live()).length, 1);
  assert.equal((await app.tasks.list()).length, 1);
  assert.equal(app.faux.state.callCount, 0);
  const report = await app.report();
  assert.deepEqual(report.holds.map(item => item.reason), ["protected_claim", "protected_claim"]);
  const reopened = await openCoding(app.directory);
  try {
    const replay = await admitChange(reopened.tasks, reopened.authority, plan("another-finding", second), second);
    assert.deepEqual(replay, { type: "replayed", original: joined });
    assert.equal((await reopened.assignment(lead.assignmentId)).facts.length, 4);
    assert.equal((await reopened.live()).length, 1);
  } finally { await reopened.close(); }
});

test("a new authenticated head supersedes an outstanding question even if the old commit returns", async t => {
  const app = await fixture(t);
  await app.manage();
  const input = plan("chat");
  const member = input.assignments[0]; assert.ok(member);
  member.subject = head;
  const lead = await app.submit("chat", change, input); assert.ok(lead.type === "created");
  const { parentId, assignmentId } = lead;
  await app.parked(assignmentId);
  await app.session.commit(async tx => { (await assignmentIn(tx, assignmentId)).activeAttemptRefs.push(producer.attempt); }, context);
  const lane = { coordinator: input.cause.coordinator, lane: "owner", epoch: "7" };
  const access = { authority: app.authority, current: () => ({ ...lane, principal: input.cause.principal,
    isolation: input.isolation, destination: input.destination }) };
  const digest = "d".repeat(64);
  const decisionId = await offerCodingDecision(app.tasks, access, { parentId, assignmentId, producer,
    revision: 1, activation: 1, writerGeneration: 1, turnId: "turn", nativeRequestId: "choice", head, digest,
    action: "runChecks", choices: ["approveOnce", "decline"], expiresAt: app.clock.now() + 60_000, version: 1 });
  const reply = { ...lane, parentId, assignmentId, decisionId, requestId: "reply", expectedRevision: 1,
    expectedVersion: 1, digest, choice: "approveOnce" } as const;
  assert.equal((await readCodingWork(app.tasks, access))[0]?.questions.length, 1);
  for (const [source, current] of [["poll", nextHead], ["webhook", head]] as const) {
    const result = await app.submit(source, { ...change, head: current });
    assert.ok(result.type === "joined" && result.assignmentId === assignmentId);
    await assert.rejects(respondCodingDecision(app.tasks, access, reply), CodingError);
    assert.deepEqual((await readCodingWork(app.tasks, access))[0]?.questions, []);
    assert.equal((await app.parent(parentId)).assignments[0]?.spec.subject, current);
  }
  assert.deepEqual((await app.assignment(assignmentId)).operationKeys, []);
  assert.deepEqual((await app.report()).holds.map(item => item.reason), ["protected_claim", "protected_claim", "unverified_instance"]);
});

test("joining a change never discloses another delivery conversation", async t => {
  const app = await fixture(t);
  await app.manage();
  assert.equal((await app.submit("chat")).type, "created");
  assert.deepEqual(await app.submit("alternate", change, { ...plan("alternate"), destination: "private-other" }), { type: "held" });
});

test("authenticated outside ownership and private conflicts reveal no lead, even on retry", async t => {
  const app = await fixture(t);
  await app.manage();
  await app.tasks.prepare();
  const protectedLead = protectOutside(app.session, outside);
  const results = await Promise.all(["manual", "source", "job", "feedback"].map(origin => app.submit(origin)));
  await protectedLead;
  for (const result of results) assert.deepEqual(result, { type: "held" });
  assert.equal((await app.live()).length, 0);
  assert.deepEqual((await app.report()).holds.map(item => item.reason), ["protected_claim", "protected_claim"]);
});

test("reopen between commit and the caller's hook recovers the same assignment and consumes an early finding", async t => {
  const app = await fixture(t);
  await app.manage();
  await app.tasks.prepare();
  const staged = await app.session.commit(tx => admitChangeIn(tx, app.tasks, app.authority, plan("original"), change), context);
  assert.equal(staged.result.type, "created");
  await app.close();
  const next = await openCoding(app.directory);
  try {
    const duplicate = await admitChange(next.tasks, next.authority, plan("original"), change);
    assert.deepEqual(duplicate, { type: "replayed", original: staged.result });
    const second = { ...change, evidenceId: "review:early" };
    assert.equal((await admitChange(next.tasks, next.authority, plan("poll", second), second)).type, "joined");
    await next.parked(staged.result.assignmentId);
    const saved = await next.assignment(staged.result.assignmentId);
    assert.equal(saved.processedRev, 2);
    assert.equal((await next.live()).length, 1);
    assert.equal(next.faux.state.callCount, 0);
  } finally { await next.close(); }
});

test("a partially enabled fork and an occupied device cannot leave a second writer or partial claims", async t => {
  const app = await fixture(t);
  const fork = { ...change, headRepositoryId: "fork" }, other = { ...fork, checkout: "node:other", branch: "other", pullNumber: 13 };
  const device = { type: "device", key: "fixture-tablet" } as const;
  const all = [...scopes(fork), ...scopes(other), device];
  await app.manage(all.filter(scope => scope.type !== "repository" || scope.repositoryId !== "fork"));
  assert.deepEqual(await app.submit("not-yet", fork), { type: "held" });
  await app.manage(all.filter(scope => scope.type === "repository" && scope.repositoryId === "fork"));
  const first = plan("one", fork), second = plan("two", other, ["disjoint"]);
  first.assignments[0]?.scopes.push(device);
  second.assignments[0]?.scopes.push(device);
  const results = await Promise.all([app.submit("one", fork, first), app.submit("two", other, second)]);
  assert.deepEqual(results.map(result => result.type).sort(), ["created", "held"]);
  assert.equal((await app.live()).length, 1);
  assert.deepEqual((await app.report()).holds.map(row => row.reason), Array(4).fill("protected_claim"));
});

test("a fork gains a PR and a checkout alias without releasing its previous reservations", async t => {
  const app = await fixture(t);
  const before = { ...change, headRepositoryId: "fork" }; delete before.pullNumber;
  const published = { ...before, pullNumber: 41, checkout: "node:new-checkout" };
  const other = { ...published, branch: "other", pullNumber: 42, checkout: "node:third" };
  await app.manage([...scopes(before), ...scopes(published), ...scopes(other)]);
  const lead = await app.submit("chat", before); assert.equal(lead.type, "created");
  assert.deepEqual(await app.submit("poll", published), { type: "joined", parentId: lead.parentId, assignmentId: lead.assignmentId });
  const parent = await app.parent(lead.parentId), member = parent.assignments[0]; assert.ok(member);
  assert.equal(member.claimKeys.length, 4);
  assert.deepEqual((await app.assignment(member.id)).claimKeys, member.claimKeys);
  assert.equal((await app.assignment(member.id)).facts.length, 1);
  const aliases = member.spec.scopes.filter(scope => scope.type === "repository");
  assert.deepEqual(aliases.map(scope => [scope.repositoryId, scope.pulls]), [["base", [41]], ["fork", []]]);
  for (const target of [{ ...other, checkout: before.checkout }, { ...other, checkout: published.checkout },
    { ...other, pullNumber: 41 }, { ...other, branch: before.branch }, { ...other, checkout: before.checkout.toUpperCase() }]) {
    const origin = target.checkout + target.branch + target.pullNumber;
    assert.deepEqual(await app.submit(origin, target, plan(origin, target, ["other"])), { type: "held" });
  }
  for (const paths of [["SRC/LIB/child"], ["src"], []]) {
    const origin = "overlap" + paths.join("");
    assert.deepEqual(await app.submit(origin, other, plan(origin, other, paths)), { type: "held" });
  }
  assert.equal((await app.submit("independent", other, plan("independent", other, ["src/library"]))).type, "created");
  const report = await app.report();
  assert.equal(report.assignments, 2);
  assert.deepEqual(report.holds.map(item => item.reason), Array(7).fill("protected_claim"));
});

test("new intent, other principals and other privacy partitions cannot take over a lead", async t => {
  const app = await fixture(t);
  await app.manage();
  const lead = await app.submit("chat"); assert.equal(lead.type, "created");
  const stranger = plan("private"); stranger.cause.principal = "stranger";
  const coordinator = plan("foreign"); coordinator.cause.coordinator = "other";
  for (const input of [stranger, coordinator, { ...plan("different"), isolation: "private-side-chat" }]) {
    assert.deepEqual(await app.submit(input.cause.origin, change, input), { type: "held" });
  }
  assert.deepEqual(await app.submit("partition", { ...change, partition: "private" }), { type: "held" });
  assert.deepEqual(await app.submit("intent", { ...change, state: "merged", intent: "postMerge" }), { type: "held" });
  assert.equal((await app.parent(lead.parentId)).intake?.length, 1);
  assert.equal((await app.live()).length, 1);
});

test("closed is not merged, stale reviews launch nothing and only immutable read-only inputs bypass a writer", async t => {
  const app = await fixture(t);
  await app.manage();
  const review: CodingChange = { ...change, intent: "review", readOnlyRef: "snapshot:locked", state: "closed" };
  const stale = { ...review, state: "merged" } as const;
  assert.deepEqual(await app.submit("stale", stale), { type: "obsolete" });
  assert.deepEqual(await app.submit("stale", stale), { type: "replayed", original: { type: "obsolete" } });
  assert.equal((await app.live()).length, 0);
  assert.equal((await app.submit("writer")).type, "created");
  const bad = { ...review }; delete bad.readOnlyRef;
  await assert.rejects(app.submit("unconfined", bad), CodingError);
  await assert.rejects(app.submit("moving", review, plan("moving", { ...review, head: nextHead })), CodingError);
  const mutable = plan("checkout", review); mutable.assignments[0]?.scopes.push({ type: "checkout", key: review.checkout });
  await assert.rejects(app.submit("checkout", review, mutable), CodingError);
  assert.equal((await app.submit("independent", review)).type, "created");
  assert.equal((await app.submit("duplicate", review)).type, "joined");
  assert.equal((await app.live()).length, 2);
  assert.deepEqual((await app.report()).holds.map(item => item.reason), Array(3).fill("protected_claim"));
});

test("lost open membership, aliases or receipts cannot be replayed as permission after restart", async t => {
  for (const loss of ["open", "alias", "link"] as const) {
    const app = await fixture(t);
    const other = { ...change, checkout: "node:other", branch: "other" };
    await app.manage([...scopes(), ...scopes(other)]);
    const lead = await app.submit("lead"); assert.equal(lead.type, "created");
    await app.parked(lead.assignmentId);
    await app.session.commit(async tx => {
      const owner = await app.tasks.codingIn(tx, lead.parentId); assert.ok(owner);
      if (loss === "open") (await tx.doc(codingOpen)).assignments.length = 0;
      if (loss === "alias") {
        const scope = owner.parent.assignments[0]?.spec.scopes[0]; assert.ok(scope);
        const claim = parseCoding("claim", await codingClaims.valueIn(tx, claimKey(scope)));
        const held = claim.reservations[0]; assert.ok(held?.scope.type === "repository");
        held.scope.pulls.length = 0;
      }
      if (loss === "link") delete owner.parent.intake;
    }, context);
    if (loss === "alias") await assert.rejects(app.submit("new", other, plan("new", other, ["unrelated"])), CodingError);
    await assert.rejects(app.submit("poll"), CodingError);
    assert.ok((await app.report()).holds.some(item => item.reason === "missing_link"), loss);
    const held = await openCoding(app.directory);
    try { await assert.rejects(admitChange(held.tasks, held.authority, plan("retry"), change), CodingError); }
    finally { await held.close(); }
  }
});
