import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerHttp2Stream } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createRegistry } from "@earendil-works/pi-durable";
import { offerCodingDecision, respondCodingDecision, withdrawCodingDecision } from "../src/coding/decisions.js";
import { offerCodingNotice, resumeCodingNotices } from "../src/coding/notices.js";
import { recordCodingFact } from "../src/coding/facts.js";
import { assignmentIn, CodingError } from "../src/coding/records.js";
import type { CodingAudience } from "../src/generated/CodingAudience.js";
import type { CodingDecisionOffer } from "../src/generated/CodingDecisionOffer.js";
import { NotificationDeliveries, notificationDeliveryKey, Notifications } from "../src/notifications.js";
import { FakeClock, pump } from "./fixtures/background-runtime.js";
import { latch } from "./fixtures/failover-fault-proxy.js";
import { fact, openCoding, producer, request } from "./fixtures/coding-runtime.js";

const audience: CodingAudience = { coordinator: "fixture", lane: "owner", epoch: "7", principal: "fixture-owner", isolation: "private", destination: "1" };
const phone = "11111111-1111-4111-8111-111111111111", tablet = "22222222-2222-4222-8222-222222222222";

async function fixture(t: TestContext, mode: "codingOnly" | "mixed" = "codingOnly") {
  const directory = await mkdtemp(join(tmpdir(), "agent-coding-notice-"));
  const key = join(directory, "test.p8"), clock = new FakeClock(Date.now());
  await writeFile(key, generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  const server = createServer(), requests: string[] = [];
  server.on("stream", (stream: ServerHttp2Stream) => {
    let body = "";
    stream.setEncoding("utf8").on("data", chunk => { body += chunk; });
    stream.once("end", () => { requests.push(body); stream.respond({ ":status": 200 }); stream.end(); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const origin = "http://127.0.0.1:" + address.port;
  async function open() {
    const registry = createRegistry(), app = await openCoding(directory, clock, undefined, registry);
    const root = await app.session.root(context);
    const notifications = new Notifications(app.session, registry, { team_id: "TEAM000001", key_id: "KEY0000001", topic: "dev.example.Agent",
      key_file: key, environment: "sandbox" }, origin);
    assert.equal(await notifications.start(), true);
    return { ...app, root, notifications };
  }
  let app = await open();
  async function close() {
    app.notifications.close(); await app.close();
    assert.deepEqual(app.reports, []); assert.equal(app.faux.state.callCount, 0);
  }
  t.after(async () => {
    try { await close(); }
    finally { server.close(); await rm(directory, { recursive: true, force: true }); }
  });
  await app.notifications.request({ type: "register", installation_id: phone, token: "aa".repeat(24) });
  await app.notifications.request({ type: "register", installation_id: tablet, token: "bb".repeat(24) });
  const parentId = await app.admit({ ...request(), mode }), [member] = (await app.parent(parentId)).assignments;
  assert.ok(member);
  const assignmentId = member.id;
  await app.parked(assignmentId);
  await app.session.commit(async tx => { (await assignmentIn(tx, assignmentId)).activeAttemptRefs.push(producer.attempt); }, context);
  const offer: CodingDecisionOffer = { parentId, assignmentId, revision: 1, activation: 1, writerGeneration: 1, producer,
    turnId: "private-turn", nativeRequestId: "private-request", head: "test-subject", digest: "a".repeat(64), action: "runChecks",
    choices: ["approveOnce", "decline"], expiresAt: clock.now() + 60_000, version: 1 };
  const policy: { audience: CodingAudience | undefined; question: CodingDecisionOffer | undefined } = { audience, question: offer };
  const access = () => ({ authority: app.authority, current: () => policy.audience, currentOffer: () => policy.question });
  async function restart(boundary?: "episode" | "notice") {
    await close();
    if (boundary) {
      const script = fileURLToPath(new URL("./fixtures/coding-notice-crash.js", import.meta.url));
      const child = spawn(process.execPath, [script, directory, JSON.stringify(audience), JSON.stringify(offer), boundary], { signal: t.signal });
      let errors = "";
      child.stderr.on("data", chunk => { errors += chunk; });
      const killed = await new Promise<boolean>((resolve, reject) => {
        child.once("error", reject); child.once("close", (_code, signal) => resolve(signal === "SIGKILL"));
      });
      assert.ok(killed, errors);
    }
    app = await open(); app.session.resume();
  }
  async function delivered(devices = [phone, tablet]) {
    const { entries } = await app.root.context(context);
    assert.equal(entries.length, 1);
    const [entry] = entries; assert.ok(entry);
    assert.equal(entry.kind, "agent.user_notice"); assert.equal(entry.model, undefined);
    for (const id of devices) {
      const key = notificationDeliveryKey(id, entry.id.toString());
      await pump(async () => (await app.session.snapshot(NotificationDeliveries, key, context))?.delivery?.state === "accepted");
    }
    assert.deepEqual(requests.map(body => JSON.parse(body)), devices.map(installation_id => ({
      aps: { alert: { title: "Beep Boop", body: "A coding decision was requested. Check Active Work for its current status." }, sound: "default" },
      agent: { installation_id, conversation_id: audience.destination, entry_id: entry.id.toString() },
    })));
    assert.doesNotMatch(JSON.stringify([entries, requests]), /private|test-subject|link-alpha|approveOnce|runChecks|aaaaaaa/u);
  }
  return { get app() { return app; }, access, offer, policy, requests, restart, delivered,
    send: (input = offer) => offerCodingNotice(app.tasks, access(), input),
    resume: () => resumeCodingNotices(app.tasks, access()),
    episodes: async () => (await app.assignment(assignmentId)).decisions ?? [] };
}

test("a sibling still awaiting its first commit cannot block notice recovery", async t => {
  const directory = await mkdtemp(join(tmpdir(), "agent-notice-seeding-"));
  const { released, release } = latch();
  const app = await openCoding(directory, undefined, () => released);
  t.after(async () => {
    release();
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const id = await app.admit(request("in-progress", "first", "second"));
  assert.equal((await app.parent(id)).seeded, 1);
  await resumeCodingNotices(app.tasks, { authority: app.authority, current: () => audience,
    currentOffer: () => assert.fail("No native question exists yet") });
  assert.equal(app.faux.state.callCount, 0);
  release();
  await pump(async () => (await app.parent(id)).seeded === 2);
});

test("two clients racing the same native question see one display and one generic alert each", async t => {
  const f = await fixture(t);
  const [one, two] = await Promise.all([f.send(), f.send()]);
  assert.equal(one, two);
  const [decision] = await f.episodes(); assert.ok(decision?.noticeSubmissionId);
  await f.delivered();
  const oldSession = f.access();
  await f.restart();
  await assert.rejects(offerCodingNotice(f.app.tasks, oldSession, f.offer), CodingError);
  assert.equal(await f.send(), one);
  assert.deepEqual(await f.episodes(), [decision]);
  await f.delivered();
});

test("nonquestions, a forged action or request, and a queued event crossing lanes stay quiet", async t => {
  const f = await fixture(t), { app, offer } = f;
  await recordCodingFact(app.session, { ...fact(offer.assignmentId, 1), evidenceRef: "service-unavailable" });
  await app.parked(offer.assignmentId, 1, 2);
  for (const changed of [{ digest: "b".repeat(64) }, { nativeRequestId: "different" }, { turnId: "other" }, { version: 2 },
    { expiresAt: offer.expiresAt + 1 }, { action: "useWorkspace" as const }]) {
    await assert.rejects(f.send({ ...offer, ...changed }), CodingError);
  }
  f.policy.question = undefined;
  await assert.rejects(f.send(), CodingError);
  f.policy.question = offer;
  const queued = f.send(); f.policy.audience = { ...audience, epoch: "8" };
  await assert.rejects(queued, CodingError);
  assert.deepEqual(await f.episodes(), []); assert.deepEqual(f.requests, []);
  assert.deepEqual((await app.root.context(context)).entries, []);
});

test("revocation between commits leaves the original display pending for the exact request and destination", async t => {
  const f = await fixture(t, "mixed"), { app, offer, policy } = f;
  const observer = app.session.observeCommits({ advance({ changes }) {
    if (changes.some(change => change.type === "document" && change.record.kind === "agent.coding.assignment.records")) policy.audience = undefined;
  }, end() {} });
  try { await assert.rejects(f.send(), CodingError); } finally { observer.detach(); }
  const [original] = await f.episodes(); assert.ok(original && !original.noticeSubmissionId);
  await f.restart();
  await f.resume();
  policy.audience = audience;
  policy.question = { ...offer, digest: "b".repeat(64) };
  await f.resume();
  policy.question = offer;
  await f.app.tasks.setDeliveryConversation(offer.parentId, undefined);
  await f.resume();
  assert.deepEqual(await f.episodes(), [original]);
  assert.deepEqual((await f.app.root.context(context)).entries, []);
  await f.app.notifications.request({ type: "unregister", installation_id: tablet });
  await f.app.tasks.setDeliveryConversation(offer.parentId, audience.destination);
  await f.resume();
  await f.delivered([phone]);
});

for (const boundary of ["episode", "notice"] as const) {
  test("SIGKILL after the committed " + boundary + " resumes the original notice once", { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    await f.restart(boundary);
    const [original] = await f.episodes(); assert.ok(original);
    assert.equal(!!original.noticeSubmissionId, boundary === "notice");
    await Promise.all([f.resume(), f.resume()]);
    await f.delivered();
    const [saved] = await f.episodes(); assert.ok(saved?.noticeSubmissionId);
    assert.deepEqual(saved, { ...original, noticeSubmissionId: original.noticeSubmissionId ?? saved.noticeSubmissionId });
    await f.restart();
    await f.resume();
    assert.deepEqual(await f.episodes(), [saved]);
    await f.delivered();
  });
}

test("an answer reserved before display remains quiet after reconnect and native replay", async t => {
  const f = await fixture(t), { app, offer } = f;
  const decisionId = await offerCodingDecision(app.tasks, f.access(), offer);
  const { coordinator, lane, epoch } = audience;
  await respondCodingDecision(app.tasks, f.access(), { coordinator, lane, epoch, decisionId, requestId: "phone",
    assignmentId: offer.assignmentId, parentId: offer.parentId, expectedVersion: offer.version, expectedRevision: offer.revision,
    digest: offer.digest, choice: "decline" });
  await f.restart();
  await f.resume();
  assert.equal(await f.send(), decisionId);
  assert.deepEqual((await f.app.root.context(context)).entries, []);
  assert.deepEqual(f.requests, []);
});

test("reconnect cannot revive a withdrawn, superseded, expired, or unauthorized episode", async t => {
  const f = await fixture(t), { app, offer, policy } = f;
  const first = await offerCodingDecision(app.tasks, f.access(), offer);
  await withdrawCodingDecision(app.tasks, app.authority, offer.assignmentId, first);
  const second = { ...offer, version: 2 }, latest = { ...offer, version: 3, digest: "c".repeat(64) };
  await offerCodingDecision(app.tasks, f.access(), second);
  await offerCodingDecision(app.tasks, f.access(), latest);
  await f.restart();
  for (const old of [offer, second]) { policy.question = old; await f.send(old); }
  policy.question = latest;
  for (const who of [undefined, { ...audience, epoch: "8" }, { ...audience, lane: "other" }, { ...audience, principal: "other" }]) {
    policy.audience = who;
    await f.resume();
  }
  policy.audience = audience;
  f.app.clock.advance(60_000);
  await f.resume();
  await assert.rejects(f.send(latest), CodingError);
  assert.equal((await f.episodes()).length, 3);
  assert.deepEqual((await f.app.root.context(context)).entries, []); assert.deepEqual(f.requests, []);
});
