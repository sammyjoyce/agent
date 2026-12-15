import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Storage, StorageWrite } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { protectOutside } from "../src/coding/admission.js";
import { recordCodingFact } from "../src/coding/facts.js";
import { inspectCoding } from "../src/coding/recovery.js";
import { assignmentIn, codingAssignments, codingClaims, CodingError, codingKind, codingOpen, codingOperations, operationKey, retainOperationIn } from "../src/coding/records.js";
import { recoverAborted } from "../src/coding/supervisor.js";
import { openConversationDatabase } from "../src/conversation-database.js";
import type { CodingDisposition } from "../src/generated/CodingDisposition.js";
import type { CodingOperation } from "../src/generated/CodingOperation.js";
import type { CodingRecovery } from "../src/generated/CodingRecovery.js";
import { START } from "./fixtures/background-runtime.js";
import { exists, HOLDERS, ownerRun, type PromotedReceipt, World } from "./fixtures/failover-hosts.js";
import { sessionPath } from "./fixtures/failover-state.js";
import { fact, openCoding, request } from "./fixtures/coding-runtime.js";

type App = Awaited<ReturnType<typeof openCoding>>;

async function fixture<T>(t: TestContext, seed: (app: App) => Promise<T>, ready?: (signal: AbortSignal) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "coding-recovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const app = await openCoding(directory, undefined, ready);
  const saved = await seed(app).finally(() => app.close());
  const database = await openConversationDatabase(join(directory, "session.sqlite"));
  const storage = await SqliteStorage.open(database);
  t.after(() => storage.close(context));
  return { saved, storage, database };
}

async function parked(app: App, input = request()) {
  const parent = await app.parent(await app.admit(input));
  const member = parent.assignments[0]; assert.ok(member);
  return { id: member.id, parent, task: await app.parked(member.id) };
}

function operation(assignmentId: string, disposition: CodingDisposition, verified = false, coordinator = "fixture"): CodingOperation {
  const identity = { assignmentId, coordinator, cause: "private-cause", slot: disposition, target: "private-thread" };
  return { ...identity, version: 1, key: operationKey(identity), payloadDigest: "a".repeat(64), preconditionsDigest: "b".repeat(64),
    ordinals: [{ ordinal: 1, dispatchId: "private-dispatch-" + disposition, epoch: "1", writerGeneration: 1, challengeDigest: "c".repeat(64),
      attempt: "private-attempt", disposition, createdAt: START, updatedAt: START, receiptRefs: ["private-receipt"], verificationRefs: verified ? ["private-proof"] : [] }] };
}

function reasons(report: CodingRecovery) {
  for (const hold of report.holds) {
    assert.deepEqual(Object.keys(hold).sort(), ["reason", "subject"]);
    assert.match(hold.subject, /^[0-9a-f]{64}$/u);
  }
  return report.holds.map(hold => hold.reason);
}

async function change(storage: Storage, ...writes: StorageWrite[]) {
  assert.equal((await storage.commit([writes], () => {}, context)).kind, "stored");
}

async function document(storage: Storage, kind: string, key?: string) {
  const record = await storage.findDocument({ kind, scope: { kind: "session" }, ...(key === undefined ? {} : { key }) }, "current", context);
  assert.ok(record);
  const saved = await storage.document(record.id, "current", context); assert.ok(saved);
  return saved;
}

test("a native task and empty partition drafts do not create coding obligations", async t => {
  const { storage } = await fixture(t, async app => {
    await app.tasks.create({ title: "Calendar", outcome: "Confirm the date" });
    await app.session.commit(async tx => {
      await codingAssignments.valueIn(tx, "private-miss");
      await tx.doc(codingClaims.records, "private-draft", null);
    }, context);
  });
  assert.deepEqual(await inspectCoding(storage), { assignments: 0, claims: 0, operations: 0, holds: [] });
});

test("interrupted seeding protects the full plan and outside owners without inventing supervisors", async t => {
  const { storage } = await fixture(t, async app => {
    await protectOutside(app.session, { principal: "private-outsider", provenance: "private-source", scopes: [{ type: "device", key: "Tablet" }] });
    await app.admit(request("batch", "one", "two", "three"));
  }, signal => new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
  const report = await inspectCoding(storage);
  assert.equal(report.assignments, 1);
  assert.equal(report.claims, 4);
  assert.deepEqual(reasons(report), Array(4).fill("protected_claim"));
  assert.doesNotMatch(JSON.stringify(report), /private|Tablet|fixture/u);
});

test("a second claims page is covered and a missing membership bucket cannot suppress its holds", async t => {
  const { storage } = await fixture(t, async app => {
    for (let owner = 0; owner < 9; owner++) {
      await protectOutside(app.session, { principal: "private-owner-" + owner, provenance: "private-source",
        scopes: Array.from({ length: 16 }, (_, slot) => ({ type: "device", key: owner + ":" + slot })) });
    }
  });
  const clean = await inspectCoding(storage);
  assert.equal(clean.claims, 144);
  assert.deepEqual(reasons(clean), Array(144).fill("protected_claim"));
  const [bucket] = (await storage.scanDocuments({ scope: { kind: "session" }, kind: "agent.coding.claim.membership", at: "current" }, 1, undefined, context)).items;
  assert.ok(bucket);
  await change(storage, { type: "document.retire", id: bucket.id });
  const damaged = await inspectCoding(storage);
  assert.equal(damaged.claims, 144);
  assert.deepEqual(reasons(damaged), ["incomplete_history", ...reasons(clean)]);
});

test("a pending wake retains the consumed signal memo and a missing memo blocks recovery", async t => {
  let pause: () => void;
  const paused = new Promise<void>(resolve => { pause = resolve; });
  let suspend = false;
  const { storage, saved } = await fixture(t, async app => {
    const { id, task } = await parked(app);
    suspend = true;
    await recordCodingFact(app.session, fact(id, 1));
    await paused;
    return task.id;
  }, async signal => {
    if (!suspend) return;
    pause();
    await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const task = await storage.task(saved, context);
  assert.ok(task?.state.status === "pending" && task.state.wake?.reason === "signal");
  assert.deepEqual(reasons(await inspectCoding(storage)), ["protected_claim"]);
  await change(storage, { type: "task", value: { ...task, state: task.state, memos: {} } });
  assert.deepEqual(reasons(await inspectCoding(storage)), ["incomplete_history", "protected_claim"]);
});

test("recovery reads real deltas and separates pending, uncertain, unverified and verified dispositions without writes", async t => {
  const { saved, storage, database } = await fixture(t, async app => {
    const { id } = await parked(app);
    await recordCodingFact(app.session, fact(id, 1));
    await app.parked(id, 1, 2);
    const dispositions = ["prepared", "attempting", "unknown", "accepted", "observed", "notSent", "withdrawn"] as const;
    const operations = dispositions.map(status => operation(id, status, status === "observed"));
    const accepted = operations.find(op => op.slot === "accepted"); assert.ok(accepted?.ordinals[0]);
    accepted.ordinals[0].disposition = "prepared";
    await app.session.commit(async tx => {
      for (const op of operations) await retainOperationIn(tx, app.tasks, op);
      const assignment = await assignmentIn(tx, id);
      assignment.decisionRefs.push("private-choice");
      assignment.activeAttemptRefs.push("private-instance");
    }, context);
    await app.session.commit(async tx => {
      const pending = await codingOperations.valueIn(tx, accepted.key);
      assert.ok(pending?.ordinals[0]);
      pending.ordinals[0].disposition = "accepted";
      pending.ordinals[0].receiptRefs.push("private-late-receipt");
    }, context);
    return { id, operations, accepted };
  });
  const assignment = await document(storage, codingAssignments.records.definition.kind, saved.id);
  const receipt = await document(storage, codingOperations.records.definition.kind, saved.accepted.key);
  assert.ok(assignment.deltasSinceBase > 0 && receipt.deltasSinceBase > 0);
  const before = await database.get("SELECT total_changes() AS changes");
  const report = await inspectCoding(storage);
  assert.equal(report.assignments, 1); assert.equal(report.claims, 1); assert.equal(report.operations, 7);
  assert.deepEqual(reasons(report), ["pending_decision", "pending_operation", "protected_claim", "uncertain_operation", "uncertain_operation", "unverified_instance", "unverified_outcome"]);
  assert.equal(new Set(report.holds.map(hold => hold.subject)).size, 7);
  const output = JSON.stringify(report);
  assert.doesNotMatch(output, /private|fixture|evidence|first/u);
  for (const key of [saved.id, ...saved.operations.map(op => op.key)]) assert.ok(!output.includes(key));
  assert.deepEqual(await inspectCoding(storage), report);
  assert.deepEqual(await database.get("SELECT total_changes() AS changes"), before);
});

test("an acknowledged gap remains incomplete, and an aborted predecessor does not orphan a later draining generation", async t => {
  const { storage } = await fixture(t, async app => {
    const { id, task } = await parked(app);
    await app.session.abortTask(task.id, context);
    await app.session.waitForTask(task.id, context);
    await recordCodingFact(app.session, fact(id, 2));
    assert.ok(await recoverAborted(app.tasks, app.authority, id, 1));
    await app.parked(id, 2);
  });
  assert.deepEqual(reasons(await inspectCoding(storage)), ["incomplete_history", "protected_claim", "stop_debt"]);
});

test("a task abort before repair retains a terminal supervisor and stop debt", async t => {
  const { storage } = await fixture(t, async app => {
    const { task } = await parked(app);
    await app.session.abortTask(task.id, context);
    await app.session.waitForTask(task.id, context);
  });
  assert.deepEqual(reasons(await inspectCoding(storage)), ["protected_claim", "stop_debt", "terminal_supervisor"]);
});

test("a missing index, a forged count and a lost claim backlink cannot hide an uncertain operation", async t => {
  const { storage } = await fixture(t, async app => {
    const { id } = await parked(app);
    await app.session.commit(async tx => {
      await retainOperationIn(tx, app.tasks, operation(id, "unknown"));
      const [key] = (await assignmentIn(tx, id)).claimKeys; assert.ok(key);
      const claim = await codingClaims.valueIn(tx, key); assert.ok(claim?.reservations[0]);
      claim.reservations[0].operationKeys.length = 0;
    }, context);
  });
  const directory = await document(storage, codingOperations.directory.definition.kind);
  const page = await document(storage, codingOperations.pages.definition.kind, "0");
  await change(storage, { type: "document.change", id: directory.record.id, content: { kind: "base", version: 1,
    value: { ...directory.value, count: Number.MAX_SAFE_INTEGER } } }, { type: "document.retire", id: page.record.id });
  const report = await inspectCoding(storage);
  assert.equal(report.operations, 1);
  const found = reasons(report);
  for (const reason of ["incomplete_history", "missing_link", "protected_claim", "uncertain_operation"] as const) assert.ok(found.includes(reason));
});

test("neither lost open membership nor a retired assignment can hide holders and an orphaned supervisor", async t => {
  const { saved, storage } = await fixture(t, async app => {
    const { id } = await parked(app);
    await protectOutside(app.session, { principal: "private-outsider", provenance: "private-source", scopes: [{ type: "pool", key: "local" }] });
    return id;
  });
  const open = await document(storage, codingOpen.definition.kind);
  await change(storage, { type: "document.retire", id: open.record.id });
  const unindexed = reasons(await inspectCoding(storage));
  assert.equal(unindexed.filter(reason => reason === "protected_claim").length, 2);
  assert.equal(unindexed.filter(reason => reason === "missing_link").length, 2);
  const assignment = await document(storage, codingAssignments.records.definition.kind, saved);
  await change(storage, { type: "document.retire", id: assignment.record.id });
  const report = await inspectCoding(storage);
  assert.equal(report.assignments, 0);
  assert.ok(reasons(report).includes("orphan_supervisor"));
  assert.ok(reasons(report).includes("incomplete_history"));
});

test("missing, mismatched and faulted current supervisors remain visible", async t => {
  const { saved: { task }, storage } = await fixture(t, parked);
  await change(storage, { type: "task", value: { ...task, kind: "fixture.other" } });
  assert.deepEqual(reasons(await inspectCoding(storage)), ["missing_link", "missing_supervisor", "protected_claim"]);
  await change(storage, { type: "task", value: { ...task, input: { assignmentId: "unrelated", supervisorGeneration: 1 } } });
  const mismatch = reasons(await inspectCoding(storage));
  assert.ok(mismatch.includes("orphan_supervisor") && mismatch.includes("missing_supervisor") && mismatch.includes("missing_link"));
  const { memos: _memos, ...base } = task;
  await change(storage, { type: "task", value: { ...base, state: { status: "terminal", outcome: { status: "faulted", error: { message: "private-failure" } } } } });
  assert.deepEqual(reasons(await inspectCoding(storage)), ["faulted_supervisor", "protected_claim"]);
});

test("incompatible task, checkpoint, signal, record and storage versions fail closed with no payload in the error", async t => {
  const { saved: { id, task }, storage } = await fixture(t, parked);
  const rejected = () => assert.rejects(inspectCoding(storage), error => error instanceof CodingError && !/private|fixture/u.test(error.message) && !error.message.includes(id));
  for (const value of [
    { ...task, version: 2 },
    { ...task, input: { assignmentId: "private-input" } },
    { ...task, state: { ...task.state, checkpoint: { phase: "private-phase" } } },
    { ...task, memos: { "pi.signal.codingChanged/1:1": { version: 2, value: "private-value" } } },
    { ...task, state: { ...task.state, signals: [{ signal: "private-signal", key: "1:1" }] } },
  ]) {
    await change(storage, { type: "task", value });
    await rejected();
  }
  await change(storage, { type: "task", value: task });
  const open = await document(storage, codingOpen.definition.kind);
  await change(storage, { type: "document.change", id: open.record.id, content: { kind: "base", version: 1,
    value: { assignments: [id], outside: [{ id: "private-outside" }] } } });
  await rejected();
  await change(storage, { type: "document.change", id: open.record.id, content: { kind: "base", version: 1, value: open.value } });
  assert.deepEqual(reasons(await inspectCoding(storage)), ["protected_claim"]);
  const record = await document(storage, codingAssignments.records.definition.kind, id);
  await change(storage, { type: "document.change", id: record.record.id, content: { kind: "base", version: 1,
    value: { ordinal: 0, value: { version: 2, id: "private-payload" } } } });
  await rejected();
  await change(storage, { type: "document.change", id: record.record.id, content: { kind: "base", version: 2, value: record.value } });
  await rejected();
});

test("promotion refuses incompatible supervisors and reports post-checkpoint attempts before activation and on retry", { timeout: 120_000 }, async t => {
  const world = await World.start(t);
  const coordinator = world.coordinator();
  const [writer, candidate] = HOLDERS;
  const owner = await world.host(coordinator, writer), standby = await world.host(coordinator, candidate);
  await owner.create();
  const app = await openCoding(owner.state);
  let pending: CodingOperation;
  try {
    const input = request();
    input.cause.coordinator = coordinator;
    const { id } = await parked(app, input);
    pending = operation(id, "prepared", false, coordinator);
    await app.session.commit(tx => retainOperationIn(tx, app.tasks, pending), context);
  } finally { await app.close(); }
  await owner.receipt("enroll");
  await standby.receipt("join", coordinator);
  const epoch = await ownerRun(owner, async ({ harness }) => {
    await harness.commit(async tx => {
      const op = await codingOperations.valueIn(tx, pending.key);
      assert.ok(op?.ordinals[0]);
      op.ordinals[0].disposition = "attempting";
    }, context);
  });
  const { head } = await owner.authorityState();
  await standby.receipt("follow", "--once");
  const promote = ["promote", "--replace-epoch", String(epoch), "--old-owner-stopped", "Test writer shut down"];
  function setVersion(version: number) {
    const db = new DatabaseSync(sessionPath(standby.state));
    try {
      const change = db.prepare("UPDATE tasks SET record = json_set(record, '$.version', ?) WHERE kind = ?");
      assert.equal(change.run(version, codingKind).changes, 1);
    } finally { db.close(); }
  }
  for (const state of ["vacant", "active"]) {
    setVersion(2);
    const refused = await standby.failover(...promote);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /incompatible or malformed coding supervisors/u);
    assert.doesNotMatch(refused.stderr, /private-|fixture.snapshot/u);
    assert.equal((await owner.authorityState()).kind, state);
    assert.equal(await exists(join(standby.state, "restore-hold.json")), state === "vacant");
    setVersion(1);
    const report = await standby.receipt<PromotedReceipt>(...promote);
    assert.equal(report.epoch, epoch + 1);
    assert.equal(report.recovery.applied, head);
    assert.equal(report.coding_quarantined, true);
    assert.deepEqual(reasons(report.recovery.coding), ["protected_claim", "uncertain_operation"]);
    assert.doesNotMatch(JSON.stringify(report), /private-|fixture.snapshot/u);
    assert.ok(!JSON.stringify(report).includes(pending.key));
  }
});
