import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineSignal } from "@earendil-works/pi-durable";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { codingTaskId, protectOutside } from "../src/coding/admission.js";
import { codingAssignments, codingClaims, codingKind, codingOpen, codingOperations, CodingError, operationKey, parseCoding, retainOperationIn } from "../src/coding/records.js";
import { codingChanged, recordCodingFact } from "../src/coding/facts.js";
import { recoverAborted } from "../src/coding/supervisor.js";
import { validEvent } from "../src/protocol.js";
import { TaskError } from "../src/tasks.js";
import { openBridgeHarness } from "./bridge-harness.js";
import { host, binding } from "./delegation.js";
import { fixtureModel } from "./model.js";
import { START, pump } from "./fixtures/background-runtime.js";
import { fact, openCoding, producer, request, spec } from "./fixtures/coding-runtime.js";

function gate() {
  let resolve: () => void, reject: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve: () => resolve(), reject: (reason: unknown) => reject(reason) };
}

async function fixture(t: TestContext, ready?: (signal: AbortSignal) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "agent-coding-"));
  const app = await openCoding(directory, undefined, ready);
  t.after(async () => {
    try { await app.close(); assert.deepEqual(app.reports, []); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  return { ...app, directory };
}

test("creation atomically stages a private parent, first assignment and Pi task, exact replays launch nothing", async t => {
  const app = await fixture(t);
  const input = request();
  const commits: string[][] = [];
  const observer = app.session.observeCommits({ advance({ changes }) {
    commits.push(changes.map(change => change.type === "document" ? change.record.kind : change.type));
  }, end() {} });
  const [id, duplicate] = await Promise.all([app.admit(input), app.admit({ ...input, cause: { ...input.cause } })]);
  observer.detach();
  assert.equal(id, duplicate);
  assert.equal(id, codingTaskId(input.cause));
  const creation = commits.filter(changes => changes.includes("conversation") && changes.includes("task"));
  assert.equal(creation.length, 1);
  for (const kind of ["agent.task.records", "agent.coding.assignment.records", "agent.coding.claim.records"]) {
    assert.ok(creation[0]?.includes(kind), kind);
  }
  const [task] = await app.tasks.list(); assert.ok(task);
  assert.deepEqual(task.pending, []); assert.equal(task.worker.state, "unassigned");
  assert.equal("coding" in task, false);
  assert.ok(validEvent({ version: 1, id: 1, event: { type: "tasks", tasks: [task] } }));
  assert.equal((await app.tasks.conversation(task.conversation_id)).id.toString(), task.conversation_id);
  const parent = await app.parent(id), first = parent.assignments[0]; assert.ok(first);
  assert.equal(parent.seeded, 1);
  const supervisor = await app.parked(first.id);
  assert.equal(supervisor.owner, undefined); assert.equal(supervisor.background, true);
  assert.equal(supervisor.conversationId.toString(), task.conversation_id);
  assert.deepEqual(supervisor.input, { assignmentId: first.id, supervisorGeneration: 1 });
  assert.equal(supervisor.state.until, START + 600_000);
  for (const changed of [{ ...input, mode: "mixed" as const }, { ...input, outcome: "changed" }, { ...input, destination: "other" },
    { ...input, grantRef: "other" }, { ...input, attachmentRefs: ["other"] }, { ...input, assignments: [spec("another")] }]) {
    await assert.rejects(app.admit(changed), CodingError);
  }
  await assert.rejects(app.tasks.create({ id, title: "Native collision", outcome: "Do not start" }), TaskError);
  assert.equal((await app.live()).length, 1);
  assert.equal((await app.session.inspect(context)).submissions.length, 0);
  assert.equal(app.faux.state.callCount, 0);
});

test("an outside lead blocks aliases and path overlaps on another host without becoming a task", async t => {
  const app = await fixture(t);
  const outside = { principal: "private-outsider", provenance: "private-owner-receipt", scopes: [
    { type: "repository" as const, forge: "Example.invalid", repositoryId: "base", branch: "branch-one", pulls: [1], paths: ["Path/A"] },
    { type: "checkout" as const, key: "node-id:checkout" },
  ] };
  await protectOutside(app.session, outside);
  await protectOutside(app.session, outside);
  await assert.rejects(protectOutside(app.session, { ...outside, scopes: [{ type: "device", key: "private-device" }] }), CodingError);
  assert.equal((await app.tasks.list()).length, 0);
  assert.equal((await app.live()).length, 0);
  const independent = { type: "repository" as const, forge: "example.invalid", repositoryId: "base", branch: "independent", pulls: [2], paths: ["path/ab"] };
  for (const scope of [{ ...independent, pulls: [1] }, { ...independent, branch: "branch-one" }, { ...independent, paths: ["PATH/a/B"] },
    { ...independent, paths: ["path"] }, { ...independent, paths: [] }, { ...independent, paths: ["path/../ab"] }]) {
    await assert.rejects(app.admit({ ...request(), assignments: [{ ...spec("fork"), scopes: [
      { ...independent, repositoryId: "fork" }, scope,
    ] }] }), CodingError);
  }
  await assert.rejects(app.admit({ ...request(), assignments: [{ ...spec("checkout"), scopes: [independent,
    { type: "checkout", key: "node-id:checkout" }] }] }), CodingError);
  const open = parseCoding("open", await app.session.snapshot(codingOpen, context));
  assert.deepEqual(open.assignments, []);
  assert.equal(open.outside.length, 1);
  assert.equal(open.outside[0]?.claimKeys.length, 2);
  assert.throws(() => parseCoding("open", { ...open, assignments: Array(65).fill("bad") }), CodingError);
  assert.equal((await app.session.snapshot(codingClaims.directory, context))?.count, 2, "rolled-back fork cannot leave a claim");
  const allowed = { ...request(), assignments: [{ ...spec("fork"), scopes: [independent] }] };
  const id = await app.admit(allowed);
  await assert.rejects(app.admit({ ...allowed, cause: request("other").cause }), /already protected/u);
  assert.equal((await app.tasks.list()).length, 1);
  await app.tasks.get(id);
});

test("contending plans cannot split claims and the loser cannot leave a task or partial membership", async t => {
  const app = await fixture(t);
  const attempts = await Promise.allSettled([app.admit(request("left", "unique-left", "shared")), app.admit(request("right", "unique-right", "shared"))]);
  const winners = attempts.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  assert.equal(winners.length, 1);
  assert.ok(attempts.some(result => result.status === "rejected" && result.reason instanceof CodingError));
  const id = winners[0]; assert.ok(id);
  await pump(async () => (await app.parent(id)).seeded === 2);
  for (const member of (await app.parent(id)).assignments) await app.parked(member.id);
  assert.equal((await app.tasks.list()).length, 1);
  assert.equal((await app.live()).length, 2);
  assert.equal((await app.session.snapshot(codingAssignments.directory, context))?.count, 2);
  assert.equal((await app.session.snapshot(codingClaims.directory, context))?.count, 2);
  assert.equal((await app.session.snapshot(codingOpen, context))?.assignments.length, 2);
});

test("reject unbounded, cyclic and mismatched plans and pre-existing native identity before creating work", async t => {
  const app = await fixture(t);
  const edge = { producer: "first", revision: 1, subject: "test-subject", predicate: "clean-check" };
  const dependent = { ...spec("second"), prerequisites: [edge] };
  for (const assignments of [[], [spec("first"), spec("first")], [dependent], [spec("first"), { ...dependent, prerequisites: [{ ...edge, revision: 2 }] }],
    [{ ...spec("first"), prerequisites: [{ ...edge, producer: "second" }] }, dependent],
    [spec("repo\u007fname")], [spec("repo\u0085name")], Array.from({ length: 17 }, (_, i) => spec("slot-" + i))]) {
    await assert.rejects(app.admit({ ...request(), assignments }), CodingError);
  }
  const native = await app.tasks.create({ id: codingTaskId(request().cause), title: "Unrelated work", outcome: "Keep" });
  await assert.rejects(app.admit(request()), TaskError);
  assert.deepEqual(await app.tasks.get(native.id), native);
  assert.equal((await app.live()).length, 0);
  assert.equal(await app.session.snapshot(codingOpen, context), undefined);
  const id = await app.admit({ ...request("new"), assignments: [spec("first"), dependent] });
  await pump(async () => (await app.parent(id)).seeded === 2);
});

test("dismissing a request cannot resolve a task with outstanding coding assignments", async t => {
  const app = await fixture(t);
  const task_id = await app.admit({ ...request("mixed", "review"), mode: "mixed" });
  const since = Date.now();
  await app.tasks.update(task_id, task => {
    task.state = { state: "waiting", target: "owner", actor: "owner", next_check: null, since };
  });
  assert.deepEqual(await app.tasks.dismissOwnerWaits([{ task_id, since }], { type: "owner" }), [{ task_id, outcome: "busy" }]);
  assert.equal((await app.tasks.get(task_id)).state.state, "waiting");
});

test("coding-only tasks reject implicit and direct native work, while mixed and native owners keep native inputs", async t => {
  const app = await fixture(t), id = await app.admit(request());
  let calls = 0;
  await assert.rejects(app.tasks.ensureActor({ task_id: id }), TaskError);
  await assert.rejects(app.tasks.dispatch(id, host, async () => { calls++; throw new Error("unexpected host call"); }), TaskError);
  await assert.rejects(app.tasks.enqueue(id, "Incorrect retry"), TaskError);
  await assert.rejects(app.tasks.admitWith(id, async () => ({ value: 1, input: { id: "direct", content: "No native input" } })), TaskError);
  await assert.rejects(app.tasks.createAgent(id, { id: "a", title: "Agent", outcome: "Idle", input: "test", inputId: "i" }), TaskError);
  await assert.rejects(app.tasks.update(id, task => { task.state = { state: "resolved", evidence: "premature" }; }), TaskError);
  const mixed = await app.admit({ ...request("mixed", "second"), mode: "mixed" });
  await app.session.commit(async tx => {
    const saved = await app.tasks.codingIn(tx, mixed); assert.ok(saved);
    Object.assign(saved.parent, { futureMetadata: "private-value" });
  }, context);
  const ordinary = await app.tasks.create({ title: "Calendar", outcome: "Prepare a summary" });
  for (const taskId of [ordinary.id, mixed]) {
    const saved = await app.tasks.enqueue(taskId, "Ordinary work");
    assert.equal(saved.pending.length, 1);
    assert.ok(!("coding" in saved));
  }
  const after = await app.parent(mixed);
  assert.equal(after.mode, "mixed");
  assert.ok("futureMetadata" in after && after.futureMetadata === "private-value");
  assert.deepEqual((await app.tasks.list("native")).map(task => task.id).sort(), [mixed, ordinary.id].sort());
  assert.deepEqual((await app.tasks.get(id)).pending, []);
  assert.equal(calls, 0); assert.equal(app.faux.state.callCount, 0);
  const dispatched = await app.tasks.dispatch(mixed, host, async () => ({ type: "spawned", binding }));
  assert.ok(dispatched.worker.state === "bound");
  app.faux.setResponses([fauxAssistantMessage("General work complete")]);
  const answer = await app.tasks.run({ type: "run_task", task_id: mixed, allocation_id: dispatched.worker.allocation_id,
    binding, instructions: "", model: fixtureModel, cwd: host.cwd }, () => () => {});
  assert.equal(answer.text, "General work complete");
  const [managed] = (await app.parent(mixed)).assignments; assert.ok(managed);
  await app.parked(managed.id);
  app.clock.advance(600_000);
  await app.parked(managed.id, 1, 2);
  assert.equal(app.faux.state.callCount, 1, "the native turn consumed the only model call");
});

test("producer replay binds content, attempt and incarnation; coalesced signal and gaps retain every distinct fact", async t => {
  const paused = gate(), arrived = gate();
  let hold = false;
  const app = await fixture(t, async () => {
    if (hold) { arrived.resolve(); await paused.promise; }
  });
  const parent = await app.parent(await app.admit(request())), first = parent.assignments[0]; assert.ok(first);
  const id = first.id;
  const initial = await app.parked(id);
  hold = true;
  const changes: string[][] = [];
  const observer = app.session.observeCommits({ advance(commit) {
    changes.push(commit.changes.map(change => change.type === "document" ? change.record.kind : change.type));
  }, end() {} });
  try {
    app.clock.value += 1234;
    const gap = await recordCodingFact(app.session, fact(id, 2));
    assert.deepEqual(gap, { status: "stored", signal: "delivered", through: 0 });
    assert.ok(changes.some(batch => batch.includes("task") && batch.includes("agent.coding.assignment.records")));
    await arrived.promise;
    const fill = await recordCodingFact(app.session, fact(id, 1));
    assert.deepEqual(fill, { status: "stored", signal: "duplicate", through: 2 });
    assert.deepEqual(await recordCodingFact(app.session, fact(id, 1)), { status: "replay", through: 2 });
    const saved = await app.assignment(id);
    assert.equal(saved.processedRev, 0); assert.equal(saved.factRev, 2);
    assert.deepEqual(saved.facts.map(item => item.evidenceRef), ["evidence-2", "evidence-1"]);
    for (const bad of [{ ...fact(id, 1), evidenceRef: "different" }, { ...fact(id, 3), writerGeneration: 2 },
      { ...fact(id, 3), producer: { ...producer, attempt: "stale" } }, { ...fact(id, 3), producer: { ...producer, incarnation: "other" } }]) {
      await assert.rejects(recordCodingFact(app.session, bad), CodingError);
    }
  } finally { observer.detach(); paused.resolve(); }
  const next = await app.parked(id, 1, 2);
  assert.equal((await app.assignment(id)).processedRev, 2);
  assert.notDeepEqual(next.state.signals, initial.state.signals);
  assert.equal(next.state.until, START + 600_000, "noise cannot postpone the full check");
  assert.equal(app.faux.state.callCount, 0);
});

test("a fact between inspection and parking invalidates the observed revision in the park commit", async t => {
  const app = await fixture(t);
  const injected = gate();
  let observed = 0;
  const observer = app.session.observeCommits({ advance({ changes }) {
    for (const change of changes) {
      if (change.type !== "task" || change.value.kind !== codingKind || change.value.state.status !== "running") continue;
      const checkpoint = parseCoding("checkpoint", change.value.state.checkpoint);
      if (checkpoint.phase !== "park" || ++observed !== 1) continue;
      const { assignmentId } = parseCoding("input", change.value.input);
      queueMicrotask(() => {
        recordCodingFact(app.session, { ...fact(assignmentId, 1), deadline: START + 20_000 }).then(reply => {
          assert.deepEqual(reply, { status: "stored", through: 1 }); injected.resolve();
        }).catch(injected.reject);
      });
    }
  }, end() {} });
  const first = (await app.parent(await app.admit(request()))).assignments[0]; assert.ok(first);
  await injected.promise;
  const parked = await app.parked(first.id);
  observer.detach();
  assert.equal(parked.state.until, START + 20_000);
  assert.equal(observed, 2, "the stale snapshot must not park");
  assert.equal((await app.assignment(first.id)).processedRev, 1);
});

test("expired and late hints retain facts; a late Harness timer catches up once without a model turn", async t => {
  const app = await fixture(t);
  const first = (await app.parent(await app.admit(request()))).assignments[0]; assert.ok(first);
  await app.parked(first.id);
  app.clock.value += 600_000;
  assert.deepEqual(await recordCodingFact(app.session, fact(first.id, 1)), { status: "stored", through: 1, signal: "closed" });
  const next = await app.parked(first.id, 1, 2);
  assert.equal(next.state.until, START + 1_200_000);
  app.clock.value += 600_001;
  assert.deepEqual(await recordCodingFact(app.session, fact(first.id, 2)), { status: "stored", through: 2, signal: "closed" });
  const late = await app.parked(first.id, 1, 3);
  assert.equal(late.state.until, app.clock.value + 600_000);
  assert.equal((await app.assignment(first.id)).processedRev, 2);
  app.clock.advance(12_345_678);
  const caught = await app.parked(first.id, 1, 4);
  assert.equal(caught.state.until, app.clock.value + 600_000);
  assert.deepEqual(caught.state.signals, [{ signal: "codingChanged", key: "1:4" }]);
  assert.equal((await app.assignment(first.id)).lastCompleteInspection, app.clock.value);
  assert.equal(app.faux.state.callCount, 0);
});

test("evidence overflow is not acknowledged, never erases accepted facts and exposes incomplete coverage", async t => {
  const app = await fixture(t);
  const first = (await app.parent(await app.admit(request()))).assignments[0]; assert.ok(first);
  await app.parked(first.id);
  await recordCodingFact(app.session, fact(first.id, 1));
  const overflow = await recordCodingFact(app.session, { ...fact(first.id, 2), evidenceRef: "x".repeat(65_536) });
  assert.equal(overflow.status, "full"); assert.equal(overflow.through, 1);
  assert.deepEqual(await recordCodingFact(app.session, fact(first.id, 130)), { status: "full", through: 1 });
  const saved = await app.assignment(first.id);
  assert.ok(saved.incomplete); assert.deepEqual(saved.facts, [fact(first.id, 1)]);
  assert.equal(saved.cursors[0]?.through, 1);
});

test("ordinary conversation abort leaves the supervisor intact; task abort keeps debt and one conditional successor", async t => {
  const app = await fixture(t);
  const id = await app.admit(request()), first = (await app.parent(id)).assignments[0]; assert.ok(first);
  const original = await app.parked(first.id);
  await (await app.tasks.conversation(original.conversationId.toString())).abort(context);
  assert.deepEqual((await app.live()).map(task => task.id), [original.id]);
  await app.session.abortTask(original.id, context);
  const receipt = await app.session.waitForTask(original.id, context);
  assert.equal(receipt.state.outcome.status, "aborted");
  const debt = await app.assignment(first.id);
  assert.equal(debt.desired, "drain"); assert.equal(debt.route.type, "aborted");
  assert.deepEqual(await recordCodingFact(app.session, fact(first.id, 1)), { status: "stored", through: 1 });
  await assert.rejects(app.admit(request("competing")), CodingError);
  assert.equal(await app.admit(request()), id);
  assert.equal((await app.live()).length, 0);
  const restored = await Promise.all([recoverAborted(app.tasks, app.definition, first.id, 1), recoverAborted(app.tasks, app.definition, first.id, 1)]);
  assert.deepEqual(restored.sort(), [false, true]);
  const replacement = await app.parked(first.id, 2);
  assert.notEqual(original.id, replacement.id);
  assert.deepEqual((await app.live()).map(task => task.id), [replacement.id]);
  const saved = await app.assignment(first.id);
  assert.equal(saved.desired, "drain"); assert.equal(saved.processedRev, 1);
  assert.equal(saved.writerGeneration, 1);
});

async function crash(t: TestContext, boundary: "seed" | "wake"): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "agent-coding-crash-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("./fixtures/coding-kill-child.js", import.meta.url));
  const child = spawn(process.execPath, ["--no-warnings", script, directory, boundary], { stdio: "pipe", signal: t.signal });
  let output = "", errors = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { errors += chunk; });
  const killed = await new Promise<boolean>((resolve, reject) => {
    child.once("error", reject); child.once("close", (_code, signal) => resolve(signal === "SIGKILL"));
  });
  assert.ok(killed, errors); assert.equal(output, boundary);
  return directory;
}

for (const boundary of ["seed", "wake"] as const) {
  test(`SIGKILL at committed ${boundary} resumes the exact cursor, assignment IDs and pending facts`, { timeout: 20_000 }, async t => {
    const directory = await crash(t, boundary);
    const app = await openCoding(directory);
    t.after(() => app.close());
    const batch = request("batch", "first", "second", "third", "fourth");
    const id = codingTaskId(batch.cause);
    const before = await app.parent(id);
    assert.equal(before.seeded, boundary === "seed" ? 2 : 4);
    const original = await app.live();
    assert.equal(original.length, before.seeded);
    assert.equal((await app.session.snapshot(codingClaims.directory, context))?.count, 4);
    await assert.rejects(app.admit(request("new", "fourth")), CodingError);
    assert.equal(await app.admit(batch), id);
    await pump(async () => (await app.parent(id)).seeded === 4);
    for (const { id } of before.assignments) await app.parked(id);
    const current = await app.live();
    assert.equal(current.length, 4);
    assert.ok(original.every(task => current.some(live => live.id === task.id)));
    for (const task of current) {
      assert.equal(task.background, true); assert.equal(task.owner, undefined);
      const input = parseCoding("input", task.input);
      const saved = await app.assignment(input.assignmentId);
      assert.ok(saved.route.type === "current" && saved.route.taskId === task.id);
      assert.equal(saved.supervisorGeneration, 1);
      assert.equal(saved.processedRev, boundary === "wake" && input.assignmentId === before.assignments[0]?.id ? 1 : 0);
      assert.equal(saved.facts.length, saved.processedRev);
    }
    assert.equal((await app.tasks.list()).length, 1);
    assert.equal(app.faux.state.callCount, 0);
  });
}

test("the 257th arm rotates to a sibling; a concurrent fact follows the new route and old keys stay closed", { timeout: 30_000 }, async t => {
  const app = await fixture(t);
  const first = (await app.parent(await app.admit(request()))).assignments[0]; assert.ok(first);
  const id = first.id, original = await app.parked(id);
  for (let arm = 2; arm <= 256; arm++) {
    app.clock.advance(600_000);
    const parked = await app.parked(id, 1, arm);
    assert.deepEqual(parked.state.signals, [{ signal: "codingChanged", key: "1:" + arm }]);
  }
  const rotated = gate();
  const observer = app.session.observeCommits({ advance({ changes }) {
    const swap = changes.some(change => change.type === "task" && change.value.kind === codingKind && change.value.id !== original.id && change.value.state.status === "pending");
    if (!swap) return;
    queueMicrotask(() => {
      recordCodingFact(app.session, fact(id, 2)).then(rotated.resolve, rotated.reject);
    });
  }, end() {} });
  const nextCheck = app.clock.value + 211;
  await recordCodingFact(app.session, { ...fact(id, 1), deadline: nextCheck });
  await rotated.promise; observer.detach();
  const replacement = await app.parked(id, 2);
  assert.notEqual(replacement.id, original.id);
  assert.equal(replacement.state.until, nextCheck);
  assert.equal(replacement.conversationId, original.conversationId);
  assert.equal(replacement.owner, undefined);
  const old = await app.session.waitForTask(original.id, context);
  assert.equal(old.state.outcome.status, "completed");
  assert.equal((await app.session.getTask(original.id, context))?.memos, undefined);
  assert.equal(await app.session.signal(original.id, codingChanged, "1:256", { revision: 3 }, context), "closed");
  assert.equal((await app.live()).length, 1);
  const saved = await app.assignment(id);
  assert.equal(saved.writerGeneration, 1); assert.equal(saved.processedRev, 2);
  assert.deepEqual(saved.facts.map(item => item.sequence), [1, 2]);
  assert.equal(app.faux.state.callCount, 0);
});

test("the real bridge installs reconciliation before scheduling, hides private records and rejects native input", { timeout: 20_000 }, async t => {
  const input = request();
  const bridge = await openBridgeHarness(t, {}, async directory => {
    const waiting = gate();
    const app = await openCoding(directory, undefined, signal => new Promise<void>((_resolve, reject) => {
      waiting.resolve();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    try { await app.admit(input); await waiting.promise; }
    finally { await app.close(); }
  });
  t.after(() => bridge.close());
  const taskId = codingTaskId(input.cause);
  bridge.send(3, { type: "read_task_graph", graph_version: 1 });
  const before = (await bridge.collect(3)).find(event => event.type === "task_graph");
  assert.ok(before?.type === "task_graph");
  const pending = before.graph.nodes.find(node => node.kind.type === "other" && node.kind.name === codingKind);
  assert.ok(pending && pending.blocked === null && pending.background);
  bridge.send(4, { type: "list_tasks" });
  const tasks = (await bridge.collect(4)).find(event => event.type === "tasks");
  assert.ok(tasks?.type === "tasks"); assert.equal(tasks.tasks[0]?.id, taskId);
  assert.ok(!JSON.stringify(tasks).includes("private-"));
  bridge.send(5, { type: "task_input", task_id: taskId, input_id: "legacy", input: "start", mode: "steer" });
  assert.ok((await bridge.collect(5)).some(event => event.type === "failure"));
  bridge.send(6, { type: "watch_task_graph", graph_version: 1 });
  bridge.send(7, { type: "run_background", settings: { poll_interval_seconds: 60, sources: false, jobs: null } });
  await bridge.waitFor("the recovered coding sleeper", () => bridge.frames.some(({ id, event }) => id === 6 && event.type === "task_graph" &&
    event.graph.nodes.some(node => node.id === pending.id && node.state.status === "waiting_signal")));
  assert.ok(bridge.frames.every(({ event }) => event.type !== "notice" && (event.type !== "host_call" || event.command.type === "background")));
  assert.ok(!JSON.stringify(bridge.frames).includes("private-grant"));
});

test("uncertain operation evidence outlives a task abort and a SQLite reopen, and the same K never gains a second payload", async t => {
  const app = await fixture(t);
  const first = (await app.parent(await app.admit(request()))).assignments[0]; assert.ok(first);
  const parked = await app.parked(first.id);
  const identity = { coordinator: "fixture", assignmentId: first.id, cause: "change:12", slot: "correction:1", target: "thread:1" };
  const operation = { version: 1, ...identity, key: operationKey(identity), payloadDigest: "a".repeat(64), preconditionsDigest: "b".repeat(64),
    ordinals: [{ ordinal: 1, dispatchId: "dispatch-1", epoch: "1", writerGeneration: 1, challengeDigest: "c".repeat(64),
      attempt: "attempt-1", disposition: "unknown" as const, createdAt: START, updatedAt: START, receiptRefs: [], verificationRefs: [] }] };
  await app.session.commit(tx => retainOperationIn(tx, app.tasks, operation), context);
  await app.session.commit(tx => retainOperationIn(tx, app.tasks, operation), context);
  await assert.rejects(app.session.commit(tx => retainOperationIn(tx, app.tasks, { ...operation, payloadDigest: "d".repeat(64) }), context), CodingError);
  await app.session.abortTask(parked.id, context);
  await app.session.waitForTask(parked.id, context);
  await app.close();
  const reopened = await openCoding(app.directory);
  try {
    const assignment = await reopened.assignment(first.id);
    assert.equal(assignment.route.type, "aborted");
    assert.deepEqual(assignment.operationKeys, [operation.key]);
    assert.deepEqual(await codingOperations.get(reopened.session, operation.key), operation);
    for (const key of first.claimKeys) {
      const claim = parseCoding("claim", await codingClaims.get(reopened.session, key));
      assert.deepEqual(claim.reservations[0]?.operationKeys, [operation.key]);
    }
    assert.ok(await recoverAborted(reopened.tasks, reopened.definition, first.id, 1));
    await reopened.parked(first.id, 2);
    assert.deepEqual(await codingOperations.get(reopened.session, operation.key), operation);
    await assert.rejects(reopened.admit(request("other")), CodingError);
  } finally { await reopened.close(); }
});

test("a newer signal decoder faults closed, without replacing the supervisor or reopening its scope", async t => {
  const app = await fixture(t);
  const first = (await app.parent(await app.admit(request()))).assignments[0]; assert.ok(first);
  const sleeper = await app.parked(first.id);
  const newer = defineSignal({ name: codingChanged.name, version: 2, schema: Type.String() });
  assert.equal(await app.session.signal(sleeper.id, newer, "1:1", "unsupported", context), "delivered");
  const terminal = await app.session.waitForTask(sleeper.id, context);
  assert.equal(terminal.state.outcome.status, "faulted");
  assert.equal(await recoverAborted(app.tasks, app.definition, first.id, 1), false);
  assert.equal((await recordCodingFact(app.session, fact(first.id, 1))).signal, "closed");
  const saved = await app.assignment(first.id);
  assert.equal(saved.route.type, "orphaned");
  assert.equal(saved.factRev, 1); assert.equal(saved.processedRev, 0);
  await assert.rejects(app.admit(request("other")), CodingError);
  assert.equal((await app.live()).length, 0);
  for (const error of app.reports.splice(0)) assert.match(String(error), /newer than/u);
});

test("capacity includes the full unseeded plan, not only currently running supervisors", async t => {
  const held = gate();
  const app = await fixture(t, () => held.promise);
  try {
    const batches = Array.from({ length: 4 }, (_, n) => request("batch-" + n, ...Array.from({ length: 16 }, (_, slot) => n + ":" + slot)));
    for (const batch of batches) await app.admit(batch);
    assert.equal((await app.live()).length, 4);
    assert.equal((await app.session.snapshot(codingOpen, context))?.assignments.length, 64);
    await assert.rejects(app.admit(request("one-too-many")), /assignment limit/u);
    const first = batches[0]; assert.ok(first);
    await app.admit(first);
    assert.equal((await app.tasks.list()).length, 4);
    assert.equal((await app.session.snapshot(codingClaims.directory, context))?.count, 64);
  } finally { held.resolve(); }
});
