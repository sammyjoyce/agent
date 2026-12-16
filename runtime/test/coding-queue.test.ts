import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { admitChange } from "../src/coding/admission.js";
import { signalCodingChangeIn } from "../src/coding/facts.js";
import { assignmentIn } from "../src/coding/records.js";
import { beginCodingDrain, completeCodingDrain } from "../src/coding/scopes.js";
import { WriterPolicy, writerTargets } from "../src/coding/writer.js";
import { FakeClock, pump } from "./fixtures/background-runtime.js";
import { openCoding } from "./fixtures/coding-runtime.js";
import { writerPlan } from "./fixtures/coding-writer.js";
import { quotaMeter } from "./fixtures/quota-meter.js";
import { writerPeer } from "./fixtures/writer-peer.js";

async function queue(t: TestContext, limit = 100) {
  const directory = await mkdtemp(join(tmpdir(), "coding-queue-"));
  const clock = new FakeClock(), start = clock.now();
  let app = await openCoding(directory, clock);
  const placed: string[] = [], released = new Set<string>();
  const connect: (() => void)[] = [];
  t.after(async () => {
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  async function add(project: string, blocker = false, partition = "primary", delivery?: Promise<void>) {
    const peer = writerPeer(), { route } = peer;
    route.host_id = "host-" + project;
    const plan = writerPlan(route, { ...peer.plan, request_id: project, expires_at_ms: start + 60_000 }, project);
    const { assignmentId, scopes, admission, change } = plan;
    const quota = { ...plan.offer.quota, pool: { ...plan.offer.quota.pool, limit, route: partition }, blocker };
    const offer = { ...plan.offer, quota };
    const { grant, pool } = quota;
    const [target] = writerTargets(route, offer);
    const { meter, report } = quotaMeter(clock.now);
    meter.observe = async read => report(read, read.dispatchId && released.has(project) ? { type: "final", through: 0, total: 0 } : { type: "active" });
    const closed = new AbortController();
    const unavailable = () => { meter.observe = async () => undefined; };
    function bind() {
      const writer = new WriterPolicy(route, offer, action => action === "place_link" ? target : undefined, () => ({
        observation: { pool: pool.pool, route: pool.route, attempt: grant.attempt, budgetRef: grant.budgetRef,
          effectiveModel: grant.requestedModel, available: grant.reserve, enforced: true, observedAt: clock.now(), expiresAt: clock.now() + 10_000 },
      }));
      app.authority.connectWriter({ tasks: app.tasks, route, attemptId: offer.launchId, grant: undefined, writer, closed: closed.signal, meter,
        async call({ command }, signal, handoff) {
          signal.throwIfAborted();
          handoff();
          if (command.type === "prepare") {
            peer.clock.value = clock.now();
            return { type: "prepared", challenge: peer.challenge(command.target) };
          }
          assert.equal(command.type, "apply");
          assert.deepEqual(command.challenge.target, target);
          const receipt = peer.consume(command.challenge);
          placed.push(project);
          if (delivery) await delivery;
          return { type: "applied", receipt };
        } });
    }
    bind();
    connect.push(bind);
    const drain = await beginCodingDrain(app.tasks, app.authority, scopes);
    await completeCodingDrain(app.tasks, app.authority, drain, { token: drain.token, inventoryRef: project, observedAt: Date.now(), quiescent: true });
    assert.equal((await admitChange(app.tasks, app.authority, admission, change)).type, "created");
    await app.parked(assignmentId);
    return { assignmentId, project, unavailable, close: () => closed.abort() };
  }
  async function release(holder: { assignmentId: string; project: string }) {
    const count = placed.length;
    released.add(holder.project);
    await app.session.commit(async tx => { await signalCodingChangeIn(tx, await assignmentIn(tx, holder.assignmentId)); }, context);
    app.session.resume();
    await pump(() => {
      if (app.reports.length) throw app.reports[0];
      return placed.length > count;
    });
  }
  return { add, release, clock, placed, get app() { return app; }, async reopen() {
    await app.close();
    app = await openCoding(directory, clock);
    for (const bind of connect) bind();
    app.session.resume();
  } };
}

test("Pi preserves each wait across restart and admits aged writers despite continuous blocker arrivals on other hosts", async t => {
  const q = await queue(t), first = await q.add("holder");
  const ordinary = await q.add("ordinary");
  const since = q.clock.now();
  assert.equal((await q.app.parked(ordinary.assignmentId)).state.until, since + 1000);
  q.clock.advance(100);
  const second = await q.add("second");
  const holders = [first], remaining = [];
  for (let i = 1; i <= 6; i++) {
    q.clock.advance(200);
    const urgent = await q.add("urgent-" + i, true);
    if (i >= 5) remaining.push(urgent);
    if (i === 2) {
      await q.reopen();
      assert.equal((await q.app.parked(ordinary.assignmentId)).state.until, since + 1000);
    }
    const holder = holders.at(-1);
    assert.ok(holder);
    await q.release(holder);
    const next = i === 5 ? ordinary : i === 6 ? second : urgent;
    assert.equal(q.placed.at(-1), next.project);
    await q.app.parked(next.assignmentId, 1, 2);
    holders.push(next);
  }
  for (const next of remaining) {
    const holder = holders.at(-1);
    assert.ok(holder);
    await q.release(holder);
    assert.equal(q.placed.at(-1), next.project);
    await q.app.parked(next.assignmentId, 1, 2);
    holders.push(next);
  }
  assert.deepEqual(q.placed, ["holder", "urgent-1", "urgent-2", "urgent-3", "urgent-4", "ordinary", "second", "urgent-5", "urgent-6"]);
});

test("all open writers compete by stable ID without a host-supplied list; closed channels and other pools do not block", async t => {
  const q = await queue(t), first = await q.add("holder");
  const stale = await q.add("stale", true);
  stale.close();
  const a = await q.add("one"), b = await q.add("two");
  await q.add("other", true, "independent");
  assert.deepEqual(q.placed, ["holder", "other"]);
  await q.release(first);
  assert.equal(q.placed.at(-1), a.assignmentId < b.assignmentId ? "one" : "two");
});

test("a writer with a reserved slot and a pending placement receipt cannot block a second free slot", async t => {
  const q = await queue(t, 120);
  let deliver = () => {};
  const delivery = new Promise<void>(resolve => { deliver = resolve; });
  const pending = q.add("placing", true, "primary", delivery);
  try {
    await pump(() => q.placed.includes("placing"));
    await q.add("ready");
    assert.deepEqual([...q.placed], ["placing", "ready"]);
  } finally {
    deliver();
    await pending;
  }
});

test("an unavailable meter at the front cannot strand the next eligible writer", async t => {
  const q = await queue(t), holder = await q.add("holder");
  const blocked = await q.add("blocked", true);
  await q.add("ready");
  blocked.unavailable();
  await q.release(holder);
  assert.deepEqual(q.placed, ["holder", "ready"]);
});
