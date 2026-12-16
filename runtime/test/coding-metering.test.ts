import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { signalCodingChangeIn } from "../src/coding/facts.js";
import { quotaKey, recordQuotaUsageIn } from "../src/coding/quota.js";
import { assignmentIn, codingClaims, codingDigest } from "../src/coding/records.js";
import { openWriter } from "./fixtures/coding-writer.js";
import { quotaMeter } from "./fixtures/quota-meter.js";
import { writerPeer } from "./fixtures/writer-peer.js";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "coding-metering-"));
  const peer = writerPeer(), { clock, route, plan, applied } = peer;
  const readings = quotaMeter(clock.now);
  plan.expires_at_ms = clock.now() + 4_000_000;
  async function open(mode: "fresh" | "reopen") {
    return openWriter(directory, { route, plan, requestId: 1, clock, mode, meter: readings.meter,
      capacity({ observation }) {
        return { observation: { ...observation, observedAt: clock.now(), expiresAt: clock.now() + 600_000 } };
      },
      emit(id, call, frame) {
        assert.ok(frame.type === "on_node");
        const { command } = frame;
        if (command.type === "prepare") app.hosts.reply(id, call, { type: "prepared", challenge: peer.challenge(command.target) });
        else {
          assert.equal(command.type, "apply");
          app.hosts.reply(id, call, { type: "applied", receipt: peer.consume(command.challenge) });
        }
      } });
  }
  let app = await open("fresh");
  const key = quotaKey(app.offer.quota.pool);
  async function close() {
    await app.close();
    assert.deepEqual(app.reports, []);
    assert.equal(app.faux.state.callCount, 0);
  }
  t.after(async () => { try { await close(); } finally { await rm(directory, { recursive: true, force: true }); } });
  return { ...readings, get app() { return app; }, applied, clock,
    async ledger() { return (await codingClaims.get(app.session, key))?.quota; },
    async reopen() {
      await close();
      app = await open("reopen");
      assert.equal(app.authority.held, false);
      await app.start();
      return app.settled();
    },
    async inspect() {
      const next = await app.session.commit(async tx => {
        const assignment = await assignmentIn(tx, app.assignmentId);
        assert.ok(assignment.route.type === "current" && assignment.route.arm);
        await signalCodingChangeIn(tx, assignment);
        return assignment.route.ordinal + 1;
      }, context);
      app.session.resume();
      return app.parked(app.assignmentId, 1, next);
    },
  };
}

test("the Pi supervisor accounts external usage once, retains unknown spend and verifies the final bill on reopen", async t => {
  const f = await fixture(t);
  await f.app.start();
  await f.app.settled();
  const history = await f.app.operations();
  assert.equal(f.applied.length, 4);
  f.meter.observe = async read => f.report(read, { type: "unknown" }, [{ cursor: 1, delta: 17 }]);
  await f.inspect();
  assert.equal((await f.ledger())?.charges[0]?.state.type, "unknown");
  await f.reopen();
  assert.deepEqual((await f.ledger())?.charges[0]?.deltas, [17]);
  f.meter.observe = async read => f.report(read, { type: "final", through: 2, total: 24 }, [{ cursor: 2, delta: 7 }]);
  await f.inspect();
  const charge = (await f.ledger())?.charges[0];
  assert.ok(charge?.state.type === "settled");
  assert.equal(charge.state.through, 2);
  assert.equal(charge.state.total, 24);
  assert.notEqual(charge.state.billing.digest, charge.state.fence.digest);
  await f.reopen();
  assert.deepEqual((await f.ledger())?.charges, [charge]);
  assert.deepEqual(await f.app.operations(), history);
  assert.equal(f.applied.length, 4);
});

test("stale, cross-attempt or incomplete final evidence cannot release capacity", async t => {
  const f = await fixture(t);
  await f.app.start();
  await f.app.settled();
  const independent = f.meter.quiescence;
  const bill = (through = 0, total = 0) => ({ type: "final", through, total } as const);
  for (const change of [{ attempt: randomUUID() }, { route: "other" }, { pool: "other" }, { writerGeneration: 2 },
    { dispatchId: codingDigest("other") }, { bindingDigest: codingDigest("other") }, { through: 1 }, { challenge: randomUUID() }]) {
    f.meter.observe = async read => f.report({ ...read, ...change }, bill());
    await f.inspect();
    assert.notEqual((await f.ledger())?.charges[0]?.state.type, "settled");
  }
  f.meter.observe = async read => {
    const report = f.report(read, bill());
    report.evidence.expiresAt = f.clock.now();
    return report;
  };
  await f.inspect();
  assert.notEqual((await f.ledger())?.charges[0]?.state.type, "settled");
  f.meter.observe = async read => f.report(read, bill());
  for (const change of [{ descendantsExited: false }, { inputsSettled: false }, { cannotResume: false }, { commandsDrained: false },
    { quiescentSince: f.clock.now() + 1 }]) {
    f.meter.quiescence = async (read, signal) => {
      const proof = await independent(read, signal); assert.ok(proof);
      return { ...proof, ...change };
    };
    await f.inspect();
    assert.notEqual((await f.ledger())?.charges[0]?.state.type, "settled");
  }
  f.meter.quiescence = async (read, signal) => independent({ ...read, attempt: randomUUID() }, signal);
  await f.inspect();
  assert.notEqual((await f.ledger())?.charges[0]?.state.type, "settled");
  f.meter.quiescence = async (read, signal) => {
    const proof = await independent(read, signal); assert.ok(proof);
    proof.evidence.observerDigest = f.meter.providerDigest;
    return proof;
  };
  await f.inspect();
  assert.notEqual((await f.ledger())?.charges[0]?.state.type, "settled");
  f.meter.quiescence = async (read, signal) => {
    const proof = await independent(read, signal); assert.ok(proof);
    proof.evidence.expiresAt = f.clock.now();
    return proof;
  };
  await f.inspect();
  assert.equal((await f.ledger())?.charges[0]?.state.type, "unknown");
  f.meter.quiescence = independent;
  await f.inspect();
  assert.equal((await f.ledger())?.charges[0]?.state.type, "settled");
  assert.equal(f.applied.length, 4);
});

test("a cursor change during independent inspection invalidates the old final proof without losing the new usage", async t => {
  const f = await fixture(t);
  await f.app.start();
  await f.app.settled();
  const { pool, grant } = f.app.offer.quota, independent = f.meter.quiescence;
  f.meter.observe = async read => f.report(read, { type: "final", through: 0, total: 0 });
  f.meter.quiescence = async (read, signal) => {
    await f.app.session.commit(tx => recordQuotaUsageIn(tx, pool, grant.attempt, 1, 12), context);
    return independent(read, signal);
  };
  await f.inspect();
  const saved = (await f.ledger())?.charges[0];
  assert.deepEqual(saved?.deltas, [12]);
  assert.equal(saved?.state.type, "reserved");
  f.meter.quiescence = independent;
  f.meter.observe = async read => f.report(read, { type: "final", through: 1, total: 12 });
  await f.reopen();
  assert.equal((await f.ledger())?.charges[0]?.state.type, "settled");
});

test("a gap or a contradictory final bill stays disputed across fresh evidence and reopen", async t => {
  for (const deltas of [[{ cursor: 2, delta: 7 }], [{ cursor: 1, delta: 9 }]]) {
    const f = await fixture(t);
    await f.app.start();
    await f.app.settled();
    f.meter.observe = async read => f.report(read, { type: "final", through: 1, total: 7 }, deltas);
    await f.inspect();
    f.meter.observe = async read => f.report(read, { type: "final", through: 1, total: 9 });
    await f.reopen();
    assert.equal((await f.ledger())?.charges[0]?.state.type, "disputed");
  }
});

test("a revoked probe cannot clear cooldown or be retried by a reopened writer", async t => {
  const f = await fixture(t);
  f.meter.observe = async read => f.report(read, { type: "rateLimit" });
  await f.app.start();
  await f.app.settled();
  f.meter.observe = async read => f.report(read, { type: "active" });
  f.meter.probe = async read => {
    f.probes.push(read);
    f.app.revoke();
    return f.report(read, { type: "reset" });
  };
  f.clock.advance(600_000);
  await f.app.parked(f.app.assignmentId, 1, 2);
  await f.reopen();
  const cooldown = (await f.ledger())?.cooldown;
  assert.ok(cooldown?.type === "cooling" && cooldown.probe?.holder === f.app.offer.launchId);
  assert.equal(f.probes.length, 1);
  assert.deepEqual(f.applied, []);
});

test("a lost probe needs an independent reset after its deadline and any later provider hint", async t => {
  const f = await fixture(t);
  f.meter.observe = async read => f.report(read, { type: "rateLimit" });
  await f.app.start();
  await f.app.settled();
  f.meter.observe = async read => f.report(read, { type: "active" });
  f.meter.probe = async read => { f.probes.push(read); return undefined; };
  f.clock.advance(600_000);
  await f.app.parked(f.app.assignmentId, 1, 2);
  const [lost] = f.probes;
  assert.ok(lost);
  f.meter.observe = async read => f.report(read, read.cooldownRef ? { type: "reset" } : { type: "active" });
  const observe = f.meter.observe;
  f.clock.advance(f.meter.timeoutMs);
  await f.reopen();
  assert.equal((await f.ledger())?.cooldown?.type, "cooling");
  f.clock.advance(1);
  f.meter.observe = async () => f.report(lost, { type: "reset" });
  await f.inspect();
  assert.equal((await f.ledger())?.cooldown?.type, "cooling");
  const resetAt = f.clock.now() + 7000;
  f.meter.observe = async read => f.report(read, { type: "rateLimit", resetAt });
  assert.equal((await f.inspect()).state.until, resetAt);
  f.meter.observe = observe;
  f.clock.advance(6999);
  await f.inspect();
  assert.deepEqual(f.applied, []);
  f.clock.advance(1);
  await f.app.parked(f.app.assignmentId, 1, 7);
  assert.equal((await f.ledger())?.cooldown?.type, "reset");
  assert.equal(f.probes.length, 1);
  assert.equal(f.applied.length, 4);
});

test("a provider hint parks the writer until a fresh positive reset, without probing", async t => {
  const f = await fixture(t), resetAt = f.clock.now() + 7000;
  f.meter.observe = async read => f.report(read, { type: "rateLimit", resetAt });
  await f.app.start();
  assert.equal((await f.app.settled()).state.until, resetAt);
  assert.deepEqual(f.applied, []);
  f.meter.observe = async read => f.report(read, { type: "active" });
  f.clock.advance(7000);
  await f.app.parked(f.app.assignmentId, 1, 2);
  assert.equal((await f.ledger())?.cooldown?.type, "cooling");
  assert.deepEqual(f.applied, []);
  f.meter.observe = async read => f.report(read, read.cooldownRef ? { type: "reset" } : { type: "active" });
  await f.inspect();
  assert.equal((await f.ledger())?.cooldown?.type, "reset");
  assert.deepEqual(f.probes, []);
  assert.equal(f.applied.length, 4);
});

for (const lost of [true, false]) {
  test("a hintless cooldown elects a single durable read probe, lost=" + lost, async t => {
    const f = await fixture(t), now = f.clock.now();
    f.meter.observe = async read => f.report(read, { type: "rateLimit" });
    await f.app.start();
    assert.equal((await f.app.settled()).state.until, now + 600_000);
    assert.deepEqual(f.applied, []);
    f.meter.observe = async read => f.report(read, { type: "active" });
    if (lost) f.meter.probe = async read => { f.probes.push(read); return undefined; };
    f.clock.advance(600_000);
    await f.app.parked(f.app.assignmentId, 1, 2);
    assert.equal(f.probes.length, 1);
    assert.equal(f.probes[0]?.attempt, f.app.offer.launchId);
    assert.equal((await f.ledger())?.cooldown?.type, lost ? "cooling" : "reset");
    await f.reopen();
    f.clock.advance(600_000);
    await f.app.parked(f.app.assignmentId, 1, 4);
    assert.equal(f.probes.length, 1);
    assert.equal(f.applied.length, lost ? 0 : 4);
    if (lost) {
      f.meter.observe = async read => f.report(read, read.cooldownRef ? { type: "reset" } : { type: "active" });
      await f.inspect();
      assert.equal((await f.ledger())?.cooldown?.type, "reset");
      assert.equal(f.applied.length, 4);
      assert.equal(f.probes.length, 1);
    }
  });
}
