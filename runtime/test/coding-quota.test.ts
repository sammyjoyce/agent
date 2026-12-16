import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { admitChange, changeScopes } from "../src/coding/admission.js";
import { checkQuotaIn, claimQuotaProbeIn, coolQuotaIn, quotaKey, recordQuotaUsageIn, reserveQuotaIn, resetQuotaIn, settleQuotaIn,
  type QuotaRequest } from "../src/coding/quota.js";
import type { CodingQuotaPool } from "../src/generated/CodingQuotaPool.js";
import { codingClaims, codingDigest, CodingError, codingOperations, operationKey, retainOperationIn } from "../src/coding/records.js";
import { inspectCoding } from "../src/coding/recovery.js";
import { beginCodingDrain, claimKey, completeCodingDrain } from "../src/coding/scopes.js";
import { openConversationDatabase } from "../src/conversation-database.js";
import type { CodingDispatch } from "../src/generated/CodingDispatch.js";
import type { CodingOperation } from "../src/generated/CodingOperation.js";
import { START } from "./fixtures/background-runtime.js";
import { openCoding, request } from "./fixtures/coding-runtime.js";
import { counterRoute } from "./fixtures/counter-receiver.js";
import { openWriter } from "./fixtures/coding-writer.js";
import { writerPeer } from "./fixtures/writer-peer.js";
import { quotaMeter } from "./fixtures/quota-meter.js";

type App = Awaited<ReturnType<typeof openCoding>>;
const pool: CodingQuotaPool = { pool: "team", route: "primary", hard: true, limit: 100, agingMs: 1000 };
const key = quotaKey(pool);

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "coding-quota-"));
  let app = await openCoding(directory);
  t.after(async () => {
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  return {
    get app() { return app; },
    async reopen() {
      await app.close();
      app = await openCoding(directory);
      return app;
    },
    async recover() {
      const storage = await SqliteStorage.open(await openConversationDatabase(join(directory, "session.sqlite")));
      try { return await inspectCoding(storage); } finally { await storage.close(context); }
    },
  };
}

function candidate(id: string, now = START, config = pool): QuotaRequest {
  const assignmentId = codingDigest(id), attempt = randomUUID(), budgetRef = "budget-" + id;
  return { pool: config, grant: { assignmentId, attempt, budgetRef, grantRef: "grant-" + id, requestedModel: "fixture-model",
    effort: "medium", reviewer: "independent", reserve: 60, expiresAt: now + 60_000 },
    observation: { pool: config.pool, route: config.route, attempt, budgetRef, effectiveModel: "fixture-model", available: 60,
      enforced: true, observedAt: now, expiresAt: now + 10_000 },
    contenders: [{ assignmentId, eligible: true, blocker: false, waitingSince: now }] };
}

async function planned(app: App, id: string, config = pool, reserve = 60) {
  const quota = candidate(id, START, config), route = counterRoute(null);
  quota.grant.reserve = reserve;
  const input = request(id, id), [member] = input.assignments;
  assert.ok(member);
  input.cause.coordinator = route.coordinator_id;
  input.budgetRef = quota.grant.budgetRef;
  input.grantRef = quota.grant.grantRef;
  member.scopes.push({ type: "pool", key: input.budgetRef });
  const change = { forge: "example.invalid", baseRepositoryId: id, headRepositoryId: id, baseRef: "main", branch: "feature",
    checkout: "checkout-" + id, pullNumber: 12, head: "a".repeat(40), partition: "private", intent: "repair", evidenceId: id,
    evidenceVersion: "1", state: "open" } as const;
  const drain = await beginCodingDrain(app.tasks, app.authority, changeScopes(input, change));
  await completeCodingDrain(app.tasks, app.authority, drain, { token: drain.token, inventoryRef: id, observedAt: Date.now(), quiescent: true });
  const result = await admitChange(app.tasks, app.authority, input, change);
  assert.ok(result.type === "created");
  const { assignmentId } = result;
  await app.parked(assignmentId);
  const offer = { ...quota, grant: { ...quota.grant, assignmentId }, contenders: [{ assignmentId, waitingSince: START, blocker: false, eligible: true }] };
  const identity = { assignmentId, coordinator: route.coordinator_id, cause: codingDigest(input.cause), slot: "place_link",
    target: codingDigest({ type: "checkout", key: change.checkout }) };
  const operation: CodingOperation = { ...identity, version: 1, key: operationKey(identity), ordinals: [], payloadDigest: codingDigest(id),
    preconditionsDigest: codingDigest(offer.grant) };
  await app.session.commit(tx => retainOperationIn(tx, app.tasks, operation), context);
  const target = { route, action: "place_link", assignment_id: assignmentId, writer_generation: 1, attempt_id: offer.grant.attempt,
    key: operation.key, ordinal: 1, grant_digest: codingDigest([config, offer.grant]), payload_digest: operation.payloadDigest,
    target_digest: operation.target, preconditions_digest: operation.preconditionsDigest, expected_revision: 1 } as const;
  const effect = { target, activation: 1, receiverBoot: randomUUID(), expiresAt: START + 1000 }, challengeDigest = codingDigest(randomUUID());
  async function claim(tx: Tx) {
    const saved = await codingOperations.valueIn(tx, operation.key);
    assert.ok(saved);
    const dispatch: CodingDispatch = { effect, ordinal: 1, dispatchId: codingDigest([effect, challengeDigest]), epoch: "local", writerGeneration: 1,
      challengeDigest, attempt: target.attempt_id, disposition: "attempting", createdAt: START, updatedAt: START, receiptRefs: [], verificationRefs: [] };
    if (!await reserveQuotaIn(tx, offer, dispatch, START)) return false;
    saved.ordinals.push(dispatch);
    return true;
  }
  return { offer, claim, operation };
}

test("a settled source at the 64-assignment limit leaves quota space for its successor, not extra spend", async t => {
  const directory = await mkdtemp(join(tmpdir(), "coding-quota-full-"));
  const peer = writerPeer(), { route, plan, clock } = peer;
  clock.value = START;
  plan.expires_at_ms = START + 60_000;
  const { meter, report } = quotaMeter(clock.now);
  meter.observe = async read => report(read, read.dispatchId ? { type: "final", through: 0, total: 0 } : { type: "active" });
  const app = await openWriter(directory, { route, plan, clock, meter, requestId: 1, mode: "fresh", action: "place_link",
    emit(id, call, frame) {
      assert.equal(frame.type, "on_node");
      const { command } = frame;
      if (command.type === "prepare") app.hosts.reply(id, call, { type: "prepared", challenge: peer.challenge(command.target) });
      else {
        assert.equal(command.type, "apply");
        app.hosts.reply(id, call, { type: "applied", receipt: peer.consume(command.challenge) });
      }
    } });
  t.after(async () => { try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); } });
  await app.start();
  await app.settled();
  const config = app.offer.quota.pool;
  for (let i = 1; i < 64; i++) {
    const other = await planned(app, "occupied-" + i, config, 1);
    assert.ok(await app.session.commit(other.claim, context));
  }
  const charges = (await codingClaims.get(app.session, quotaKey(config)))?.quota?.charges;
  assert.equal(charges?.length, 64);
  assert.equal(charges[0]?.state.type, "settled");
  const next = candidate("successor", START, config);
  next.grant.assignmentId = app.assignmentId;
  next.contenders = [{ assignmentId: app.assignmentId, waitingSince: START, blocker: false, eligible: true }];
  next.grant.reserve = 37;
  assert.ok(await app.session.commit(tx => checkQuotaIn(tx, next, START, "admit"), context));
  next.grant.reserve++;
  assert.equal(await app.session.commit(tx => checkQuotaIn(tx, next, START, "admit"), context), false);
});

test("a shared pool competes atomically with attempting without changing exclusive budget or operation keys", async t => {
  const f = await fixture(t), { app } = f;
  const first = await planned(app, "one"), second = await planned(app, "two");
  const before = await app.assignment(first.offer.grant.assignmentId);
  assert.ok(before.claimKeys.includes(claimKey({ type: "pool", key: first.offer.grant.budgetRef })) && !before.claimKeys.includes(key));
  await assert.rejects(app.session.commit(async tx => {
    assert.ok(await first.claim(tx));
    throw new CodingError("interrupted before commit");
  }, context), /interrupted/u);
  assert.equal(await codingClaims.get(app.session, key), undefined);
  assert.deepEqual((await codingOperations.get(app.session, first.operation.key))?.ordinals, []);
  const wins = await Promise.all([first, second].map(item => app.session.commit(item.claim, context)));
  assert.equal(wins.filter(Boolean).length, 1);
  const [winner, waiting] = wins[0] ? [first, second] : [second, first];
  const reopened = await f.reopen();
  assert.equal(reopened.authority.held, false);
  assert.deepEqual((await reopened.assignment(first.offer.grant.assignmentId)).claimKeys, before.claimKeys);
  const saved = await codingClaims.get(reopened.session, key), charge = saved?.quota?.charges[0];
  assert.equal(saved?.quota?.charges.length, 1);
  assert.deepEqual(charge?.grant, winner.offer.grant);
  assert.deepEqual(charge?.observation, winner.offer.observation);
  assert.equal((await codingOperations.get(reopened.session, winner.operation.key))?.ordinals[0]?.quotaKey, key);
  assert.deepEqual((await codingOperations.get(reopened.session, waiting.operation.key))?.ordinals, []);
  assert.equal(await reopened.session.commit(winner.claim, context), false);
  assert.equal(await reopened.session.commit(tx => checkQuotaIn(tx, winner.offer, START, "held"), context), true);
  for (const drift of [{ grant: { ...winner.offer.grant, reserve: 59 } }, { pool: { ...pool, limit: 200 } },
    { observation: { ...winner.offer.observation, effectiveModel: "substitute" } }]) {
    assert.equal(await reopened.session.commit(tx => checkQuotaIn(tx, { ...winner.offer, ...drift }, START, "held"), context), false);
  }
  const report = await f.recover();
  assert.equal(report.operations, 2);
  assert.ok(report.holds.some(hold => hold.reason === "uncertain_operation"));
  assert.doesNotMatch(JSON.stringify(report), /primary|budget-|fixture-model/u);
});

test("delta cursor replay and unknown outcome survive reopen without a confirmed placement", async t => {
  const f = await fixture(t), { app } = f;
  const first = await planned(app, "one"), next = await planned(app, "two"), { attempt } = first.offer.grant;
  assert.ok(await app.session.commit(first.claim, context));
  assert.equal(await app.session.commit(tx => recordQuotaUsageIn(tx, pool, attempt, 1, 12), context), "recorded");
  assert.equal(await app.session.commit(next.claim, context), false);
  const dispatch = (await codingOperations.get(app.session, first.operation.key))?.ordinals[0];
  assert.ok(dispatch);
  const { report } = quotaMeter(() => START);
  const read = { challenge: randomUUID(), pool: pool.pool, route: pool.route, attempt, budgetRef: first.offer.grant.budgetRef,
    assignmentId: first.offer.grant.assignmentId, writerGeneration: 1, dispatchId: dispatch.dispatchId, through: 1 };
  await app.session.commit(tx => settleQuotaIn(tx, pool, report(read, { type: "unknown" }), undefined, START), context);
  const { session } = await f.reopen();
  assert.equal(await session.commit(tx => checkQuotaIn(tx, first.offer, START, "held"), context), false);
  assert.equal(await session.commit(next.claim, context), false);
  assert.equal(await session.commit(tx => recordQuotaUsageIn(tx, pool, attempt, 1, 12), context), "duplicate");
  assert.equal(await session.commit(tx => recordQuotaUsageIn(tx, pool, attempt, 2, 25), context), "recorded");
  const remainder = candidate("small"); remainder.grant.reserve = 40;
  assert.ok(await session.commit(tx => checkQuotaIn(tx, remainder, START, "admit"), context));
  remainder.grant.reserve++;
  assert.equal(await session.commit(tx => checkQuotaIn(tx, remainder, START, "admit"), context), false);
  const final = report({ ...read, through: 2 }, { type: "final", through: 2, total: 37 });
  await session.commit(tx => settleQuotaIn(tx, pool, final, undefined, START), context);
  assert.equal(await session.commit(next.claim, context), false);
  const charge = (await codingClaims.get(session, key))?.quota?.charges[0];
  assert.equal(charge?.state.type, "unknown");
  assert.deepEqual(charge?.deltas, [12, 25]);
});

for (const fault of ["gap", "equivocation", "overflow"] as const) {
  test(`a usage ${fault} retains the claim and stops the affected route`, async t => {
    const { app } = await fixture(t), first = await planned(app, "first"), { attempt } = first.offer.grant;
    assert.ok(await app.session.commit(first.claim, context));
    await app.session.commit(async tx => {
      assert.equal(await recordQuotaUsageIn(tx, pool, attempt, 1, 4), "recorded");
      if (fault === "overflow") {
        for (let i = 2; i <= 128; i++) assert.equal(await recordQuotaUsageIn(tx, pool, attempt, i, 0), "recorded");
      }
      const cursor = fault === "gap" ? 3 : fault === "overflow" ? 129 : 1;
      assert.equal(await recordQuotaUsageIn(tx, pool, attempt, cursor, 5), "disputed");
    }, context);
    const saved = await codingClaims.get(app.session, key);
    assert.equal(saved?.quota?.charges[0]?.state.type, "disputed");
    assert.equal(saved?.quota?.charges[0]?.deltas[0], 4);
    const small = candidate("small"); small.grant.reserve = 10;
    assert.equal(await app.session.commit(tx => checkQuotaIn(tx, small, START, "admit"), context), false);
    assert.ok(await app.session.commit(tx => checkQuotaIn(tx, candidate("other", START, { ...pool, route: "other" }), START, "admit"), context));
  });
}

test("explicit, current grant and observed budget, route, attempt, enforcement and exact model are required", async t => {
  const { app } = await fixture(t), good = candidate("one"), { grant, observation } = good;
  const allows = (request: QuotaRequest) => app.session.commit(tx => checkQuotaIn(tx, request, START, "admit"), context);
  assert.ok(await allows(good));
  for (const change of [{ grantRef: "" }, { budgetRef: "other" }, { reserve: 0 }, { reserve: 0.25 }, { reserve: 61 },
    { expiresAt: START }, { reviewer: "" }, { effort: "" }, { requestedModel: "different" }, { attempt: randomUUID() }]) {
    assert.equal(await allows({ ...good, grant: { ...grant, ...change } }), false);
  }
  for (const change of [{ available: 59 }, { enforced: false }, { observedAt: START + 1 }, { expiresAt: START },
    { observedAt: START - 600_001 }, { pool: "different" }, { route: "different" }, { effectiveModel: "fallback" }]) {
    assert.equal(await allows({ ...good, observation: { ...observation, ...change } }), false);
  }
  assert.ok(await allows({ ...good, pool: { ...pool, hard: false }, observation: { ...observation, enforced: false } }));
  assert.equal(await codingClaims.get(app.session, key), undefined);
});

test("only eligible contenders compete; blockers win initially, bounded aging promotes ordinary work, IDs break ties", async t => {
  const { app } = await fixture(t), ordinary = candidate("ordinary"), blocker = candidate("blocker");
  const old = { assignmentId: ordinary.grant.assignmentId, eligible: true, blocker: false, waitingSince: START - 1 };
  const urgent = { assignmentId: blocker.grant.assignmentId, eligible: true, blocker: true, waitingSince: START };
  const stale = { ...urgent, assignmentId: codingDigest("stale"), eligible: false, waitingSince: 1 };
  const allows = (offer: QuotaRequest, now: number, contenders = [old, urgent, stale]) =>
    app.session.commit(tx => checkQuotaIn(tx, { ...offer, contenders }, now, "admit"), context);
  assert.equal(await allows(ordinary, START), false);
  assert.ok(await allows(blocker, START));
  assert.ok(await allows(ordinary, START + pool.agingMs));
  assert.equal(await allows(blocker, START + pool.agingMs), false);
  const equal = [{ ...old, waitingSince: START }, { ...urgent, blocker: false }];
  assert.equal(await allows(ordinary, START, equal), old.assignmentId < urgent.assignmentId);
  assert.equal(await allows(ordinary, START, [old, old]), false);
  assert.equal(await allows(ordinary, START, [urgent]), false);
  assert.equal(await allows(ordinary, START, [old, ...Array.from({ length: 64 }, (_, i) => ({ ...stale, assignmentId: codingDigest(i) }))]), false);
});

const throttle = { type: "rate_limit", observedAt: START, evidenceRef: "provider-limit" } as const;

test("a reset hint is not reset proof, old observations cannot reopen the pool, other partitions stay eligible", async t => {
  const { app } = await fixture(t), now = START + 3000, resetAt = now - 1;
  await app.session.commit(async tx => {
    assert.ok(await coolQuotaIn(tx, pool, { ...throttle, resetAt: START + 1 }, START));
    assert.ok(await coolQuotaIn(tx, pool, { ...throttle, resetAt }, START));
    assert.equal(await coolQuotaIn(tx, pool, { ...throttle, resetAt: START + 1 }, START), false);
    assert.equal(await checkQuotaIn(tx, candidate("held", now), now, "admit"), false);
    assert.equal(await claimQuotaProbeIn(tx, candidate("held", now), now), false);
    for (const independent of [{ ...pool, route: "other" }, { ...pool, pool: "other" }]) {
      assert.ok(await checkQuotaIn(tx, candidate("outside", now, independent), now, "admit"));
    }
    const reset = { type: "provider", cooldownRef: throttle.evidenceRef, evidenceRef: "fresh-reset", observedAt: now } as const;
    for (const change of [{ cooldownRef: "old" }, { observedAt: resetAt - 1 }, { observedAt: now + 1 }]) {
      assert.equal(await resetQuotaIn(tx, pool, { ...reset, ...change }, now), false);
    }
    assert.ok(await resetQuotaIn(tx, pool, reset, now));
    assert.equal(await coolQuotaIn(tx, pool, throttle, now), false);
    assert.equal(await checkQuotaIn(tx, candidate("stale"), now, "admit"), false);
    assert.ok(await checkQuotaIn(tx, candidate("fresh", now), now, "admit"));
  }, context);
});

test("exactly one authorized read wins at the backstop, even after clock jumps and reopen", async t => {
  const f = await fixture(t), { app } = f, now = START + 600_000;
  const a = candidate("a", now), b = candidate("b", now);
  assert.ok(await app.session.commit(tx => coolQuotaIn(tx, pool, throttle, START), context));
  assert.equal(await app.session.commit(tx => claimQuotaProbeIn(tx, candidate("early", now - 1), now - 1), context), false);
  assert.equal(await app.session.commit(tx => claimQuotaProbeIn(tx, { ...a, observation: { ...a.observation, available: 0 } }, now), context), false);
  const wins = await Promise.all([a, b].map(item => app.session.commit(tx => claimQuotaProbeIn(tx, item, now), context)));
  assert.equal(wins.filter(Boolean).length, 1);
  const holder = (wins[0] ? a : b).grant.attempt;
  const { session } = await f.reopen(), late = now + 1_200_000;
  const cooldown = (await codingClaims.get(session, key))?.quota?.cooldown;
  assert.ok(cooldown?.type === "cooling" && cooldown.probe?.holder === holder && cooldown.eligibleAt === now);
  await session.commit(async tx => {
    assert.equal(await claimQuotaProbeIn(tx, candidate("late", late), late), false);
    const proof = { type: "probe", cooldownRef: throttle.evidenceRef, evidenceRef: "observed-ready", observedAt: late, holder } as const;
    assert.equal(await resetQuotaIn(tx, pool, { ...proof, holder: randomUUID() }, late), false);
    assert.equal(await checkQuotaIn(tx, candidate("late", late), late, "admit"), false);
    assert.ok(await resetQuotaIn(tx, pool, proof, late));
    assert.ok(await checkQuotaIn(tx, candidate("late", late), late, "admit"));
  }, context);
});

for (const fault of ["key", "usage", "duplicate", "backlink", "mixed"] as const) {
  test(`offline recovery refuses a corrupt quota ${fault}`, async t => {
    const f = await fixture(t), { app } = f, first = await planned(app, "one");
    assert.ok(await app.session.commit(first.claim, context));
    await app.session.commit(async tx => {
      const claim = await codingClaims.valueIn(tx, key), charge = claim?.quota?.charges[0];
      assert.ok(claim?.quota && charge);
      const dispatch = (await codingOperations.valueIn(tx, first.operation.key))?.ordinals[0];
      assert.ok(dispatch);
      switch (fault) {
        case "key": claim.key = quotaKey({ ...pool, route: "other" }); break;
        case "usage": charge.deltas.push(1); break;
        case "duplicate": claim.quota.charges.push({ ...charge }); break;
        case "backlink": delete dispatch.quotaKey; break;
        case "mixed": claim.gate = { type: "draining", since: START, token: "fixture", batch: codingDigest("batch") }; break;
        default: fault satisfies never;
      }
    }, context);
    await assert.rejects(f.recover(), /incompatible or malformed coding records/u);
  });
}
