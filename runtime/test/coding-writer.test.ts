import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { admitChange, protectOutside } from "../src/coding/admission.js";
import { controlCoding } from "../src/coding/decisions.js";
import { coolQuotaIn, quotaKey, recordQuotaUsageIn } from "../src/coding/quota.js";
import { codingClaims, CodingError, codingOperations, parseCoding } from "../src/coding/records.js";
import { inspectCoding } from "../src/coding/recovery.js";
import { beginCodingDrain } from "../src/coding/scopes.js";
import { recordWriterExit, writerExitSubject } from "../src/coding/writer-exit.js";
import { openConversationDatabase } from "../src/conversation-database.js";
import { ConfirmGate } from "../src/failover/owner-gate.js";
import type { EffectReceipt } from "../src/generated/EffectReceipt.js";
import type { HostCommand } from "../src/generated/HostCommand.js";
import type { HostResult } from "../src/generated/HostResult.js";
import { protocolLines, validEvent, validRequest } from "../src/protocol.js";
import { pump } from "./fixtures/background-runtime.js";
import { openCoding } from "./fixtures/coding-runtime.js";
import { openWriter, parseWriterPlan, writerPlan } from "./fixtures/coding-writer.js";
import { latch } from "./fixtures/failover-fault-proxy.js";
import { writerPeer as peer } from "./fixtures/writer-peer.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
type Command = Extract<HostCommand, { type: "prepare" | "apply" | "inspect_effect" }>;
type Options = Parameters<typeof openWriter>[1];

async function sandbox(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "coding-writer-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function open(directory: string, node: ReturnType<typeof peer>, options: Partial<Options> = {}) {
  const frames: { command: Command; reply(result: HostResult): boolean }[] = [];
  const sent: string[] = [];
  const app = await openWriter(directory, { route: node.route, plan: node.plan, mode: "fresh", clock: node.clock, requestId: 1,
    emit(id, callId, envelope) {
      assert.ok(envelope.type === "on_node" && envelope.host_id === node.route.host_id);
      const { command } = envelope;
      assert.ok(command.type === "prepare" || command.type === "apply" || command.type === "inspect_effect");
      sent.push(command.type);
      frames.push({ command, reply: result => app.hosts.reply(id, callId, result) });
    }, ...options });
  async function next() {
    await pump(() => {
      if (app.reports.length) throw app.reports[0];
      return frames.length > 0;
    });
    const frame = frames.shift(); assert.ok(frame);
    return frame;
  }
  async function prepare(index: number) {
    const target = app.targets[index]; assert.ok(target);
    const frame = await next();
    assert.deepEqual(frame.command, { type: "prepare", target });
    const prefix = (await app.operations()).slice(0, index);
    assert.deepEqual(prefix.map(operation => operation.ordinals[0]?.effect?.proof), node.applied.map(receipt => receipt.proof));
    const challenge = node.challenge(target);
    return { challenge, respond: () => frame.reply({ type: "prepared", challenge }), reply: frame.reply };
  }
  async function apply(index: number) {
    const { challenge, respond } = await prepare(index);
    assert.ok(respond());
    const { command, reply } = await next();
    assert.deepEqual(command, { type: "apply", challenge });
    const operation = (await app.operations())[index];
    assert.equal(operation?.ordinals[0]?.disposition, "attempting");
    return { challenge, reply };
  }
  async function accept(index: number) {
    const { challenge, reply } = await apply(index);
    const receipt = node.consume(challenge);
    assert.ok(reply({ type: "applied", receipt }));
    return receipt;
  }
  async function inspect(receipt: EffectReceipt | null) {
    const { command, reply } = await next();
    assert.ok(command.type === "inspect_effect");
    assert.ok(reply({ type: "inspected", target: command.target, receipt }));
    await app.settled();
    assert.deepEqual(sent, ["inspect_effect"]);
    return command.target;
  }
  return { ...app, prepare, apply, accept, inspect, sent };
}

test("only independent native exit closes the writer, retains every receipt and forbids replay", async t => {
  const directory = await sandbox(t), node = peer("pi_steer"), app = await open(directory, node);
  const id = app.assignmentId;
  try {
    await app.start();
    for (let i = 0; i < 4; i++) await app.accept(i);
    await app.settled();
    const original = await app.operations();
    const { challenge, source } = await writerExitSubject(app.tasks, app.authority, id);
    const observedAt = node.clock.now();
    const proof = { challenge, source, observedAt, expiresAt: observedAt + 15_000, evidenceDigest: hash("exit"),
      commandsDrained: true, descendantsExited: true, inputsSettled: true, cannotResume: true,
      manifest: { artifact: { type: "privateSnapshot" as const, digest: hash("snapshot"), dirtyDigest: hash("dirty") },
        remainingChecks: [], knownFailures: [], constraints: [] } };
    const access = { authority: app.authority, closed: new AbortController().signal, current: () => proof, evidence: () => Buffer.from("exit") };
    for (const change of [{ challenge: hash("other") }, { inputsSettled: false }, { descendantsExited: false },
      { cannotResume: false }, { commandsDrained: false }, { expiresAt: observedAt }, { evidenceDigest: hash("substitute") }]) {
      await assert.rejects(recordWriterExit(app.tasks, { ...access, current: () => ({ ...proof, ...change }) }, id), CodingError);
      assert.deepEqual((await app.assignment(id)).activeAttemptRefs, [source.attemptId]);
    }
    await recordWriterExit(app.tasks, access, id);
    await recordWriterExit(app.tasks, access, id);
    assert.deepEqual((await app.assignment(id)).activeAttemptRefs, []);
    assert.deepEqual(await app.operations(), original);
  } finally { await app.close(); }
  const reopened = await open(directory, node, { mode: "reopen" });
  try {
    await reopened.start(); await reopened.settled();
    assert.deepEqual(reopened.sent, []);
    assert.ok((await reopened.assignment(id)).writerExit);
  } finally { await reopened.close(); }
});

for (const correction of ["pi_steer", "pi_follow_up"] as const) {
  test(`managed writer commits placement, start, prompt and ${correction} under separate grants without a model`, async t => {
    const directory = await sandbox(t), node = peer(correction);
    const { targets } = writerPlan(node.route, node.plan);
    const actions = ["place_link", "start_pi", "pi_prompt", correction];
    assert.deepEqual(targets.map(target => target.action), actions);
    assert.equal(new Set(targets.map(target => target.key)).size, actions.length);
    assert.equal(new Set(targets.map(target => target.grant_digest)).size, actions.length);
    const app = await open(directory, node, { approve: action => targets.find(target => target.action === action) });
    try {
      await app.start();
      for (let grant = 0; grant < actions.length; grant++) {
        const receipt = await app.accept(grant);
        assert.equal(receipt.target.attempt_id, node.plan.launch_id);
        assert.deepEqual(receipt.target, targets[grant]);
        assert.doesNotMatch(JSON.stringify(receipt.target), /synthetic|brief|checkout|private/u);
      }
      await app.settled();
      assert.deepEqual(app.sent, actions.flatMap(() => ["prepare", "apply"]));
      const operations = await app.operations();
      assert.deepEqual(operations.map(item => item.key), targets.map(item => item.key));
      for (const [index, operation] of operations.entries()) {
        const [dispatch] = operation.ordinals, receipt = node.applied[index];
        assert.ok(dispatch?.effect && receipt && !dispatch.counter);
        assert.equal(operation.ordinals.length, 1);
        assert.equal(dispatch.disposition, "accepted");
        assert.deepEqual(dispatch.effect.target, receipt.target);
        assert.deepEqual(dispatch.effect.proof, receipt.proof);
        assert.deepEqual(dispatch.receiptRefs, [receipt.receipt_id]);
        assert.deepEqual(dispatch.verificationRefs, []);
      }
      const ledger = await codingClaims.get(app.session, quotaKey(app.offer.quota.pool));
      assert.equal(ledger?.quota?.charges.length, 1);
      assert.deepEqual(ledger.quota.charges[0]?.grant, app.offer.quota.grant);
      const assignment = await app.assignment(app.assignmentId);
      for (const key of assignment.claimKeys) {
        const claim = await codingClaims.get(app.session, key);
        assert.equal(claim?.gate?.type, "managed");
        assert.deepEqual(claim?.reservations[0]?.operationKeys, assignment.operationKeys);
      }
      await assert.rejects(protectOutside(app.session, { principal: "other", provenance: "inventory", scopes: app.scopes }), CodingError);
      assert.deepEqual((await app.parent(app.parentId)).acceptedEvidence, []);
      assert.equal(app.faux.state.callCount, 0);
      assert.deepEqual(app.reports, []);
    } finally { await app.close(); }
    const reopened = await open(directory, node, { mode: "reopen" });
    try {
      await reopened.start();
      await reopened.settled();
      assert.deepEqual(reopened.sent, []);
      assert.deepEqual((await reopened.operations()).map(item => item.ordinals[0]?.effect?.proof), node.applied.map(item => item.proof));
    } finally { await reopened.close(); }
  });
}

async function report(directory: string) {
  const storage = await SqliteStorage.open(await openConversationDatabase(join(directory, "session.sqlite")));
  const recovery = await inspectCoding(storage).finally(() => storage.close(context));
  return recovery.holds.map(hold => hold.reason);
}

for (const blocked of ["unavailable", "soft limit", "wrong model", "insufficient"] as const) {
  test(`a writer with ${blocked} capacity cannot claim or prepare placement`, async t => {
    const node = peer();
    const app = await open(await sandbox(t), node, { capacity(view) {
      const { observation } = view;
      switch (blocked) {
        case "unavailable": return;
        case "soft limit": return { observation: { ...observation, enforced: false } };
        case "wrong model": return { observation: { ...observation, effectiveModel: "unapproved" } };
        case "insufficient": return { observation: { ...observation, available: 1 } };
        default: blocked satisfies never; assert.fail();
      }
    } });
    try {
      await app.start();
      await app.settled();
      assert.deepEqual(app.sent, []);
      assert.deepEqual(await app.operations(), []);
      assert.equal(await codingClaims.get(app.session, quotaKey(app.offer.quota.pool)), undefined);
    } finally { await app.close(); }
  });
}

test("a provider reset hint wakes the supervisor for evidence, not another attempt", async t => {
  const node = peer(), now = node.clock.now();
  const app = await open(await sandbox(t), node);
  try {
    assert.ok(await app.session.commit(tx => coolQuotaIn(tx, app.offer.quota.pool, {
      type: "rate_limit", observedAt: now, resetAt: now + 7000, evidenceRef: "trusted-limit",
    }, now), context));
    await app.start();
    assert.equal((await app.settled()).state.until, now + 7000);
    node.clock.advance(7000);
    const waiting = await app.parked(app.assignmentId, 1, 2);
    assert.equal(waiting.state.until, node.plan.expires_at_ms);
    assert.deepEqual(await app.operations(), []);
    assert.deepEqual(app.sent, []);
  } finally { await app.close(); }
});

for (const change of ["throttle", "budget exhausted", "revoked", "disabled"] as const) {
  test(`a writer ${change} during ownership confirmation cannot emit after reserving spend`, async t => {
    const directory = await sandbox(t), node = peer();
    node.route.owner_epoch = 1;
    const pending = latch();
    let confirms = 0, live = true;
    const gate = enrolled(1, async () => { if (++confirms === 2) await pending.released; });
    const app = await open(directory, node, { gate, capacity: view => live ? view : undefined });
    try {
      await app.start();
      assert.ok((await app.prepare(0)).respond());
      await pump(() => confirms === 2);
      const { pool, grant } = app.offer.quota;
      if (change === "disabled") await app.authority.setAdmissions(false);
      else if (change === "revoked") live = false;
      else if (change === "throttle") {
        const now = node.clock.now();
        assert.ok(await app.session.commit(tx => coolQuotaIn(tx, pool, {
          type: "rate_limit", observedAt: now, evidenceRef: "provider-rate-limit", resetAt: now + 5000,
        }, now), context));
      } else {
        assert.equal(await app.session.commit(tx => recordQuotaUsageIn(tx, pool, grant.attempt, 1, grant.reserve), context), "recorded");
      }
      pending.release();
      await app.settled();
      assert.deepEqual(app.sent, ["prepare"]);
      assert.equal((await app.operations())[0]?.ordinals[0]?.disposition, "unknown");
      const claim = await codingClaims.get(app.session, quotaKey(pool));
      assert.deepEqual(claim?.quota?.charges.map(charge => charge.grant.attempt), [grant.attempt]);
    } finally { pending.release(); await app.close(); }
    const reopened = await open(directory, node, { mode: "reopen", gate: enrolled(1) });
    try {
      await reopened.start();
      await reopened.inspect(null);
      assert.deepEqual(node.applied, []);
    } finally { await reopened.close(); }
  });
}

test("the first dispatch reserves one account slice before delivering placement and never refunds a lost receipt", async t => {
  const directory = await sandbox(t), node = peer();
  const app = await open(directory, node);
  try {
    await app.start();
    await app.apply(0);
    const dispatch = (await app.operations())[0]?.ordinals[0];
    assert.ok(dispatch?.quotaKey);
    const claim = await codingClaims.get(app.session, dispatch.quotaKey);
    assert.deepEqual(claim?.quota?.charges.map(charge => [charge.grant.attempt, charge.dispatchId, charge.state.type]),
      [[node.plan.launch_id, dispatch.dispatchId, "reserved"]]);
    app.hosts.finish(1);
    await app.settled();
  } finally { app.hosts.finish(1); await app.close(); }
  const reopened = await open(directory, node, { mode: "reopen" });
  try {
    await reopened.start();
    await reopened.inspect(null);
    const dispatch = (await reopened.operations())[0]?.ordinals[0];
    assert.ok(dispatch?.quotaKey);
    const claim = await codingClaims.get(reopened.session, dispatch.quotaKey);
    assert.deepEqual(claim?.quota?.charges.map(charge => charge.state.type), ["reserved"]);
    assert.equal(dispatch.disposition, "unknown");
  } finally { await reopened.close(); }
});

test("one grant per open cannot skip a step, replace the plan, or add an alternate correction", async t => {
  const directory = await sandbox(t), node = peer();
  const ids = writerPlan(node.route, node.plan).targets.map(target => target.key);
  async function run(mode: Options["mode"], action: NonNullable<Options["action"]>, index?: number, plan = node.plan) {
    const app = await open(directory, node, { mode, action, plan });
    try {
      await app.start();
      if (index !== undefined) await app.accept(index);
      await app.settled();
      assert.deepEqual(app.sent, index === undefined ? [] : ["prepare", "apply"]);
      assert.deepEqual(app.targets.map(target => target.key), ids);
      assert.deepEqual((await app.operations()).map(item => item.key), ids.slice(0, node.applied.length));
    } finally { await app.close(); }
  }
  await run("fresh", "pi_prompt");
  await run("reopen", "place_link", 0);
  await run("reopen", "start_pi", undefined, { ...node.plan, launch_id: randomUUID() });
  await run("reopen", "start_pi", undefined, { ...node.plan, pi_prompt: hash("different") });
  await run("reopen", "start_pi", 1);
  await run("reopen", "pi_prompt", 2);
  await run("reopen", "pi_steer", 3);
  const alternate = { ...node.plan, pi_follow_up: hash("alternate") };
  assert.throws(() => parseWriterPlan(alternate));
  delete alternate.pi_steer;
  await run("reopen", "pi_follow_up", undefined, alternate);
  assert.deepEqual(node.applied.map(item => item.target.action), ["place_link", "start_pi", "pi_prompt", "pi_steer"]);
  const holds = await report(directory);
  assert.equal(holds.filter(reason => reason === "unverified_outcome").length, 4);
  assert.ok(holds.includes("unverified_instance"));
  assert.ok(!holds.includes("incomplete_history"));
});

test("a counter-style inert admission cannot activate a matching writer, nor can a mismatched local approval", async t => {
  const node = peer();
  const legacy = await open(await sandbox(t), node);
  try {
    await legacy.admit(legacy.admission);
    await legacy.settled();
    assert.deepEqual(await legacy.operations(), []);
    assert.deepEqual(legacy.sent, []);
  } finally { await legacy.close(); }
  const [target] = writerPlan(node.route, node.plan).targets;
  assert.ok(target);
  const mismatch = await open(await sandbox(t), node, { approve: () => ({ ...target, grant_digest: hash("different grant") }) });
  try {
    await mismatch.start();
    await mismatch.settled();
    assert.deepEqual(await mismatch.operations(), []);
    assert.deepEqual(mismatch.sent, []);
  } finally { await mismatch.close(); }
});

for (const reason of ["denied", "pause", "stop", "drain", "changed head", "expired", "revoked", "route", "activation", "wrong challenge"] as const) {
  test(`after preparation, ${reason} cannot pass the immediate writer claim`, async t => {
    const directory = await sandbox(t), node = peer();
    const app = await open(directory, node);
    try {
      await app.start();
      const pending = await app.prepare(0);
      if (reason === "pause" || reason === "stop") {
        const lane = { coordinator: node.route.coordinator_id, lane: "owner", epoch: "1" };
        await controlCoding(app.tasks, { authority: app.authority, current: () => ({ ...lane, principal: app.offer.principal,
          destination: app.offer.destination, isolation: app.offer.isolation }) }, { ...lane, parentId: app.parentId, requestId: reason,
          expectedRevision: 1, expectedActivation: 1, expectedControlVersion: 0, action: reason });
      }
      if (reason === "drain") await beginCodingDrain(app.tasks, app.authority, app.scopes);
      if (reason === "changed head") {
        const input = structuredClone(app.admission);
        input.cause.requestId = "another-change";
        assert.equal((await admitChange(app.tasks, app.authority, input, { ...app.change, head: "b".repeat(40) })).type, "joined");
      }
      if (reason === "activation") await app.session.commit(async tx => {
        const saved = await app.tasks.codingIn(tx, app.parentId); assert.ok(saved);
        saved.parent.activation++;
      }, context);
      if (reason === "expired") node.clock.advance(120_000);
      if (reason === "route") node.route.connection_id = randomUUID();
      if (reason === "revoked") app.revoke();
      if (reason === "wrong challenge") pending.challenge.target.payload_digest = hash("another payload");
      if (reason === "denied") pending.reply({ type: "failed", message: "No grant" });
      else pending.respond();
      await app.settled();
      assert.deepEqual(app.sent, ["prepare"]);
      assert.deepEqual((await app.operations()).map(operation => operation.ordinals), [[]]);
    } finally { await app.close(); }
    if (reason === "denied" || reason === "revoked" || reason === "drain") {
      const reopened = await open(directory, node, { mode: "reopen" });
      try {
        await reopened.start();
        await reopened.settled();
        assert.deepEqual(reopened.sent, []);
        assert.deepEqual((await reopened.operations())[0]?.ordinals, []);
      } finally { await reopened.close(); }
    }
  });
}

for (const [step, reason] of [[0, "missing"], [0, "host"], [0, "instance"], [0, "launch"], [0, "placement"], [0, "birth"],
  [0, "extra field"], [1, "incarnation"], [1, "session"], [1, "child"], [2, "session"], [2, "disposition"],
  [3, "incarnation"], [3, "disposition"]] as const) {
  test(`step ${step + 1}: a mismatched ${reason} proof keeps the original slot uncertain`, async t => {
    const directory = await sandbox(t), node = peer();
    const app = await open(directory, node);
    try {
      await app.start();
      for (let i = 0; i < step; i++) await app.accept(i);
      const { challenge, reply } = await app.apply(step);
      const receipt = node.consume(challenge);
      const proof = receipt.proof; assert.ok(proof);
      if (reason === "missing") delete receipt.proof;
      if (reason === "extra field") Object.assign(proof, { unsupported: true });
      if (reason === "incarnation") proof.incarnation = randomUUID();
      if (reason === "session") proof.session_id = randomUUID();
      if (proof.type === "placed") {
        if (reason === "host") proof.host_id = "another-node";
        if (reason === "instance") proof.instance_id = randomUUID();
        if (reason === "launch") proof.launch_id = randomUUID();
        if (reason === "placement") proof.block_id = "wrong-block";
        if (reason === "birth") proof.link.start_ticks = 0;
      }
      if (proof.type === "started" && reason === "child") proof.child.pid = 0;
      if (proof.type === "input" && reason === "disposition") proof.disposition = step === 2 ? "queued" : "started";
      assert.ok(reply({ type: "applied", receipt }));
      await app.settled();
      const operations = await app.operations();
      assert.equal(operations.length, step + 1);
      const dispatch = operations.at(-1)?.ordinals[0];
      assert.equal(dispatch?.disposition, "unknown");
      assert.equal(dispatch.effect?.proof, undefined);
      assert.deepEqual(dispatch.receiptRefs, []);
      assert.equal(app.sent.length, 2 * (step + 1));
    } finally { await app.close(); }
    assert.ok((await report(directory)).includes("uncertain_operation"));
  });
}

function enrolled(epoch: number, confirm: () => Promise<void> = async () => {}) {
  const holder = "fixture-owner";
  return new ConfirmGate({ epoch, holder, onFenced: () => {}, link: {
    async command(command) {
      assert.deepEqual(command, { op: "confirm", holder, epoch });
      await confirm();
      return { result: "accepted", state: { kind: "active", epoch, holder, head: 0 } };
    },
    record: async () => assert.fail(), log: async () => assert.fail(), putBlob: async () => assert.fail(), getBlob: async () => assert.fail(),
  } });
}

test("a delayed steer reaches its original receiver once after an empty inspection by a new owner", async t => {
  const directory = await sandbox(t), node = peer();
  let rounds = 0;
  node.route.owner_epoch = 1;
  const old = await open(directory, node, { gate: enrolled(1, async () => { rounds++; }) });
  await old.start();
  for (let i = 0; i < 3; i++) await old.accept(i);
  const steer = await old.apply(3);
  assert.equal(rounds, 8);
  old.hosts.finish(1);
  await old.settled();
  assert.equal((await old.operations()).at(-1)?.ordinals[0]?.disposition, "unknown");
  await old.close();
  node.route.owner_epoch = 2;
  node.route.connection_id = randomUUID();
  const next = await open(directory, node, { mode: "reopen", gate: enrolled(2) });
  try {
    await next.start();
    const observed = await next.inspect(null);
    assert.deepEqual(observed, { ...steer.challenge.target, route: node.route });
    assert.equal((await next.operations()).at(-1)?.ordinals[0]?.disposition, "unknown");
  } finally { await next.close(); }
  const receipt = node.consume(steer.challenge);
  assert.equal(steer.reply({ type: "applied", receipt }), false);
  const inspecting = await open(directory, node, { mode: "inspect", gate: enrolled(2) });
  try {
    await inspecting.start();
    assert.equal((await inspecting.inspect(receipt)).key, steer.challenge.target.key);
    const dispatch = (await inspecting.operations()).at(-1)?.ordinals[0];
    assert.equal(dispatch?.disposition, "observed");
    assert.equal(dispatch.epoch, "1");
    assert.deepEqual(dispatch.effect?.proof, receipt.proof);
    assert.deepEqual(dispatch.effect?.target, receipt.target);
  } finally { await inspecting.close(); }
  const replay = await open(directory, node, { mode: "reopen", gate: enrolled(2) });
  try {
    await replay.start();
    await replay.settled();
    assert.deepEqual(replay.sent, []);
    assert.deepEqual(node.applied.map(item => item.target.action), ["place_link", "start_pi", "pi_prompt", "pi_steer"]);
  } finally { await replay.close(); }
});

test("draining after the claim but before the owner confirms prevents handoff and blocks every further grant", async t => {
  const directory = await sandbox(t), node = peer();
  node.route.owner_epoch = 1;
  let confirms = 0;
  let release: (() => void) | undefined;
  const gate = enrolled(1, async () => {
    if (++confirms === 2) await new Promise<void>(resolve => { release = resolve; });
  });
  const app = await open(directory, node, { gate });
  try {
    await app.start();
    assert.ok((await app.prepare(0)).respond());
    await pump(() => !!release);
    assert.equal((await app.operations())[0]?.ordinals[0]?.disposition, "attempting");
    await beginCodingDrain(app.tasks, app.authority, app.scopes);
    assert.ok(release);
    release();
    await app.settled();
    assert.deepEqual(app.sent, ["prepare"]);
    assert.equal((await app.operations())[0]?.ordinals[0]?.disposition, "unknown");
  } finally { await app.close(); }
  const reopened = await open(directory, node, { mode: "reopen", gate: enrolled(1) });
  try {
    await reopened.start();
    await reopened.inspect(null);
    assert.deepEqual(node.applied, []);
  } finally { await reopened.close(); }
});

test("recovery holds a broken start-to-input chain even when every original envelope remains valid", async t => {
  const directory = await sandbox(t), node = peer();
  const app = await open(directory, node);
  try {
    await app.start();
    for (let i = 0; i < 4; i++) await app.accept(i);
    await app.settled();
    const key = app.targets[1]?.key; assert.ok(key);
    await app.session.commit(async tx => {
      const operation = parseCoding("operation", await codingOperations.valueIn(tx, key));
      const proof = operation.ordinals[0]?.effect?.proof;
      assert.ok(proof?.type === "started");
      proof.session_id = randomUUID();
    }, context);
  } finally { await app.close(); }
  assert.ok((await report(directory)).includes("incomplete_history"));
  const held = await openCoding(directory);
  try { assert.equal(held.authority.held, true); } finally { await held.close(); }
});

test("a recovered prompt receipt is evidence, not permission for a correction", async t => {
  const directory = await sandbox(t), node = peer();
  const original = await open(directory, node);
  await original.start();
  await original.accept(0);
  await original.accept(1);
  const prompt = await original.apply(2);
  const receipt = node.consume(prompt.challenge);
  original.hosts.finish(1);
  await original.settled();
  await original.close();
  const inspecting = await open(directory, node, { mode: "reopen" });
  try {
    await inspecting.start();
    await inspecting.inspect(receipt);
    const operation = (await inspecting.operations()).at(-1);
    assert.equal(operation?.ordinals[0]?.disposition, "observed");
    assert.deepEqual(operation.ordinals[0].effect?.proof, receipt.proof);
  } finally { await inspecting.close(); }
  const replay = await open(directory, node, { mode: "reopen", action: "pi_steer" });
  try {
    await replay.start();
    await replay.settled();
    assert.deepEqual(replay.sent, []);
    assert.equal((await replay.operations()).length, 3);
  } finally { await replay.close(); }
});

for (const kill of ["prepare", "apply"] as const) {
  test(`SIGKILL at steer ${kill} cannot repeat a frame after restart on a new link`, { timeout: 30_000 }, async t => {
    const directory = await sandbox(t), node = peer();
    const script = fileURLToPath(new URL("./fixtures/writer-broker.js", import.meta.url));
    const placement = { version: 1, id: 1, command: { type: "set_connected_nodes", host_ids: [node.route.host_id],
      placement: { general_host_ids: [], coding: [node.route] } } };
    const { targets } = writerPlan(node.route, node.plan);
    const child = spawn(process.execPath, ["--no-warnings", script, JSON.stringify(placement), JSON.stringify(node.plan), directory, "fresh"], { signal: t.signal });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    const exited = new Promise<NodeJS.Signals | null>((resolve, reject) => {
      child.once("error", reject); child.once("close", (_code, signal) => resolve(signal));
    });
    const frames = protocolLines(child.stdout);
    async function call() {
      const line = await frames.next();
      assert.ok(!line.done, stderr);
      const frame: unknown = JSON.parse(line.value);
      assert.ok(validEvent(frame) && frame.event.type === "host_call");
      const { command, call_id } = frame.event;
      assert.ok(command.type === "on_node" && command.host_id === node.route.host_id);
      return { command: command.command, reply(result: HostResult) {
        const reply = { version: frame.version, id: frame.id, command: { type: "host_reply", call_id, result } };
        assert.ok(validRequest(reply));
        child.stdin.write(JSON.stringify(reply) + "\n");
      } };
    }
    let lost: EffectReceipt | undefined;
    for (const target of targets) {
      const prepare = await call();
      assert.deepEqual(prepare.command, { type: "prepare", target });
      if (target.action === "pi_steer" && kill === "prepare") break;
      const challenge = node.challenge(target);
      prepare.reply({ type: "prepared", challenge });
      const apply = await call();
      assert.deepEqual(apply.command, { type: "apply", challenge });
      const receipt = node.consume(challenge);
      if (target.action === "pi_steer") { lost = receipt; break; }
      apply.reply({ type: "applied", receipt });
    }
    child.kill("SIGKILL");
    assert.equal(await exited, "SIGKILL", stderr);
    const holds = await report(directory);
    assert.ok(holds.includes(kill === "prepare" ? "pending_operation" : "uncertain_operation"));
    assert.ok(!holds.includes("incomplete_history"));
    node.route.connection_id = randomUUID();
    const next = await open(directory, node, { mode: "reopen" });
    try {
      await next.start();
      if (lost) {
        assert.equal((await next.inspect(lost)).key, lost.target.key);
        const [dispatch] = (await next.operations()).at(-1)?.ordinals ?? [];
        assert.equal(dispatch?.disposition, "observed");
        assert.deepEqual(dispatch.effect?.proof, lost.proof);
      } else {
        await next.settled();
        assert.deepEqual(next.sent, []);
        assert.deepEqual((await next.operations()).at(-1)?.ordinals, []);
      }
      assert.equal(node.applied.length, kill === "prepare" ? 3 : 4);
    } finally { await next.close(); }
  });
}
