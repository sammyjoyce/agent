import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { admitChange, protectOutside } from "../src/coding/admission.js";
import type { AnswerAccess } from "../src/coding/answers.js";
import { offerCodingDecision, recordLegacyResolution, respondCodingDecision, withdrawCodingDecision } from "../src/coding/decisions.js";
import { recordCodingFact, signalCodingChangeIn } from "../src/coding/facts.js";
import { quotaKey } from "../src/coding/quota.js";
import { assignmentIn, codingClaims, codingDigest, CodingError, reservationIn } from "../src/coding/records.js";
import { inspectCoding } from "../src/coding/recovery.js";
import { beginCodingDrain, completeCodingDrain } from "../src/coding/scopes.js";
import { freezeWriter, transferWriter, type TransferAccess } from "../src/coding/transfer.js";
import { openConversationDatabase } from "../src/conversation-database.js";
import type { CodingTransferManifest } from "../src/generated/CodingTransferManifest.js";
import type { CodingTransferPlan } from "../src/generated/CodingTransferPlan.js";
import type { EffectProof } from "../src/generated/EffectProof.js";
import { FakeClock, pump } from "./fixtures/background-runtime.js";
import { fact, openCoding } from "./fixtures/coding-runtime.js";
import { openWriter, writerPlan } from "./fixtures/coding-writer.js";
import { counterRoute } from "./fixtures/counter-receiver.js";
import { latch } from "./fixtures/failover-fault-proxy.js";
import { quotaMeter } from "./fixtures/quota-meter.js";
import { writerPeer } from "./fixtures/writer-peer.js";

const manifest: CodingTransferManifest = {
  artifact: { type: "privateSnapshot", digest: codingDigest("snapshot"), dirtyDigest: codingDigest("dirty and untracked") },
  remainingChecks: [codingDigest("check")], knownFailures: [codingDigest("failure")], constraints: [codingDigest("constraint")],
};

async function report(directory: string) {
  const storage = await SqliteStorage.open(await openConversationDatabase(join(directory, "session.sqlite")));
  const result = await inspectCoding(storage).finally(() => storage.close(context));
  return result.holds.map(hold => hold.reason);
}

async function fixture(t: TestContext, delay?: "prepare" | "apply") {
  const directory = await mkdtemp(join(tmpdir(), "writer-transfer-"));
  const clock = new FakeClock(Date.now()), route = counterRoute(null);
  const source = { hostId: route.host_id, attemptId: randomUUID(), bindingDigest: codingDigest("source placement") };
  const successor = { hostId: "next-fixture", attemptId: randomUUID(), bindingDigest: codingDigest("new placement") };
  const receiver_boot = randomUUID(), boot_id = randomUUID(), incarnation = randomUUID(), session_id = randomUUID();
  const birth = (pid: number) => ({ pid, boot_id, start_ticks: 100 + pid });
  const launch = { launch_id: source.attemptId, session_id, expires_at_ms: clock.now() + 120_000,
    place_link: codingDigest("place"), start_pi: codingDigest("start"), pi_prompt: codingDigest("prompt"), pi_steer: codingDigest("correct") };
  const applied: string[] = [];
  let delayed: (() => boolean) | undefined;
  const app = await openWriter(directory, { route, plan: launch, mode: "fresh", requestId: 1, clock,
    emit(id, callId, envelope) {
      assert.ok(envelope.type === "on_node");
      const { command } = envelope;
      if (command.type === "inspect_effect") {
        app.hosts.reply(id, callId, { type: "inspected", target: command.target, receipt: null });
        return;
      }
      if (command.type === "prepare") {
        const challenge = { target: command.target, nonce: randomUUID(), receiver_boot, expires_at_ms: clock.now() + 10_000 };
        const reply = () => app.hosts.reply(id, callId, { type: "prepared", challenge });
        if (delay === "prepare" && command.target.action === "pi_steer") delayed = reply;
        else reply();
        return;
      }
      assert.equal(command.type, "apply");
      const { target, nonce } = command.challenge;
      applied.push(target.action);
      const proof: EffectProof = target.action === "place_link" ? { type: "placed", launch_id: source.attemptId, incarnation,
        host_id: route.host_id, instance_id: route.endpoint.instance_id, session_id: "session:" + randomUUID(), window_id: "window:" + randomUUID(),
        block_id: "block:" + randomUUID(), revision: 1, server: birth(1), link: birth(2), binding_digest: source.bindingDigest }
        : target.action === "start_pi" ? { type: "started", launch_id: source.attemptId, incarnation, session_id, child: birth(3),
          session_file_digest: codingDigest("file"), containment_digest: codingDigest("containment") }
        : { type: "input", incarnation, session_id, disposition: target.action === "pi_prompt" ? "started" : "queued" };
      const receipt = { target, receiver_boot, challenge_digest: createHash("sha256").update(nonce).digest("hex"), receipt_id: randomUUID(), proof };
      const reply = () => app.hosts.reply(id, callId, { type: "applied", receipt });
      if (delay === "apply" && target.action === "pi_steer") delayed = reply;
      else reply();
    },
  });
  let active = app;
  t.after(async () => {
    try { await active.close(); assert.deepEqual(active.reports, []); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  await app.start();
  if (delay) await pump(() => !!delayed);
  else await app.settled();
  const { assignmentId } = app;
  const plan: CodingTransferPlan = { assignmentId, revision: 1, activation: 1, writerGeneration: 1, source, successor };
  const access: TransferAccess = {
    timeoutMs: 1000, signal: new AbortController().signal,
    get authority() { return active.authority; },
    allows: candidate => codingDigest(candidate) === codingDigest(plan),
    async quiescence({ challenge, operationKeys }) {
      assert.deepEqual(operationKeys, app.targets.map(target => target.key));
      return { challenge, source, observedAt: clock.now(), expiresAt: clock.now() + 1000, evidenceDigest: codingDigest("fence"),
        commandsDrained: true, descendantsExited: true, inputsSettled: true, cannotResume: true, manifest };
    },
    async pickup({ challenge }, observed) {
      return { challenge, successor, observedAt: clock.now(), expiresAt: clock.now() + 1000, evidenceDigest: codingDigest("pickup"),
        readOnly: true, manifestDigest: codingDigest(observed) };
    },
  };
  async function reopen(meter?: Parameters<typeof openWriter>[1]["meter"]) {
    await active.close();
    assert.deepEqual(active.reports, []);
    const holds = await report(directory);
    assert.ok(!holds.includes("missing_link") && !holds.includes("incomplete_history"), holds.join(", "));
    active = await openWriter(directory, { route, plan: launch, mode: "reopen", requestId: 2, clock, meter, emit: () => assert.fail("replayed old grant") });
    await active.start();
    await active.settled();
    return holds;
  }
  async function resumePickup(change: Partial<typeof successor> = {}, prompt = codingDigest("continue from the verified snapshot"),
    meter?: Parameters<typeof openWriter>[1]["meter"]) {
    await active.close();
    const peer = writerPeer();
    const next = { ...successor, ...change };
    assert.ok(peer.plan.session_id);
    const plan = { launch_id: next.attemptId, session_id: peer.plan.session_id, expires_at_ms: launch.expires_at_ms,
      place_link: codingDigest("place successor"), start_pi: codingDigest("start successor"), pi_prompt: prompt };
    const route = { ...peer.route, host_id: next.hostId };
    const events: string[] = [];
    active = await openWriter(directory, { route, plan, mode: "reopen", requestId: 3, clock, meter,
      successor: { writerGeneration: 2, factRev: 3, pickup: { manifestDigest: codingDigest(manifest), bindingDigest: next.bindingDigest } },
      emit(id, call, frame) {
        assert.ok(frame.type === "on_node");
        const { command } = frame;
        events.push(command.type);
        if (command.type === "prepare") {
          active.hosts.reply(id, call, { type: "prepared", challenge: peer.challenge(command.target) });
          return;
        }
        assert.equal(command.type, "apply");
        const receipt = peer.consume(command.challenge);
        if (receipt.proof?.type === "placed") receipt.proof.binding_digest = next.bindingDigest;
        active.hosts.reply(id, call, { type: "applied", receipt });
      } });
    await active.start();
    await active.settled();
    return events;
  }
  return { get app() { return active; }, directory, plan, access, applied, reopen, delayed, resumePickup,
    saved: () => active.assignment(assignmentId), freeze: () => freezeWriter(active.tasks, access, plan),
    transfer: () => transferWriter(active.tasks, access, plan) };
}

for (const stage of ["quiescence", "pickup"] as const) {
  for (const reason of ["Timeout", "Cancelled"] as const) {
    test(`${stage} ${reason === "Timeout" ? "timeout" : "cancellation"} leaves no writer and ignores late proof after reopen`, { timeout: 5000 }, async t => {
      const f = await fixture(t);
      await f.freeze();
      const { app, access, plan } = f, clock = app.clock.now();
      const controller = new AbortController(), late = latch();
      const calls: string[] = [];
      let stopped: AbortSignal | undefined;
      async function stall(signal: AbortSignal) {
        stopped = signal;
        if (reason === "Cancelled") controller.abort();
        await late.released;
      }
      const policy: TransferAccess = { ...access, signal: controller.signal, timeoutMs: reason === "Timeout" ? 30 : 30_000,
        async quiescence(probe, signal) {
          calls.push("quiescence");
          if (stage === "quiescence") await stall(signal);
          return access.quiescence(probe, signal);
        },
        async pickup(probe, observed, signal) {
          calls.push("pickup");
          if (stage === "pickup") await stall(signal);
          return access.pickup(probe, observed, signal);
        } };
      const watchdog = setTimeout(() => late.release(), 1000);
      try {
        await assert.rejects(transferWriter(app.tasks, policy, plan), CodingError);
        assert.ok(stopped?.aborted);
      } finally {
        clearTimeout(watchdog);
        late.release();
      }
      assert.equal(app.clock.now(), clock);
      assert.ok((await f.reopen()).includes("stop_debt"));
      const saved = await f.saved();
      assert.deepEqual(calls, stage === "quiescence" ? ["quiescence"] : ["quiescence", "pickup"]);
      assert.deepEqual(saved.activeAttemptRefs, []);
      assert.deepEqual(saved.drainingAttemptRefs, [plan.source.attemptId]);
      assert.equal(saved.writerGeneration, 1);
      assert.ok(saved.transfer && saved.transfer.type !== "transferred");
      assert.equal(saved.transfer.type, stage === "quiescence" ? "frozen" : "sealed");
      assert.equal(saved.transfer.interruption, stage + reason);
      assert.equal(f.applied.length, 4);
      await f.transfer();
      assert.equal((await f.saved()).writerGeneration, 2);
    });
  }
}

test("pre-cancelled and unbounded transfers never reach a callback", async t => {
  const f = await fixture(t);
  await f.freeze();
  let calls = 0;
  for (const override of [{ signal: AbortSignal.abort() }, { timeoutMs: 0 }, { timeoutMs: 1.5 }, { timeoutMs: 60_001 }]) {
    const policy = { ...f.access, ...override, async quiescence() { calls++; return undefined; } };
    await assert.rejects(transferWriter(f.app.tasks, policy, f.plan), CodingError);
  }
  assert.equal(calls, 0);
  assert.equal((await f.saved()).transfer?.type, "frozen");
});

test("freeze and pickup survive reopen; only one commit advances every writer claim and no grant is inherited", async t => {
  const f = await fixture(t);
  const { plan, access } = f;
  const before = await f.saved(), history = await f.app.operations();
  assert.deepEqual(f.applied, ["place_link", "start_pi", "pi_prompt", "pi_steer"]);
  assert.ok(history.every(item => item.ordinals[0]?.disposition === "accepted"));
  const claims = await Promise.all(before.claimKeys.map(key => codingClaims.get(f.app.session, key)));
  await assert.rejects(f.transfer(), CodingError);
  await Promise.all([f.freeze(), f.freeze()]);
  const frozen = await f.saved();
  assert.equal(frozen.transfer?.type, "frozen");
  assert.deepEqual(frozen.activeAttemptRefs, []);
  assert.deepEqual(frozen.drainingAttemptRefs, [plan.source.attemptId]);
  assert.equal(frozen.writerGeneration, 1);
  assert.ok((await f.reopen()).includes("stop_debt"));
  await assert.rejects(transferWriter(f.app.tasks, { ...access, pickup: async () => undefined }, plan), CodingError);
  assert.equal((await f.saved()).transfer?.type, "sealed");
  await f.reopen();
  f.app.clock.advance(1001);
  await assert.rejects(transferWriter(f.app.tasks, { ...access, async quiescence(probe, signal) {
    const proof = await access.quiescence(probe, signal); assert.ok(proof);
    return { ...proof, manifest: { ...manifest, knownFailures: [] } };
  } }, plan), CodingError);
  const advancement: string[][] = [];
  const observer = f.app.session.observeCommits({ advance({ changes }) {
    const keys = changes.flatMap(change => change.type === "document" && change.record.key ? [change.record.key] : []);
    if (keys.some(key => before.claimKeys.includes(key))) advancement.push(keys);
  }, end() {} });
  const results = await Promise.allSettled([f.transfer(), f.transfer()]);
  assert.ok(results.some(result => result.status === "fulfilled"));
  await f.transfer();
  observer.detach();
  assert.equal(advancement.length, 1);
  for (const key of [plan.assignmentId, ...before.claimKeys]) assert.ok(advancement[0]?.includes(key));
  const holds = await f.reopen();
  assert.equal(holds.filter(reason => reason === "unverified_outcome").length, 4);
  const after = await f.saved();
  assert.equal(after.writerGeneration, 2);
  assert.deepEqual(after.priorAttemptRefs, [plan.source.attemptId]);
  assert.deepEqual(after.drainingAttemptRefs, []);
  assert.deepEqual(after.activeAttemptRefs, []);
  assert.ok(after.transfer?.type === "transferred");
  assert.deepEqual(after.transfer.plan, plan);
  assert.deepEqual(after.transfer.seal.quiescence.manifest, manifest);
  assert.deepEqual(after.facts, before.facts);
  assert.deepEqual(await f.app.operations(), history);
  for (const [index, key] of before.claimKeys.entries()) {
    const claim = claims[index], holder = claim?.reservations[0]?.holder;
    assert.ok(claim && holder?.type === "assignment");
    claim.revision++;
    holder.writerGeneration++;
    assert.deepEqual(await codingClaims.get(f.app.session, key), claim);
  }
  const { tasks, authority, admission, change } = f.app;
  assert.equal((await admitChange(tasks, authority, admission, change)).type, "replayed");
  await assert.rejects(recordCodingFact(f.app.session, fact(plan.assignmentId, 1)), CodingError);
  await assert.rejects(protectOutside(f.app.session, { principal: "outsider", provenance: "fixture", scopes: f.app.scopes }), CodingError);
  assert.deepEqual((await f.app.parent(f.app.parentId)).acceptedEvidence, []);
  assert.equal(f.app.faux.state.callCount, 0);
});

test("a separately granted pickup starts once without reusing source keys, input or budget", async t => {
  const f = await fixture(t);
  const old = await f.app.operations();
  await f.freeze();
  await f.transfer();
  assert.deepEqual(await f.resumePickup(), [], "the old reservation still consumes the shared pool");
  const pool = f.app.offer.quota.pool;
  const { meter, report } = quotaMeter(f.app.clock.now);
  meter.observe = async read => report(read, { type: "final", through: 1, total: 17 }, [{ cursor: 1, delta: 17 }]);
  await f.reopen(meter);
  const source = (await codingClaims.get(f.app.session, quotaKey(pool)))?.quota?.charges[0];
  assert.ok(source?.state.type === "settled" && source.grant.attempt === f.plan.source.attemptId);
  for (const change of [{ hostId: "wrong" }, { attemptId: randomUUID() }, { bindingDigest: codingDigest("other") }]) {
    assert.deepEqual(await f.resumePickup(change), []);
  }
  assert.deepEqual(await f.resumePickup({}, codingDigest("prompt")), []);
  meter.observe = async read => report(read, { type: "active" }, read.dispatchId ? [{ cursor: 1, delta: 8 }] : []);
  assert.deepEqual(await f.resumePickup({}, undefined, meter), ["prepare", "apply", "prepare", "apply", "prepare", "apply"]);
  const all = await f.app.operations();
  assert.deepEqual(all.slice(0, old.length), old);
  assert.equal(new Set(all.map(record => record.key)).size, old.length + 3);
  assert.deepEqual((await f.saved()).activeAttemptRefs, [f.plan.successor.attemptId]);
  await f.reopen();
  assert.deepEqual(await f.resumePickup(), []);
  assert.deepEqual(await f.app.operations(), all);
  const charges = (await codingClaims.get(f.app.session, quotaKey(pool)))?.quota?.charges;
  assert.deepEqual(charges?.[0], source);
  assert.equal(charges?.[1]?.grant.attempt, f.plan.successor.attemptId);
  assert.equal(charges?.[1]?.state.type, "reserved");
  assert.deepEqual(charges?.[1]?.deltas, [8]);
});

test("offline, stale, incomplete and mismatched reads are not transfer authority", async t => {
  const f = await fixture(t);
  const { app, plan, access } = f;
  const unrestricted = { ...access, allows: () => true };
  for (const patch of [{ writerGeneration: 2 }, { revision: 2 }, { activation: 2 }, { source: plan.successor },
    { source: { ...plan.source, bindingDigest: codingDigest("wrong") } }, { successor: plan.source }]) {
    await assert.rejects(freezeWriter(app.tasks, unrestricted, { ...plan, ...patch }), CodingError);
  }
  await assert.rejects(freezeWriter(app.tasks, { ...access, allows: () => false }, plan), CodingError);
  await f.freeze();
  await assert.rejects(freezeWriter(app.tasks, unrestricted, { ...plan, successor: { ...plan.successor, attemptId: randomUUID() } }), CodingError);
  await assert.rejects(transferWriter(app.tasks, { ...access, quiescence: async () => undefined }, plan), CodingError);
  const now = app.clock.now();
  for (const patch of [{ expiresAt: now }, { observedAt: now - 1 }, { observedAt: now + 1 }, { commandsDrained: false },
    { descendantsExited: false }, { inputsSettled: false }, { cannotResume: false }, { source: plan.successor },
    { challenge: codingDigest("another probe") }, { manifest: { ...manifest, artifact: { type: "commit" as const, commit: "main", digest: codingDigest("ref") } } },
    { manifest: { ...manifest, artifact: { type: "privateSnapshot" as const, dirtyDigest: "", digest: codingDigest("empty") } } }]) {
    await assert.rejects(transferWriter(app.tasks, { ...access, async quiescence(probe, signal) {
      const proof = await access.quiescence(probe, signal); assert.ok(proof);
      return { ...proof, ...patch };
    }, pickup: async () => assert.fail("unsafe pickup") }, plan), CodingError);
  }
  assert.equal((await f.saved()).transfer?.type, "frozen");
  for (const patch of [{ readOnly: false }, { successor: plan.source }, { expiresAt: now }, { observedAt: now - 1 },
    { evidenceDigest: codingDigest("fence") }, { manifestDigest: codingDigest(manifest.artifact) }, { challenge: codingDigest("old pickup") }]) {
    await assert.rejects(transferWriter(app.tasks, { ...access, async pickup(probe, observed, signal) {
      const proof = await access.pickup(probe, observed, signal); assert.ok(proof);
      return { ...proof, ...patch };
    } }, plan), CodingError);
  }
  assert.equal((await f.saved()).writerGeneration, 1);
  assert.equal((await f.saved()).transfer?.type, "sealed");
});

for (const delay of ["prepare", "apply"] as const) {
  test("freeze with a delayed " + delay + " preserves uncertainty and blocks transfer and late input", async t => {
    const f = await fixture(t, delay);
    await f.freeze();
    await assert.rejects(f.transfer(), CodingError);
    if (delay === "apply") f.app.hosts.finish(1);
    assert.equal(f.delayed?.(), delay === "prepare");
    await f.app.settled();
    const last = (await f.app.operations()).at(-1);
    assert.equal(last?.ordinals[0]?.disposition, delay === "prepare" ? undefined : "unknown");
    assert.equal(f.applied.length, delay === "prepare" ? 3 : 4);
    await assert.rejects(f.transfer(), CodingError);
    assert.equal((await f.saved()).writerGeneration, 1);
  });
}

test("a changed reservation, fresh fact, revoked policy or expired source racing pickup cannot slip past the fence", async t => {
  const f = await fixture(t);
  const { app, plan, access } = f;
  await f.freeze();
  for (const change of ["claim", "fact", "revoke", "expiry"] as const) {
    let permitted = true;
    await assert.rejects(transferWriter(app.tasks, { ...access, allows: () => permitted, async pickup(probe, observed, signal) {
      if (change === "claim") await app.session.commit(async tx => {
        const saved = await assignmentIn(tx, plan.assignmentId), key = saved.claimKeys.at(-1); assert.ok(key);
        const { claim } = await reservationIn(tx, saved, key);
        claim.revision++;
      }, context);
      if (change === "fact") await recordCodingFact(app.session, fact(plan.assignmentId, 1));
      if (change === "revoke") permitted = false;
      if (change === "expiry") app.clock.advance(1000);
      return access.pickup(probe, observed, signal);
    } }, plan), CodingError);
    assert.equal((await f.saved()).writerGeneration, 1);
  }
  await f.transfer();
  assert.equal((await f.saved()).writerGeneration, 2);
});

test("a withdrawn native question still holds until its reserved answer is independently resolved", async t => {
  const directory = await mkdtemp(join(tmpdir(), "transfer-decision-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const app = await openCoding(directory), { tasks, authority, session, clock } = app;
  try {
    const route = counterRoute(null);
    const source = { hostId: route.host_id, attemptId: randomUUID(), bindingDigest: codingDigest("source") };
    const successor = { hostId: "next-fixture", attemptId: randomUUID(), bindingDigest: codingDigest("successor") };
    const { assignmentId, parentId, change, admission, scopes } = writerPlan(route, { launch_id: source.attemptId,
      expires_at_ms: clock.now() + 60_000, place_link: codingDigest("place"), start_pi: codingDigest("start"), pi_prompt: codingDigest("prompt") });
    const member = admission.assignments[0]; assert.ok(member);
    const producer = { id: "fixture", attempt: source.attemptId, incarnation: randomUUID() };
    member.producers = [producer];
    const drain = await beginCodingDrain(tasks, authority, scopes);
    await completeCodingDrain(tasks, authority, drain, { token: drain.token, inventoryRef: "verified", observedAt: Date.now(), quiescent: true });
    assert.equal((await admitChange(tasks, authority, admission, change)).type, "created");
    await app.parked(assignmentId);
    await session.commit(async tx => { (await assignmentIn(tx, assignmentId)).activeAttemptRefs.push(source.attemptId); }, context);
    const lane = { coordinator: route.coordinator_id, lane: "owner", epoch: "1" };
    const access = { authority, current: () => ({ ...lane, destination: admission.destination, isolation: admission.isolation, principal: admission.cause.principal }) };
    const digest = codingDigest("check");
    const decisionId = await offerCodingDecision(tasks, access, { parentId, assignmentId, writerGeneration: 1, activation: 1, revision: 1, producer,
      head: change.head, action: "runChecks", choices: ["approveOnce", "decline"], digest, nativeRequestId: "question", turnId: "turn", version: 1,
      expiresAt: clock.now() + 10_000 });
    const { receiptId } = await respondCodingDecision(tasks, access, { ...lane, parentId, assignmentId, decisionId, requestId: "answer",
      expectedRevision: 1, expectedVersion: 1, digest, choice: "decline" });
    const offer = (await app.assignment(assignmentId)).decisions?.[0]?.offer;
    assert.ok(offer);
    const receiverBoot = randomUUID(), channelId = randomUUID();
    const target = { receiverBoot, channelId, grantRef: admission.grantRef, budgetRef: admission.budgetRef, head: change.head,
      target: codingDigest([producer.attempt, producer.incarnation, offer.turnId, offer.nativeRequestId]), scopeDigest: codingDigest(scopes),
      choice: "decline" as const, receiptId, expiresAt: offer.expiresAt };
    let consumed: Awaited<ReturnType<AnswerAccess["prepare"]>>;
    let resolved = false;
    authority.connectAnswers({ ...access, tasks, closed: new AbortController().signal, timeoutMs: 5000,
      currentOffer: () => offer, currentTarget: () => target, answerGrant: () => admission.grantRef,
      async prepare(subject) { return { subject, receiverBoot, channelId, grantDigest: codingDigest(target), nonce: randomUUID(), expiresAt: clock.now() + 1000 }; },
      async apply(take) { assert.equal(consumed, undefined); consumed = take(); },
      async inspect() {
        if (resolved && consumed) return { subject: consumed.subject, challengeDigest: codingDigest(consumed), resolutionRef: codingDigest("resolved") };
      } });
    async function wake() {
      await session.commit(async tx => signalCodingChangeIn(tx, await assignmentIn(tx, assignmentId)), context);
      session.resume();
    }
    await wake();
    await pump(() => !!consumed);
    const plan = { assignmentId, writerGeneration: 1, activation: 1, revision: 1, source, successor };
    const policy: TransferAccess = { authority, timeoutMs: 1000, signal: new AbortController().signal, allows: candidate => codingDigest(candidate) === codingDigest(plan),
      async quiescence({ challenge }) {
        return { challenge, source, observedAt: clock.now(), expiresAt: clock.now() + 1000, evidenceDigest: codingDigest("old"),
          commandsDrained: true, descendantsExited: true, inputsSettled: true, cannotResume: true, manifest };
      },
      async pickup({ challenge }) {
        return { challenge, successor, observedAt: clock.now(), expiresAt: clock.now() + 1000, evidenceDigest: codingDigest("new"),
          readOnly: true, manifestDigest: codingDigest(manifest) };
      } };
    await freezeWriter(tasks, policy, plan);
    await withdrawCodingDecision(tasks, authority, assignmentId, decisionId);
    await assert.rejects(transferWriter(tasks, policy, plan), CodingError);
    const address = { parentId, assignmentId, decisionId, receiptId };
    await assert.rejects(recordLegacyResolution(tasks, authority, address, { type: "resolved", resolutionRef: "correlated" }), CodingError);
    await assert.rejects(transferWriter(tasks, policy, plan), CodingError);
    await pump(async () => {
      const saved = await app.assignment(assignmentId);
      return saved.route.type === "current" && !!saved.route.arm && saved.processedRev === saved.factRev;
    });
    resolved = true;
    await wake();
    await pump(async () => (await app.assignment(assignmentId)).decisions?.[0]?.answer?.delivery.type === "resolved");
    await transferWriter(tasks, policy, plan);
    const saved = await app.assignment(assignmentId);
    assert.equal(saved.writerGeneration, 2);
    assert.equal(saved.operationKeys.length, 1);
  } finally { await app.close(); }
  assert.ok(!(await report(directory)).includes("incomplete_history"));
});

test("disable allows freezing the old writer but not granting its successor", async t => {
  const f = await fixture(t);
  await f.app.authority.setAdmissions(false);
  await f.freeze();
  await assert.rejects(f.transfer(), /disabled/);
  assert.equal((await f.saved()).writerGeneration, 1);
  await f.app.authority.setAdmissions(true);
  await f.transfer();
  assert.equal((await f.saved()).writerGeneration, 2);
});

test("an aborted Pi task is not evidence of a stopped writer", async t => {
  const f = await fixture(t);
  await f.freeze();
  const supervisor = await f.app.parked(f.plan.assignmentId, 1, 2);
  await f.app.session.abortTask(supervisor.id, context);
  assert.equal((await f.app.session.waitForTask(supervisor.id, context)).state.outcome.status, "aborted");
  await assert.rejects(f.transfer(), CodingError);
  assert.deepEqual((await f.saved()).drainingAttemptRefs, [f.plan.source.attemptId]);
});

test("a clean commit transfers but a subsequently corrupted pickup holds offline recovery", async t => {
  const f = await fixture(t);
  const { app, plan, access } = f;
  await f.freeze();
  await transferWriter(app.tasks, { ...access, async quiescence(probe, signal) {
    const proof = await access.quiescence(probe, signal); assert.ok(proof);
    return { ...proof, manifest: { ...manifest, artifact: { type: "commit", commit: "b".repeat(40), digest: codingDigest("tree") } } };
  } }, plan);
  await app.session.commit(async tx => {
    const { transfer } = await assignmentIn(tx, plan.assignmentId);
    assert.ok(transfer?.type === "transferred");
    transfer.pickup.manifestDigest = codingDigest("different manifest");
  }, context);
  await app.close();
  assert.ok((await report(f.directory)).includes("incomplete_history"));
  const reopened = await openCoding(f.directory);
  try { assert.ok(reopened.authority.held); } finally { await reopened.close(); }
});
