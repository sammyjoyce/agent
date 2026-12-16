import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { admitChange, changeScopes } from "../src/coding/admission.js";
import { CodingIntake } from "../src/coding/intake.js";
import { actAnswer, type AnswerAccess } from "../src/coding/answers.js";
import { controlCoding, offerCodingDecision, readCodingWork, recordLegacyResolution, respondCodingDecision } from "../src/coding/decisions.js";
import { assignmentIn, codingClaims, codingDigest, CodingError, codingOperations, parseCoding, piTaskId } from "../src/coding/records.js";
import { inspectCoding } from "../src/coding/recovery.js";
import { beginCodingDrain, completeCodingDrain } from "../src/coding/scopes.js";
import { openConversationDatabase } from "../src/conversation-database.js";
import type { CodingChange } from "../src/generated/CodingChange.js";
import type { CodingDecisionOffer } from "../src/generated/CodingDecisionOffer.js";
import type { CodingDecisionReply } from "../src/generated/CodingDecisionReply.js";
import type { Command, Resolution, Response } from "./fixtures/answer-receiver.js";
import { pump } from "./fixtures/background-runtime.js";
import { openCoding, producer, request } from "./fixtures/coding-runtime.js";

const lane = { coordinator: "fixture", lane: "owner", epoch: "7" };
const audience = { ...lane, principal: "fixture-owner", isolation: "private", destination: "1" };
const change: CodingChange = { forge: "example.invalid", baseRepositoryId: "base", headRepositoryId: "base", baseRef: "main",
  branch: "feature", checkout: "fixture:checkout", pullNumber: 12, head: "a".repeat(40), partition: "private", intent: "repair",
  evidenceId: "check:123", evidenceVersion: "v1", state: "open" };

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "agent-answer-"));
  let app = await openCoding(directory);
  async function close() {
    await app.close();
    assert.deepEqual(app.reports, []);
    assert.equal(app.faux.state.callCount, 0);
  }
  t.after(async () => {
    try { await close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  await app.session.root(context);
  const input = request("answer", "base");
  input.cause.origin = "chat";
  const scopes = changeScopes(input, change);
  const drain = await beginCodingDrain(app.tasks, app.authority, scopes);
  await completeCodingDrain(app.tasks, app.authority, drain, { token: drain.token, inventoryRef: "fixture", quiescent: true, observedAt: Date.now() });
  const lead = await admitChange(app.tasks, app.authority, input, change);
  assert.equal(lead.type, "created");
  const { parentId, assignmentId } = lead;
  await app.parked(assignmentId);
  await app.session.commit(async tx => { (await assignmentIn(tx, assignmentId)).activeAttemptRefs.push(producer.attempt); }, context);
  const offer: CodingDecisionOffer = { parentId, assignmentId, revision: 1, activation: 1, writerGeneration: 1, producer,
    turnId: "private-turn", nativeRequestId: "private-request", head: change.head, digest: "b".repeat(64), action: "runChecks",
    choices: ["approveOnce", "decline"], expiresAt: app.clock.now() + 60_000, version: 1 };
  const access = () => ({ authority: app.authority, current: () => audience });
  const decisionId = await offerCodingDecision(app.tasks, access(), offer);
  const reply: CodingDecisionReply = { ...lane, parentId, assignmentId, decisionId, requestId: "phone", expectedRevision: 1,
    expectedVersion: 1, digest: offer.digest, choice: "approveOnce" };
  const attempts = [reply, { ...reply, requestId: "desktop", choice: "decline" as const }];
  const results = await Promise.allSettled(attempts.map(input => respondCodingDecision(app.tasks, access(), input)));
  const winner = attempts[results.findIndex(result => result.status === "fulfilled")];
  assert.ok(winner && results.some(result => result.status === "rejected" && result.reason instanceof CodingError));
  const { receiptId } = await respondCodingDecision(app.tasks, access(), winner);
  const address = { parentId, assignmentId, decisionId, receiptId };
  const assignment = () => app.assignment(assignmentId);
  await pump(async () => {
    const saved = await assignment();
    return saved.processedRev === saved.factRev && saved.route.type === "current" && !!saved.route.arm;
  });
  const [key] = (await assignment()).operationKeys; assert.ok(key);
  const operation = async () => parseCoding("operation", await codingOperations.get(app.session, key));
  async function reopen() {
    await close();
    const storage = await SqliteStorage.open(await openConversationDatabase(join(directory, "session.sqlite")));
    const report = await inspectCoding(storage).finally(() => storage.close(context));
    app = await openCoding(directory, app.clock);
    return report.holds.map(item => item.reason);
  }
  return { get app() { return app; }, address, key, operation, assignment, reopen, directory, winner, access, offer, scopes, input };
}

test("a managed answer receipt and a bare reference cannot certify native resolution", async t => {
  const { app, address, operation } = await fixture(t);
  await assert.rejects(recordLegacyResolution(app.tasks, app.authority, address, { type: "resolved", resolutionRef: "unrelated" }), CodingError);
  assert.deepEqual((await operation()).ordinals, []);
});

test("recovery holds a dispatch that does not match the pending answer", async t => {
  const f = await fixture(t);
  await f.app.session.commit(async tx => {
    const op = parseCoding("operation", await codingOperations.valueIn(tx, f.key));
    const now = f.app.clock.now();
    op.ordinals.push({ ordinal: 1, dispatchId: "wrong", epoch: "other", writerGeneration: 1, challengeDigest: "wrong",
      attempt: "wrong", disposition: "observed", createdAt: now, updatedAt: now, receiptRefs: ["wrong"], verificationRefs: ["wrong"] });
  }, context);
  assert.ok((await f.reopen()).includes("missing_link"));
  assert.equal(f.app.authority.held, true);
});

async function channel(t: TestContext) {
  const f = await fixture(t);
  const { key, offer, input, scopes, winner, address } = f;
  const directory = await mkdtemp(join(tmpdir(), "agent-native-answer-"));
  const child = fork(new URL("./fixtures/answer-receiver.js", import.meta.url), [], { cwd: directory, execArgv: [] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.connected) child.disconnect();
    await exited;
    await rm(directory, { recursive: true, force: true });
  });
  const [{ response }] = await once(child, "message");
  assert.equal(response.type, "ready");
  const expected = { key, audience, offer, choice: winner.choice, receiptId: address.receiptId, ordinal: 1,
    target: codingDigest([producer.attempt, producer.incarnation, offer.turnId, offer.nativeRequestId]) } as const;
  const target = { receiverBoot: String(response.receiverBoot), channelId: randomUUID(), grantRef: input.grantRef, budgetRef: input.budgetRef,
    head: change.head, target: expected.target, scopeDigest: codingDigest(scopes), choice: winner.choice, receiptId: expected.receiptId,
    expiresAt: f.app.clock.now() + 30_000 };
  let sequence = 0;
  const pending = new Map<number, (result: Response) => void>();
  child.on("message", ({ id, response }: { id: number; response: Response }) => { pending.get(id)?.(response); pending.delete(id); });
  child.once("exit", () => { for (const reply of pending.values()) reply({ type: "refused" }); pending.clear(); });
  function call(command: Command) {
    return new Promise<Response>(resolve => {
      const id = ++sequence;
      pending.set(id, resolve);
      child.send({ id, command });
    });
  }
  assert.equal((await call({ type: "bind", expected, target, now: f.app.clock.now() })).type, "bound");
  const path = join(directory, "consumed.jsonl");
  const receipts = (): Resolution[] => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const revoked = new AbortController(), events: string[] = [];
  type Frame = Extract<Command, { type: "apply" }>["frame"];
  let frame: Frame | undefined, loseReply = false;
  const access: AnswerAccess = {
    get tasks() { return f.app.tasks; }, get authority() { return f.app.authority; }, closed: revoked.signal, timeoutMs: 10_000,
    current: () => audience, answerGrant: () => input.grantRef, currentTarget: () => target,
    currentOffer: id => {
      assert.deepEqual(id, { assignmentId: offer.assignmentId, producer, turnId: offer.turnId, nativeRequestId: offer.nativeRequestId });
      return offer;
    },
    async prepare(subject) {
      events.push("prepare");
      const result = await call({ type: "prepare", subject });
      if (result.type === "prepared") return result.challenge;
    },
    async apply(take) {
      frame = take();
      assert.equal(take(), undefined);
      if (!frame) return;
      events.push("apply");
      const response = await call({ type: "apply", frame, loseReply });
      if (response.type !== "consumed") throw new Error("No native response");
    },
    async inspect(key) {
      events.push("inspect");
      return receipts().find(item => item.subject.key === key);
    },
  };
  async function run(receiver: AnswerAccess | undefined, interrupt?: "claim" | "settlement") {
    const { app } = f;
    const task = await app.parked(offer.assignmentId);
    const runtime: Parameters<typeof actAnswer>[0] = { taskId: piTaskId(task.id), conversationId: task.conversationId, signal: t.signal,
      now: app.clock.now, async commit(change, context, options) {
        await app.session.commit(change, context, options);
        if (interrupt === "claim" && options?.persistence?.kind === "immediate") throw new Error("Lost commit response");
      } };
    async function read(tx: Tx) {
      const saved = await app.tasks.codingIn(tx, offer.parentId); assert.ok(saved);
      const assignment = await assignmentIn(tx, offer.assignmentId);
      const claims = [];
      for (const id of assignment.claimKeys) claims.push(codingDigest(await codingClaims.valueIn(tx, id)));
      const observed = codingDigest([saved.parent, assignment, claims, await codingOperations.valueIn(tx, key)]);
      return { parent: saved.parent, tasks: app.tasks, assignment, observed };
    }
    const observed = await app.session.commit(async tx => (await read(tx)).observed, context);
    const settle = await actAnswer(runtime, context, { phase: "act", key, observed }, receiver, read);
    if (settle) {
      if (interrupt === "settlement") throw new Error("Lost settlement");
      await app.session.commit(settle, context);
    }
  }
  async function control(action: "pause" | "stop") {
    await controlCoding(f.app.tasks, f.access(), { ...lane, action, parentId: offer.parentId, expectedActivation: 1,
      requestId: action, expectedRevision: 1, expectedControlVersion: 0 });
  }
  return { f, access, run, receipts, events, target, control, expected, call, revoked, exited,
    frame: () => frame, loseReply: () => { loseReply = true; },
    status: async () => (await readCodingWork(f.app.tasks, f.access()))[0] };
}

test("a changed startup plan with the original lane, head and grant reference cannot redeem an old answer", async t => {
  const { f, access, events, receipts } = await channel(t);
  const { route } = await f.assignment();
  assert.ok(route.type === "current");
  const request = { ...f.input, outcome: "Unrelated objective" };
  const intake = await CodingIntake.install(f.app.tasks, f.app.authority, { lane: lane.lane, epoch: lane.epoch,
    policy: { coordinator: lane.coordinator, plans: [
      { origin: { type: "chat", project: "demo" }, request, change, responders: [{ type: "unixOwner" }],
        observedAt: f.app.clock.now(), expiresAt: f.app.clock.now() + 30_000 },
    ] } });
  await intake.connectNative(access);
  await f.app.parked(f.offer.assignmentId, 1, route.ordinal + 1);
  assert.deepEqual(events, []);
  assert.deepEqual(receipts(), []);
  assert.deepEqual((await f.operation()).ordinals, []);
});

test("an expired admission plan still delivers a bound native answer after disable and restart", async t => {
  const { f, access, events, receipts } = await channel(t);
  const observedAt = f.app.clock.now();
  await f.app.authority.setAdmissions(false);
  await f.reopen();
  f.app.clock.advance(2);
  const intake = await CodingIntake.install(f.app.tasks, f.app.authority, { lane: lane.lane, epoch: lane.epoch,
    policy: { coordinator: lane.coordinator, plans: [
      { origin: { type: "chat", project: "demo" }, request: f.input, change, responders: [{ type: "unixOwner" }],
        observedAt, expiresAt: observedAt + 1 },
    ] } });
  const { route } = await f.assignment();
  assert.equal(route.type, "current");
  await intake.connectNative(access);
  await f.app.parked(f.offer.assignmentId, 1, route.ordinal + 1);
  assert.deepEqual(events, ["prepare", "apply", "inspect"]);
  assert.equal((await f.operation()).ordinals[0]?.disposition, "observed");
  assert.equal(receipts().length, 1);
});

test("Pi resumes a reserved answer through the private receiver and only inspects after a lost reply", { timeout: 15_000 }, async t => {
  const c = await channel(t);
  const { f, access, events, receipts } = c;
  const startup = () => ({ lane: lane.lane, epoch: lane.epoch, policy: { coordinator: lane.coordinator, plans: [
    { origin: { type: "chat", project: "demo" }, request: f.input, change, responders: [{ type: "unixOwner" }],
      observedAt: f.app.clock.now(), expiresAt: f.app.clock.now() + 30_000 },
  ] } });
  const connect = async () => {
    const intake = await CodingIntake.install(f.app.tasks, f.app.authority, startup());
    return intake.connectNative(access);
  };
  c.loseReply();
  await connect();
  assert.deepEqual(await c.exited, [null, "SIGKILL"]);
  await pump(async () => (await f.operation()).ordinals[0]?.disposition === "unknown");
  assert.deepEqual(events, ["prepare", "apply"]);
  assert.equal(receipts().length, 1);
  const report = await f.reopen();
  assert.ok(report.includes("uncertain_operation"));
  await connect();
  await pump(async () => (await f.operation()).ordinals[0]?.disposition === "observed");
  assert.deepEqual(events, ["prepare", "apply", "inspect"]);
  assert.equal(receipts().length, 1);
  assert.equal((await f.operation()).ordinals.length, 1);
  assert.ok(!(await f.reopen()).includes("uncertain_operation"));
});

test("two authorized answers and two racing dispatches consume exactly the reserved K and choice", async t => {
  const c = await channel(t), { f, access, run } = c;
  const before = await f.operation();
  assert.equal(before.target, c.expected.target);
  assert.deepEqual(before.ordinals, []);
  assert.equal((await c.status())?.state, "answerPending");
  await run(undefined);
  assert.deepEqual(c.events, []);
  let release = () => {};
  const both = new Promise<void>(resolve => { release = resolve; });
  const prepare: AnswerAccess["prepare"] = async (subject, signal) => {
    const result = await access.prepare(subject, signal);
    if (c.events.length === 2) release();
    await both;
    return result;
  };
  await Promise.all([run({ ...access, prepare }), run({ ...access, prepare })]);
  assert.deepEqual(c.events, ["prepare", "prepare", "apply", "inspect"]);
  const [native] = c.receipts(); assert.ok(native);
  assert.deepEqual(native.subject, c.expected);
  const frame = c.frame(); assert.ok(frame);
  assert.equal((await c.call({ type: "apply", frame, loseReply: false })).type, "refused");
  const reasons = await f.reopen();
  assert.ok(!reasons.some(reason => ["missing_link", "incomplete_history", "pending_operation", "uncertain_operation",
    "unverified_outcome", "pending_decision"].includes(reason)));
  const saved = await f.operation();
  assert.deepEqual({ ...saved, ordinals: [] }, before);
  const [dispatch] = saved.ordinals;
  assert.equal(dispatch?.disposition, "observed");
  assert.equal(dispatch.challengeDigest, native.challengeDigest);
  assert.deepEqual(dispatch.receiptRefs, [f.address.receiptId]);
  assert.deepEqual(dispatch.verificationRefs, [native.resolutionRef]);
  assert.equal(readFileSync(join(f.directory, "session.sqlite")).includes(frame.nonce), false);
  assert.deepEqual(await respondCodingDecision(f.app.tasks, f.access(), f.winner), { receiptId: f.address.receiptId, status: "resolved" });
  await run(access);
  assert.deepEqual(c.receipts(), [native]);
  assert.equal(c.events.length, 4);
});

test("a withdrawn grant, foreign lane, changed native question or wrong target never reaches prepare", async t => {
  const { f, run, access, receipts, events, target } = await channel(t);
  const { offer } = f;
  for (const changed of [{ principal: "other" }, { epoch: "8" }, { isolation: "other" }, { lane: "observer" }, { destination: "2" }]) {
    await run({ ...access, current: () => ({ ...audience, ...changed }) });
  }
  await run({ ...access, answerGrant: () => undefined });
  await run({ ...access, currentOffer: () => undefined });
  for (const changed of [{ digest: "c".repeat(64) }, { writerGeneration: 2 }, { producer: { ...producer, attempt: "other" } }, { turnId: "next" },
    { nativeRequestId: "other" }, { head: "other" }, { producer: { ...producer, incarnation: "next" } }, { activation: 2 },
    { revision: 2 }, { version: 2 }, { choices: ["cancel" as const] }]) {
    await run({ ...access, currentOffer: () => ({ ...offer, ...changed }) });
  }
  await run({ ...access, currentTarget: () => undefined });
  for (const changed of [{ target: "other" }, { head: "other" }, { receiptId: "wrong" }, { grantRef: "revoked" },
    { scopeDigest: "wrong" }, { budgetRef: "wrong" }, { choice: "cancel" as const }, { expiresAt: f.app.clock.now() }]) {
    await run({ ...access, currentTarget: () => ({ ...target, ...changed }) });
  }
  f.app.clock.advance(60_000);
  await run(access);
  assert.deepEqual(events, []);
  assert.deepEqual(receipts(), []);
  assert.deepEqual((await f.operation()).ordinals, []);
});

test("archive quarantine withholds an otherwise valid pending answer", async t => {
  const { f, events, access, run } = await channel(t);
  writeFileSync(join(f.directory, "coding-quarantine"), "test");
  await f.reopen();
  assert.equal(f.app.authority.held, true);
  await run(access);
  assert.deepEqual(events, []);
  assert.deepEqual((await f.operation()).ordinals, []);
});

test("a draining scope or a draining attempt cannot prepare", async t => {
  const { f, events, access, run } = await channel(t);
  await f.app.session.commit(async tx => { (await assignmentIn(tx, f.offer.assignmentId)).drainingAttemptRefs.push(producer.attempt); }, context);
  await run(access);
  await f.app.session.commit(async tx => { (await assignmentIn(tx, f.offer.assignmentId)).drainingAttemptRefs = []; }, context);
  await beginCodingDrain(f.app.tasks, f.app.authority, f.scopes);
  await run(access);
  assert.deepEqual(events, []);
  assert.deepEqual((await f.operation()).ordinals, []);
});

test("an expired, overlong or misbound challenge leaves the original reservation untouched", async t => {
  const { f, access, run, expected } = await channel(t);
  const challenge = await access.prepare(expected, t.signal); assert.ok(challenge);
  for (const changed of [{ expiresAt: f.app.clock.now() }, { expiresAt: f.offer.expiresAt }, { channelId: randomUUID() },
    { receiverBoot: randomUUID() }, { nonce: "" }, { subject: { ...expected, key: "unknown" } }, { grantDigest: "other" }]) {
    await run({ ...access, prepare: async () => ({ ...challenge, ...changed }) });
  }
  assert.deepEqual((await f.operation()).ordinals, []);
});

test("a fresh head that supersedes the question during prepare cannot consume the old answer", async t => {
  const { f, run, events, access } = await channel(t);
  await run({ ...access, async prepare(subject, signal) {
    const result = await access.prepare(subject, signal);
    const input = request("change-head", "base");
    await admitChange(f.app.tasks, f.app.authority, input, { ...change, head: "c".repeat(40) });
    return result;
  } });
  assert.equal((await f.assignment()).decisions?.[0]?.closed, "superseded");
  await run(access);
  assert.deepEqual(events, ["prepare"]);
  assert.deepEqual((await f.operation()).ordinals, []);
});

test("a disable racing an authorized answer handoff does not strand its durable claim", async t => {
  const { f, run, access, receipts } = await channel(t);
  await run({ ...access, async apply(take, signal) {
    await f.app.authority.setAdmissions(false);
    await access.apply(take, signal);
  } });
  assert.equal(receipts().length, 1);
  assert.equal((await f.operation()).ordinals[0]?.disposition, "observed");
});

for (const fault of ["revoked", "expired", "offer", "target", "pause", "stop", "drain", "superseded"] as const) {
  test(fault + " after the durable claim fences handoff, including after reopen", async t => {
    const c = await channel(t), { f, run, access } = c;
    let attempted: string | undefined;
    await run({ ...access, async apply(take, signal) {
      attempted = (await f.operation()).ordinals[0]?.disposition;
      switch (fault) {
        case "revoked": c.revoked.abort(); break;
        case "expired": f.app.clock.advance(5_000); break;
        case "offer": f.offer.nativeRequestId = "different"; break;
        case "target": c.target.head = "c".repeat(40); break;
        case "pause": case "stop": await c.control(fault); break;
        case "drain": await beginCodingDrain(f.app.tasks, f.app.authority, f.scopes); break;
        case "superseded": await offerCodingDecision(f.app.tasks, f.access(), { ...f.offer, version: 2 }); break;
        default: fault satisfies never;
      }
      await access.apply(take, signal);
    } });
    assert.equal(attempted, "attempting");
    assert.equal((await c.status())?.unknownAnswers, 1);
    assert.equal((await f.operation()).ordinals[0]?.disposition, "unknown");
    const holds = await f.reopen();
    assert.ok(holds.includes("uncertain_operation") && holds.includes("pending_decision"));
    f.app.session.resume();
    await run({ ...access, closed: t.signal });
    assert.deepEqual(c.events, ["prepare", "inspect"]);
    assert.deepEqual(c.receipts(), []);
    assert.deepEqual((await f.assignment()).operationKeys, [f.key]);
  });
}

test("an interrupted owner confirmation cannot take a retained frame later", async t => {
  const { f, access, run, revoked, events } = await channel(t);
  let delayed: Parameters<AnswerAccess["apply"]>[0] | undefined;
  await run({ ...access, apply(take) {
    delayed = take;
    revoked.abort();
    return new Promise<void>(() => {});
  } });
  assert.ok(delayed);
  assert.equal(delayed(), undefined);
  assert.deepEqual(events, ["prepare"]);
  assert.equal((await f.operation()).ordinals[0]?.disposition, "unknown");
});

test("lost claim confirmation cannot issue a frame, even when the durable callback ran", async t => {
  const { f, access, run, events, receipts } = await channel(t);
  await assert.rejects(run(access, "claim"), /Lost commit response/u);
  assert.equal((await f.operation()).ordinals[0]?.disposition, "attempting");
  assert.ok((await f.reopen()).includes("uncertain_operation"));
  await run(access);
  assert.deepEqual(events, ["prepare", "inspect"]);
  assert.deepEqual(receipts(), []);
  assert.equal((await f.operation()).ordinals[0]?.disposition, "unknown");
});

test("SIGKILL after native consumption loses the reply, and only the exact read-back settles after reopen", async t => {
  const c = await channel(t), { f, access, run } = c;
  c.loseReply();
  await run(access);
  assert.deepEqual(await c.exited, [null, "SIGKILL"]);
  assert.equal((await c.status())?.state, "answerUnknown");
  const [native] = c.receipts(); assert.ok(native);
  assert.ok((await f.reopen()).includes("uncertain_operation"));
  for (const changed of [{ key: "wrong" }, { choice: "cancel" as const }, { receiptId: "wrong" }, { target: "wrong" },
    { offer: { ...f.offer, turnId: "other" } }, { audience: { ...audience, epoch: "8" } }]) {
    await run({ ...access, inspect: async () => ({ ...native, subject: { ...native.subject, ...changed } }) });
  }
  await run({ ...access, inspect: async () => ({ ...native, challengeDigest: "wrong" }) });
  assert.equal((await c.status())?.state, "answerUnknown");
  await assert.rejects(recordLegacyResolution(f.app.tasks, f.app.authority, f.address,
    { type: "resolved", resolutionRef: native.resolutionRef }), CodingError);
  await run({ ...access, currentOffer: () => undefined, currentTarget: () => undefined });
  assert.deepEqual(c.events, ["prepare", "apply", "inspect"]);
  assert.equal((await f.operation()).ordinals[0]?.disposition, "observed");
  assert.deepEqual(c.receipts(), [native]);
  assert.ok(!(await f.reopen()).includes("uncertain_operation"));
});

test("a transport acknowledgment alone cannot resolve a question, and a lost settlement cannot mint another send", async t => {
  const { f, run, access, status, events, receipts, control } = await channel(t);
  await run({ ...access, inspect: async () => undefined });
  assert.equal((await status())?.state, "answerUnknown");
  await control("stop");
  await assert.rejects(run(access, "settlement"), /Lost settlement/u);
  assert.ok((await f.reopen()).includes("uncertain_operation"));
  await run(access);
  assert.deepEqual(events, ["prepare", "apply", "inspect", "inspect"]);
  assert.equal(receipts().length, 1);
  assert.equal((await status())?.state, "stopping");
  assert.equal((await status())?.unknownAnswers, 0);
  assert.deepEqual((await f.operation()).ordinals.map(item => item.disposition), ["observed"]);
});
