import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { protectOutside } from "../src/coding/admission.js";
import { recordCodingFact } from "../src/coding/facts.js";
import { assignmentIn, codingClaims, codingDigest, CodingError, parseCoding, retainOperationIn } from "../src/coding/records.js";
import { beginCodingDrain } from "../src/coding/scopes.js";
import { recoverAborted } from "../src/coding/supervisor.js";
import type { CodingScope } from "../src/generated/CodingScope.js";
import type { EffectReceipt } from "../src/generated/EffectReceipt.js";
import { counterFixture, counterLog, counterRoute } from "./fixtures/counter-receiver.js";
import { fact, openCoding } from "./fixtures/coding-runtime.js";
import { counterPlan } from "./fixtures/coding-counter.js";

type App = Awaited<ReturnType<typeof counterFixture>>;

function deferred<T>() {
  let resolve: (value: T) => void, reject: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve: (value: T) => resolve(value), reject: (reason: unknown) => reject(reason) };
}

async function sandbox(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "coding-counter-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function held(app: App) {
  const operation = await app.operation();
  const assignment = await app.assignment(app.assignmentId);
  const member = (await app.parent(app.parentId)).assignments[0]; assert.ok(member);
  assert.deepEqual(assignment.operationKeys, [operation.key]);
  assert.deepEqual(assignment.claimKeys, member.claimKeys);
  assert.equal(assignment.claimKeys.length, 3);
  for (const [index, key] of assignment.claimKeys.entries()) {
    const claim = parseCoding("claim", await codingClaims.get(app.session, key));
    const scope: CodingScope | undefined = member.spec.scopes[index]; assert.ok(scope);
    assert.deepEqual(claim.reservations, [{ holder: { type: "assignment", role: "writer", assignmentId: assignment.id,
      parentId: app.parentId, writerGeneration: 1 }, scope, operationKeys: [operation.key], releaseEvidence: [] }]);
    await assert.rejects(protectOutside(app.session, { principal: "other", provenance: key, scopes: [scope] }), CodingError);
  }
  assert.deepEqual(assignment.proofRefs, []);
  assert.deepEqual((await app.parent(app.parentId)).acceptedEvidence, []);
  assert.deepEqual(app.reports, []);
  assert.equal(app.faux.state.callCount, 0);
  return operation;
}

async function wake(app: App, next: number) {
  await recordCodingFact(app.session, fact(app.assignmentId, next));
  await app.parked(app.assignmentId, 1, next + 1);
}

for (const epoch of [1, null]) {
  test(`a ${epoch ? "replicated" : "local"} counter consumes one slot, one receipt and no model turn across replay`, async t => {
    const directory = await sandbox(t);
    const app = await counterFixture(directory, { route: counterRoute(epoch) });
    const checkpoints: string[] = [];
    const observer = app.session.observeCommits({ advance({ changes }) {
      for (const change of changes) {
        if (change.type !== "task" || change.value.state.status !== "running") continue;
        const checkpoint = parseCoding("checkpoint", change.value.state.checkpoint);
        checkpoints.push(checkpoint.phase === "act" ? checkpoint.key : checkpoint.phase);
      }
    }, end() {} });
    const ids = await Promise.all([app.admit(app.input), app.admit(structuredClone(app.input))]);
    assert.deepEqual(ids, [app.parentId, app.parentId]);
    await app.parked(app.assignmentId);
    observer.detach();
    const original = await held(app);
    assert.deepEqual(checkpoints, ["inspect", original.key, "park"]);
    const { events, receipts } = app.log();
    assert.deepEqual(events, epoch ? ["confirm", "prepare", "confirm", "apply"] : ["prepare", "apply"]);
    assert.equal(receipts.length, 1);
    const receipt = receipts[0], first = original.ordinals[0]; assert.ok(receipt && first?.counter);
    assert.equal(first.disposition, "accepted");
    assert.equal(first.challengeDigest, receipt.challenge_digest);
    assert.equal(first.counter.receiverBoot, receipt.receiver_boot);
    assert.deepEqual(first.counter.target, receipt.target);
    assert.deepEqual(first.receiptRefs, [receipt.receipt_id]);
    assert.deepEqual(first.verificationRefs, []);
    assert.equal(receipt.target.grant_digest, codingDigest(app.grant));
    assert.equal(receipt.target.expected_revision, 1);
    await assert.rejects(app.hosts.call(77, { type: "on_node", host_id: app.route.host_id,
      command: { type: "prepare", target: receipt.target } }), /requires a supervisor/);
    assert.deepEqual(app.log().events, events);
    const nonce = app.nonce(); assert.ok(nonce);
    await app.close();
    const db = await readFile(join(directory, "session.sqlite"));
    assert.equal(db.includes(nonce), false);
    assert.equal(db.includes(JSON.stringify(app.grant)), false);
    const reopened = await counterFixture(directory, { route: counterRoute(epoch === null ? null : 2) });
    try {
      assert.equal(await reopened.admit(reopened.input), app.parentId);
      await assert.rejects(reopened.admit({ ...reopened.input, grantRef: "different-content" }), CodingError);
      await assert.rejects(reopened.session.commit(tx => retainOperationIn(tx, reopened.tasks,
        { ...original, payloadDigest: "d".repeat(64) }), context), CodingError);
      await wake(reopened, 1);
      assert.deepEqual(await held(reopened), original);
      assert.deepEqual(reopened.log(), { events, receipts });
    } finally { await reopened.close(); }
  });
}

test("a drained scope cannot regain permission when a grant appears on reopen", async t => {
  const directory = await sandbox(t);
  const route = counterRoute(null);
  const { input, assignmentId } = counterPlan(route);
  const original = await openCoding(directory);
  try {
    await original.admit(input);
    await original.parked(assignmentId);
    const member = input.assignments[0]; assert.ok(member);
    await beginCodingDrain(original.tasks, original.authority, member.scopes);
  } finally { await original.close(); }
  const next = await counterFixture(directory, { route });
  try {
    next.clock.advance(600_001);
    next.session.resume();
    await next.parked(assignmentId, 1, 2);
    assert.deepEqual(next.log().events, []);
    assert.deepEqual((await next.assignment(assignmentId)).operationKeys, []);
  } finally { await next.close(); }
});

test("the ordinary supervisor cannot turn a matching request into authority", async t => {
  const directory = await sandbox(t);
  const app = await openCoding(directory);
  const { input, assignmentId } = counterPlan(counterRoute());
  try {
    await app.admit(input);
    await app.parked(assignmentId);
    assert.deepEqual((await app.assignment(assignmentId)).operationKeys, []);
    assert.deepEqual(counterLog(directory).events, []);
  } finally { await app.close(); }
});

test("a private grant bound to another session or a different request cannot prepare", async t => {
  const foreign = await openCoding(await sandbox(t));
  const route = counterRoute(null);
  const { input, assignmentId, grant, attemptId } = counterPlan(route);
  let calls = 0;
  try {
    for (const scope of ["different-session", "different-request"]) {
      const app = await openCoding(await sandbox(t), undefined, undefined, undefined, tasks => ({
        tasks: scope === "different-session" ? foreign.tasks : tasks, route, grant, attemptId, closed: new AbortController().signal,
        async call() { calls++; return { type: "failed", message: "Not allowed" }; },
      }));
      try {
        await app.admit(scope === "different-request" ? { ...input, isolation: "other" } : input);
        await app.parked(assignmentId);
        assert.deepEqual((await app.assignment(assignmentId)).operationKeys, []);
        assert.equal(calls, 0);
      } finally { await app.close(); }
    }
  } finally { await foreign.close(); }
});

for (const point of ["before-claim", "claim-callback", "stored-before-resolution", "apply-gate", "before-consumption",
  "consumed-before-reply", "receipt-callback", "receipt-stored"]) {
  test(`SIGKILL at ${point} reopens the durable slot without a second Apply`, { timeout: 30_000 }, async t => {
    const directory = await sandbox(t);
    const script = fileURLToPath(new URL("./fixtures/counter-kill-child.js", import.meta.url));
    const child = spawn(process.execPath, ["--no-warnings", script, directory, point], { signal: t.signal });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const signal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
      child.once("error", reject); child.once("close", (_code, signal) => resolve(signal));
    });
    assert.equal(signal, "SIGKILL", stderr);
    assert.equal(stdout, point);
    const preClaim = point === "before-claim" || point === "claim-callback";
    const consumed = ["consumed-before-reply", "receipt-callback", "receipt-stored"].includes(point);
    const before = counterLog(directory);
    assert.equal(before.receipts.length, consumed ? 1 : 0);
    const sent = before.events.filter(event => event === "apply").length;
    assert.equal(sent, consumed || point === "before-consumption" ? 1 : 0);
    const app = await counterFixture(directory, { route: counterRoute(2) });
    try {
      const saved = await app.operation();
      assert.deepEqual(saved.ordinals.map(entry => entry.disposition), preClaim ? [] : [point === "receipt-stored" ? "accepted" : "attempting"]);
      app.session.resume();
      await app.parked(app.assignmentId);
      const recovered = await held(app);
      const first = recovered.ordinals[0]; assert.ok(first);
      assert.equal(first.disposition, preClaim || point === "receipt-stored" ? "accepted" : consumed ? "observed" : "unknown");
      assert.equal(first.epoch, preClaim ? "2" : "1");
      const after = app.log();
      assert.deepEqual(after.events.slice(before.events.length), preClaim ? ["confirm", "prepare", "confirm", "apply"] :
        point === "receipt-stored" ? [] : ["confirm", "inspect_effect"]);
      assert.equal(after.receipts.length, preClaim || consumed ? 1 : 0);
      assert.deepEqual(first.receiptRefs, after.receipts.map(receipt => receipt.receipt_id));
      await wake(app, 1);
      assert.deepEqual((await app.operation()).ordinals, recovered.ordinals);
      assert.equal(app.log().events.filter(event => event === "apply").length, preClaim ? 1 : sent);
      assert.deepEqual(app.log().receipts, after.receipts);
    } finally { await app.close(); }
  });
}

for (const invalidation of ["stop", "activation", "revision", "drain", "budget", "fact", "capacity", "membership", "policy", "claim", "expiry"]) {
  test(`the immediate claim rechecks ${invalidation} after preparation`, async t => {
    const directory = await sandbox(t);
    const pending = deferred<() => void>();
    const app = await counterFixture(directory, { frame(command, respond) {
      if (command.type === "prepare") pending.resolve(respond);
      else respond();
    } });
    try {
      await app.admit(app.input);
      const respond = await pending.promise;
      if (invalidation === "fact") await recordCodingFact(app.session, fact(app.assignmentId, 1));
      else if (invalidation === "expiry") app.clock.advance(10_000);
      else if (invalidation === "policy") app.revoke();
      else await app.session.commit(async tx => {
        const saved = await app.tasks.codingIn(tx, app.parentId); assert.ok(saved);
        const assignment = await assignmentIn(tx, app.assignmentId);
        const { parent } = saved;
        if (invalidation === "stop") parent.stopped = true;
        if (invalidation === "revision") parent.revision++;
        if (invalidation === "activation") parent.activation++;
        if (invalidation === "drain") assignment.desired = "drain";
        if (invalidation === "budget") parent.budgetRef = "refused";
        if (invalidation === "membership") {
          const first = parent.assignments[0]; assert.ok(first);
          parent.assignments.push({ ...first, id: "not-yet-seeded" });
        }
        if (invalidation === "capacity") assignment.activeAttemptRefs.push("another-writer");
        if (invalidation === "claim") {
          const key = assignment.claimKeys[0]; assert.ok(key);
          const claim = parseCoding("claim", await codingClaims.valueIn(tx, key));
          const holder = claim.reservations[0]; assert.ok(holder);
          holder.operationKeys.push("different-operation");
        }
      }, context);
      respond();
      await app.parked(app.assignmentId);
      assert.deepEqual((await app.operation()).ordinals, []);
      assert.deepEqual(app.log().events, ["confirm", "prepare"]);
    } finally { await app.close(); }
  });
}

for (const reason of ["expired", "changed-route", "revoked", "stopped", "draining", "gate-refused"]) {
  test(`an Apply ${reason} while awaiting confirmation cannot pass the handoff`, async t => {
    const directory = await sandbox(t);
    const waiting = deferred<void>(), release = deferred<void>();
    const app = await counterFixture(directory, { confirm: async round => {
      if (round === 2) { waiting.resolve(); await release.promise; }
    } });
    await app.admit(app.input);
    await waiting.promise;
    assert.equal((await app.operation()).ordinals[0]?.disposition, "attempting");
    if (reason === "changed-route") app.route.connection_id = randomUUID();
    if (reason === "revoked") app.revoke();
    if (reason === "expired") app.clock.advance(10_000);
    if (reason === "draining") {
      const member = app.input.assignments[0]; assert.ok(member);
      await beginCodingDrain(app.tasks, app.authority, member.scopes);
    }
    if (reason === "stopped") await app.session.commit(async tx => {
      const saved = await app.tasks.codingIn(tx, app.parentId); assert.ok(saved);
      saved.parent.stopped = true;
    }, context);
    if (reason === "gate-refused") release.reject(new Error("Owner fenced"));
    else release.resolve();
    await app.parked(app.assignmentId);
    assert.equal((await held(app)).ordinals[0]?.disposition, "unknown");
    assert.deepEqual(app.log().events, ["confirm", "prepare", "confirm"]);
    await app.close();
    const next = await counterFixture(directory, { route: counterRoute(2) });
    try {
      await wake(next, 1);
      assert.equal((await held(next)).ordinals[0]?.disposition, "unknown");
      assert.deepEqual(next.log().events.slice(3), ["confirm", "inspect_effect"]);
    } finally { await next.close(); }
  });
}

test("a reconnect during inspection preserves the receipt for the route that was queried", async t => {
  const directory = await sandbox(t);
  const consumed = deferred<EffectReceipt>();
  const old = await counterFixture(directory, { consumed: receipt => consumed.resolve(receipt) });
  await old.admit(old.input);
  const receipt = await consumed.promise;
  old.hosts.finish(1);
  await old.parked(old.assignmentId);
  await old.close();

  const route = counterRoute(2);
  const next = await counterFixture(directory, { route, inspectOnly: true, frame(command, respond) {
    assert.equal(command.type, "inspect_effect");
    route.connection_id = randomUUID();
    respond();
  } });
  try {
    await wake(next, 1);
    const dispatch = (await held(next)).ordinals[0]; assert.ok(dispatch);
    assert.equal(dispatch.disposition, "observed");
    assert.deepEqual(dispatch.receiptRefs, [receipt.receipt_id]);
    assert.deepEqual(next.log().receipts, [receipt]);
  } finally { await next.close(); }
});

test("a late old-owner Apply after a negative inspection can still be observed only once", async t => {
  const directory = await sandbox(t);
  const pending = deferred<() => void>();
  const old = await counterFixture(directory, { frame(command, respond) {
    if (command.type === "apply") pending.resolve(respond);
    else respond();
  } });
  await old.admit(old.input);
  const deliver = await pending.promise;
  old.hosts.finish(1);
  await old.parked(old.assignmentId);
  await old.close();
  const next = await counterFixture(directory, { route: counterRoute(2) });
  try {
    await wake(next, 1);
    assert.equal((await held(next)).ordinals[0]?.disposition, "unknown");
    assert.deepEqual(next.log().receipts, []);
    deliver();
    await wake(next, 2);
    const dispatch = (await held(next)).ordinals[0]; assert.ok(dispatch);
    assert.equal(dispatch.disposition, "observed");
    assert.equal(dispatch.epoch, "1");
    assert.equal(next.log().receipts.length, 1);
    assert.deepEqual(dispatch.receiptRefs, next.log().receipts.map(item => item.receipt_id));
    assert.deepEqual(next.log().events, ["confirm", "prepare", "confirm", "apply", "confirm", "inspect_effect", "confirm", "inspect_effect"]);
  } finally { await next.close(); }
});

for (const phase of ["claim", "receipt"]) {
  test(`a failed ${phase} commit can hide durable history but cannot issue permission`, async t => {
    const directory = await sandbox(t);
    const app = await counterFixture(directory, { wrap(storage) {
      const commit = storage.commit.bind(storage);
      storage.commit = async (...args) => {
        const result = await commit(...args);
        if (JSON.stringify(args[0]).includes(phase === "claim" ? '"attempting"' : '"accepted"')) throw new Error("Lost SQLite reply");
        return result;
      };
      return storage;
    } });
    await app.admit(app.input);
    assert.equal((await app.session.closed).kind, "failed");
    assert.equal(app.log().receipts.length, phase === "claim" ? 0 : 1);
    const reopened = await counterFixture(directory, { route: counterRoute(2) });
    try {
      reopened.session.resume();
      await reopened.parked(reopened.assignmentId);
      assert.equal((await held(reopened)).ordinals[0]?.disposition, phase === "claim" ? "unknown" : "accepted");
      assert.deepEqual(reopened.log().events, phase === "claim" ? ["confirm", "prepare", "confirm", "inspect_effect"] :
        ["confirm", "prepare", "confirm", "apply"]);
    } finally { await reopened.close(); }
  });
}

for (const reason of ["lost-reply", "not-started", "forged", "stale-intent", "stale-owner"]) {
  test(`a ${reason} result cannot authorize another dispatch or verify current intent`, async t => {
    const directory = await sandbox(t);
    const pending = deferred<{ receipt: EffectReceipt; call: string }>();
    const app = await counterFixture(directory, { consumed: (receipt, call) => pending.resolve({ receipt, call }) });
    await app.admit(app.input);
    const { receipt, call } = await pending.promise;
    if (reason === "lost-reply") app.hosts.finish(1);
    if (reason === "not-started") app.hosts.reply(1, call, { type: "failed", message: "Rejected duplicate", delivery: "not_started" });
    if (reason === "forged") app.hosts.reply(1, call, { type: "applied", receipt: { ...receipt, receiver_boot: randomUUID() } });
    if (reason === "stale-owner") {
      app.route.owner_epoch = 2;
      app.hosts.reply(1, call, { type: "applied", receipt });
    }
    if (reason === "stale-intent") {
      await app.session.commit(async tx => {
        const saved = await app.tasks.codingIn(tx, app.parentId); assert.ok(saved);
        saved.parent.activation++;
      }, context);
      app.hosts.reply(1, call, { type: "applied", receipt });
    }
    await app.parked(app.assignmentId);
    const stale = reason === "stale-intent" || reason === "stale-owner";
    assert.equal((await held(app)).ordinals[0]?.disposition, stale ? "observed" : "unknown");
    assert.equal(app.hosts.reply(1, call, { type: "applied", receipt }), false);
    await app.close();
    const next = await counterFixture(directory, { route: counterRoute(2), inspectOnly: true });
    try {
      await wake(next, 1);
      const dispatch = (await held(next)).ordinals[0]; assert.ok(dispatch);
      assert.equal(dispatch.disposition, "observed");
      assert.deepEqual(dispatch.receiptRefs, [receipt.receipt_id]);
      assert.deepEqual(next.log().receipts, [receipt]);
      assert.deepEqual(next.log().events.slice(4), stale ? [] : ["confirm", "inspect_effect"]);
    } finally { await next.close(); }
  });
}

test("an Apply interrupted in flight leaves a receipt for a draining replacement, not a new permit", async t => {
  const directory = await sandbox(t);
  const pending = deferred<() => void>();
  const interrupted = deferred<void>();
  const app = await counterFixture(directory, { cancel: interrupted.resolve, frame(command, respond) {
    if (command.type === "apply") pending.resolve(respond);
    else respond();
  } });
  await app.admit(app.input);
  const deliver = await pending.promise;
  const [task] = await app.live(); assert.ok(task);
  const abort = app.session.abortTask(task.id, context);
  await interrupted.promise;
  deliver();
  await abort;
  assert.equal((await app.session.waitForTask(task.id, context)).state.outcome.status, "aborted");
  await app.close();
  const next = await counterFixture(directory, { route: counterRoute(2) });
  try {
    assert.equal((await held(next)).ordinals[0]?.disposition, "attempting");
    assert.ok(await recoverAborted(next.tasks, next.authority, next.assignmentId, 1));
    await next.parked(next.assignmentId, 2);
    const first = (await held(next)).ordinals[0]; assert.ok(first);
    assert.equal(first.disposition, "observed");
    assert.deepEqual(first.receiptRefs, next.log().receipts.map(item => item.receipt_id));
    assert.deepEqual(next.log().events, ["confirm", "prepare", "confirm", "apply", "confirm", "inspect_effect"]);
  } finally { await next.close(); }
});

for (const interruption of ["shutdown", "abort"]) {
  test(`${interruption} after the claim loses permission and retains the exclusions`, async t => {
    const directory = await sandbox(t);
    const waiting = deferred<void>(), release = deferred<void>();
    const app = await counterFixture(directory, { confirm: async round => {
      if (round === 2) { waiting.resolve(); await release.promise; }
    } });
    await app.admit(app.input);
    await waiting.promise;
    const [task] = await app.live(); assert.ok(task);
    if (interruption === "abort") {
      await app.session.abortTask(task.id, context);
      const terminal = await app.session.waitForTask(task.id, context);
      assert.equal(terminal.state.outcome.status, "aborted");
    }
    await app.close();
    release.resolve();
    const next = await counterFixture(directory);
    try {
      assert.equal((await held(next)).ordinals[0]?.disposition, "attempting");
      if (interruption === "abort") assert.ok(await recoverAborted(next.tasks, next.authority, next.assignmentId, 1));
      else next.session.resume();
      await next.parked(next.assignmentId, interruption === "abort" ? 2 : 1);
      assert.equal((await held(next)).ordinals[0]?.disposition, "unknown");
      assert.deepEqual(next.log(), { events: ["confirm", "prepare", "confirm", "confirm", "inspect_effect"], receipts: [] });
    } finally { await next.close(); }
  });
}
