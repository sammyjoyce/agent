import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createModels, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, CompactionEntry, createRegistry, Harness, ROOT_CONVERSATION_ID, type EntryRecord } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, verify } from "node:crypto";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type ServerHttp2Session, type ServerHttp2Stream } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ApnsConfig } from "../src/generated/ApnsConfig.js";
import type { RuntimeEvent } from "../src/generated/RuntimeEvent.js";
import { HistoryStore } from "../src/history.js";
import { ConversationModels, DEFAULT_MODEL } from "../src/models.js";
import { BackgroundScheduler } from "../src/background.js";
import { TaskStore } from "../src/tasks.js";
import type { HostResult } from "../src/generated/HostResult.js";
import type { RuntimeRequest } from "../src/generated/RuntimeRequest.js";
import { ApnsClient, notificationDeliveryKey, NotificationDeliveries, Notifications, NotificationState } from "../src/notifications.js";
import { validEvent } from "../src/protocol.js";
import { history, UserNoticeEntry } from "../src/transcript.js";
import { annotateTranscript } from "../src/transcript_visibility.js";
import type { OwnerGate } from "../src/failover/owner-gate.js";
import { FOCUS_HOLD_MS, HumanLayerBridge } from "../src/humanlayer/bridge.js";
import type { LaunchIds } from "../src/humanlayer/launches.js";
import { FakeClock } from "./fixtures/background-runtime.js";
import { until as eventually } from "./fixtures/until.js";
import { HumanLayerMock, ORGANIZATION_ID, OTHER_USER_ID, USER_ID } from "./humanlayer-mock.js";

const first = "11111111-1111-4111-8111-111111111111", second = "22222222-2222-4222-8222-222222222222";
const token = "01ab".repeat(24), replacement = "cd23".repeat(24);
type Request = { headers: IncomingHttpHeaders; body: unknown; stream: ServerHttp2Stream };
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function gate() {
  let resolve = () => {}, reject = (_error: Error) => {};
  const promise = new Promise<void>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}
async function until(session: Harness, signal: AbortSignal, condition: () => Promise<boolean>): Promise<void> {
  return new Promise((resolve, reject) => {
    let running = false, again = false, finished = false;
    const cleanup = () => { finished = true; commits.detach(); signal.removeEventListener("abort", abort); };
    const abort = () => { cleanup(); reject(new Error("Notification proof did not reach its durable boundary")); };
    async function check(): Promise<void> {
      again = true; if (running || finished) return; running = true;
      try {
        while (again && !finished) { again = false; if (await condition()) { cleanup(); resolve(); } }
      } catch (error) { cleanup(); reject(error); }
      finally { running = false; }
    }
    const commits = session.observeCommits({ advance: () => queueMicrotask(() => { void check(); }), end() {} });
    signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) abort(); else void check();
  });
}
async function app(directory: string, config: ApnsConfig, origin: string, beforeStart?: (session: Harness) => Promise<void>, clock?: FakeClock, ownerGate?: OwnerGate) {
  const registry = createRegistry();
  const session = await Harness.open(await SqliteStorage.open(await openNodeSqliteDatabase(join(directory, "session.sqlite"))),
    { models: createModels(), registry, identity: { attribution: null }, ...(clock === undefined ? {} : { now: clock.now, setTimer: clock.setTimer }) }, BACKGROUND_CONTEXT);
  await session.root(BACKGROUND_CONTEXT); await beforeStart?.(session);
  const notifications = new Notifications(session, registry, config, origin, ownerGate); await notifications.start();
  return { session, notifications, registry };
}
async function fixture(t: TestContext, beforeStart?: (session: Harness) => Promise<void>, clock?: FakeClock, ownerGate?: OwnerGate) {
  const directory = await mkdtemp(join(tmpdir(), "agent-notifications-")); await chmod(directory, 0o700);
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" }), key = join(directory, "AuthKey.p8");
  await writeFile(key, keys.privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  const config: ApnsConfig = { team_id: "TEAM000001", key_id: "KEY0000001", topic: "dev.example.Agent", key_file: key, environment: "sandbox" };
  const server = createServer(), sessions = new Set<ServerHttp2Session>(), requests: Request[] = [];
  const replies = { send: (stream: ServerHttp2Stream) => { stream.respond({ ":status": 200 }); stream.end(); } };
  server.on("session", (session) => { sessions.add(session); session.on("error", () => {}); session.once("close", () => sessions.delete(session)); });
  server.on("stream", (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
    let body = ""; stream.on("error", () => {});
    stream.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; });
    stream.once("end", () => { const value: unknown = JSON.parse(body); requests.push({ headers, body: value, stream }); replies.send(stream); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address !== null && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`, current = { value: await app(directory, config, origin, beforeStart, clock, ownerGate) };
  t.after(async () => {
    current.value.notifications.close(); await current.value.session.close(BACKGROUND_CONTEXT);
    for (const session of sessions) session.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, config, origin, keys, requests, replies, current,
    reopen: async (beforeStart?: (session: Harness) => Promise<void>) => { current.value.notifications.close(); await current.value.session.close(BACKGROUND_CONTEXT); current.value = await app(directory, config, origin, beforeStart, clock, ownerGate); },
  };
}
async function append(session: Harness, kind = AssistantEntry.kind, text = "Private fixture response", stopReason: "stop" | "toolUse" = "stop"): Promise<EntryRecord> {
  return session.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind, model: [fauxAssistantMessage(text, { stopReason })] }), BACKGROUND_CONTEXT);
}
async function delivery(session: Harness, installation: string, entry: EntryRecord) {
  return (await session.snapshot(NotificationDeliveries, notificationDeliveryKey(installation, entry.id.toString()), BACKGROUND_CONTEXT))?.delivery;
}

test("new canonical replies and curated notices reach APNs once per device, without historical or internal alerts", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t, async (session) => { await append(session, AssistantEntry.kind, "An old historical reply"); });
  let app = f.current.value;
  await app.notifications.request({ type: "register", installation_id: first, token });
  await app.notifications.request({ type: "register", installation_id: second, token: replacement });
  await append(app.session, "agent.notice", "Ordinary bookkeeping stays quiet");
  await append(app.session, CompactionEntry.kind, "Compaction stays quiet");
  await new HistoryStore(app.session).import({ host_id: "fixture", thread: { id: "old-import", title: "Old assistant body", cwd: "/example",
    created_at: 1, updated_at: 1, version: "one", version_reliable: true, archived: true, forked_from_id: null, parent_thread_id: null },
    items: [{ id: "old-final", turn_id: "old", kind: "agentMessage", role: "assistant", text: "An imported reply stays quiet", version: "one", order: 0,
      timestamp_ms: 1, data: { type: "agentMessage", text: "An imported reply stays quiet", phase: "final_answer" }, assets: [] }],
    next_cursor: null, gaps: [], complete: true });
  await append(app.session, AssistantEntry.kind, "Tool progress stays quiet", "toolUse");
  await append(app.session, AssistantEntry.kind, "   ");
  await app.session.commit(async (tx) => {
    const child = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await tx.appendEntry(child.id, { kind: AssistantEntry.kind, model: [fauxAssistantMessage("A worker reply is not a main alert")] });
  }, BACKGROUND_CONTEXT);
  const reply = await append(app.session); app.session.resume();
  await until(app.session, t.signal, async () => (await delivery(app.session, second, reply))?.state === "accepted");
  assert.equal(f.requests.length, 2);
  const notice = await append(app.session, "agent.user_notice", "A useful curated update", "toolUse");
  await until(app.session, t.signal, async () => (await delivery(app.session, second, notice))?.state === "accepted");
  assert.equal(f.requests.length, 4);
  const installations = new Map([["/3/device/" + token, first], ["/3/device/" + replacement, second]]);
  assert.deepEqual(f.requests.map((request) => request.headers[":path"]).sort(),
    ["/3/device/" + token, "/3/device/" + token, "/3/device/" + replacement, "/3/device/" + replacement].sort());
  for (const request of f.requests) {
    const authorization = request.headers.authorization; assert.equal(typeof authorization, "string");
    assert.ok(typeof authorization === "string"); const encoded = authorization.replace(/^bearer /u, "").split("."); assert.equal(encoded.length, 3);
    const header: unknown = JSON.parse(Buffer.from(encoded[0]!, "base64url").toString()), claims: unknown = JSON.parse(Buffer.from(encoded[1]!, "base64url").toString());
    assert.deepEqual(header, { alg: "ES256", kid: f.config.key_id }); assert.ok(object(claims)); assert.equal(claims.iss, f.config.team_id);
    assert.ok(typeof claims.iat === "number" && Math.abs(claims.iat - Date.now() / 1000) < 60);
    assert.ok(verify("sha256", Buffer.from(encoded[0] + "." + encoded[1]), { key: f.keys.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(encoded[2]!, "base64url")));
    assert.equal(request.headers["apns-topic"], f.config.topic); assert.equal(request.headers["apns-push-type"], "alert");
    assert.ok(Number(request.headers["apns-expiration"]) > Date.now() / 1000); assert.ok(object(request.body) && object(request.body.agent));
    assert.deepEqual(request.body.aps, { alert: { title: "Beep Boop", body: request.body.agent.entry_id === reply.id.toString()
      ? "Private fixture response" : "A useful curated update" }, sound: "default" });
    assert.equal(request.body.agent.conversation_id, ROOT_CONVERSATION_ID.toString());
    assert.ok([reply.id.toString(), notice.id.toString()].includes(String(request.body.agent.entry_id)));
    const path = request.headers[":path"]; assert.ok(typeof path === "string");
    const installation = installations.get(path); assert.ok(installation);
    assert.equal(request.body.agent.installation_id, installation);
  }
  assert.equal(new Set(f.requests.map((request) => request.headers.authorization)).size, 1, "Reuse the token rather than rotating it per delivery");
  assert.equal(new Set(f.requests.map((request) => request.headers["apns-id"])).size, 4);
  await history(await app.session.root(BACKGROUND_CONTEXT), null, new HistoryStore(app.session)); await app.notifications.start();
  await f.reopen(); app = f.current.value; app.session.resume();
  assert.equal((await delivery(app.session, first, reply))?.state, "accepted"); assert.equal(f.requests.length, 4);
  const sameText = await append(app.session);
  await until(app.session, t.signal, async () => (await delivery(app.session, second, sameText))?.state === "accepted");
  assert.equal(f.requests.length, 6, "Distinct replies with identical text remain separate notifications");
  assert.equal((await app.session.snapshot(NotificationState, BACKGROUND_CONTEXT))?.pending.length, 0);
});

test("APNs previews contain readable bounded reply or explicit notice text, never internal blocks", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t), app = f.current.value;
  await app.notifications.request({ type: "register", installation_id: first, token });
  const text = "## Ready\n\n**Board update:** [review files](https://example.com/review)\n- `R2` is ready.\n\n" + "🦀 ".repeat(2_000);
  const reply = await app.session.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: AssistantEntry.kind,
    model: [{ ...fauxAssistantMessage(text), content: [
      { type: "thinking", thinking: "INTERNAL_REASONING_STAYS_PRIVATE" }, { type: "text", text },
    ] }] }), BACKGROUND_CONTEXT);
  app.session.resume();
  await until(app.session, t.signal, async () => (await delivery(app.session, first, reply))?.state === "accepted");
  const request = f.requests[0]; assert.ok(request && object(request.body) && object(request.body.aps) && object(request.body.aps.alert));
  const body = request.body.aps.alert.body; assert.equal(typeof body, "string"); assert.ok(typeof body === "string");
  assert.ok(body.startsWith("Ready Board update: review files R2 is ready. 🦀 "), body);
  assert.ok(body.endsWith("…")); assert.ok(Array.from(body).length <= 321);
  assert.ok(!body.includes("\ufffd")); assert.equal(body.includes("INTERNAL_REASONING"), false);
  assert.ok(Buffer.byteLength(JSON.stringify(request.body)) < 4096, "The actual JSON request must fit Apple's alert payload limit");
  const notice = await app.session.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: UserNoticeEntry.kind,
    data: { task_id: null, source_conversation_id: "synthetic-source", source_entry_id: "synthetic-entry", text: "The **drawing** needs your review.",
      notice_origin: { job_id: "private-job-label", title: "PRIVATE_JOB_TITLE_NOT_A_PREVIEW" } },
    model: [fauxAssistantMessage("INTERNAL_CONTEXT_STAYS_PRIVATE")] }), BACKGROUND_CONTEXT);
  await until(app.session, t.signal, async () => (await delivery(app.session, first, notice))?.state === "accepted");
  const sent = f.requests[1]; assert.ok(sent && object(sent.body));
  assert.deepEqual(sent.body.aps, { alert: { title: "Beep Boop", body: "The drawing needs your review." }, sound: "default" });
  assert.equal(JSON.stringify(sent.body).includes("INTERNAL_CONTEXT"), false);
  assert.doesNotMatch(JSON.stringify(sent.body), /private-job-label|PRIVATE_JOB_TITLE/);
  assert.deepEqual(sent.body.agent, { conversation_id: "1", entry_id: notice.id.toString(), installation_id: first });
});

test("restart preserves an uncertain attempt without resending; a rejected token is retired and explicit registration recovers", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t); let app = f.current.value;
  await app.notifications.request({ type: "register", installation_id: first, token });
  let receivedRequest = () => {};
  const receivedBody = new Promise<void>((resolve) => { receivedRequest = resolve; });
  f.replies.send = () => receivedRequest(); const reply = await append(app.session); app.session.resume();
  await until(app.session, t.signal, async () => (await delivery(app.session, first, reply))?.state === "attempting");
  await receivedBody;
  // Closing the native invocation after the durable attempt marker leaves the
  // provider outcome unknown, even if no receipt reached this process.
  await app.session.close(BACKGROUND_CONTEXT); app.notifications.close();
  await f.reopen(); app = f.current.value; app.session.resume();
  await until(app.session, t.signal, async () => (await delivery(app.session, first, reply))?.state === "uncertain");
  const received = f.requests.length;
  f.replies.send = (stream) => { stream.respond({ ":status": 410 }); stream.end(JSON.stringify({ reason: "Unregistered" })); };
  const invalid = await append(app.session);
  await until(app.session, t.signal, async () => (await delivery(app.session, first, invalid))?.state === "rejected");
  assert.equal(f.requests.length, received + 1, "The prior uncertain delivery must not be retried");
  assert.deepEqual(await app.notifications.request({ type: "status", installation_id: first }), { configured: true, registered: false });
  await app.notifications.request({ type: "register", installation_id: first, token: replacement });
  f.replies.send = (stream) => { stream.respond({ ":status": 200 }); stream.end(); };
  const fresh = await append(app.session);
  await until(app.session, t.signal, async () => (await delivery(app.session, first, fresh))?.state === "accepted");
  assert.equal(f.requests.length, received + 2); assert.equal(f.requests.at(-1)?.headers[":path"], "/3/device/" + replacement);
  assert.equal((await delivery(app.session, first, reply))?.state, "uncertain");
});

test("token refresh and unregister invalidate queued generations before the native dispatcher starts", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t), app = f.current.value;
  await app.notifications.request({ type: "register", installation_id: first, token });
  await app.notifications.request({ type: "register", installation_id: second, token: replacement });
  const old = await append(app.session);
  await until(app.session, t.signal, async () => (await delivery(app.session, second, old))?.state === "queued");
  const refreshed = "ef45".repeat(24);
  await app.notifications.request({ type: "register", installation_id: first, token: refreshed });
  await app.notifications.request({ type: "unregister", installation_id: second }); app.session.resume();
  await until(app.session, t.signal, async () => (await delivery(app.session, second, old))?.state === "superseded");
  assert.equal((await delivery(app.session, first, old))?.state, "superseded"); assert.equal(f.requests.length, 0);
  const fresh = await append(app.session);
  await until(app.session, t.signal, async () => (await delivery(app.session, first, fresh))?.state === "accepted");
  assert.equal(f.requests.length, 1); assert.equal(f.requests[0]?.headers[":path"], "/3/device/" + refreshed);
  await assert.rejects(app.notifications.request({ type: "register", installation_id: first, token: "not-hex" }));
  await assert.rejects(app.notifications.request({ type: "status", installation_id: "unknown" }));
});

test("APNs key loading rejects shared permissions and symlink credentials before network use", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t); await chmod(f.config.key_file, 0o644);
  const shared = new ApnsClient(f.config); await assert.rejects(shared.ready()); shared.close();
  await chmod(f.config.key_file, 0o600); const link = join(f.directory, "linked.p8"); await symlink(f.config.key_file, link);
  const linked = new ApnsClient({ ...f.config, key_file: link }); await assert.rejects(linked.ready()); linked.close();
  assert.equal(f.requests.length, 0);
});

for (const initial of ["queued", "retrying"]) test(`a ${initial} delivery survives unavailable credentials and resumes without losing newer work`, { timeout: 10_000 }, async (t) => {
  const clock = new FakeClock(Date.now()), f = await fixture(t, undefined, clock);
  let app = f.current.value;
  await app.notifications.request({ type: "register", installation_id: first, token });
  if (initial === "retrying") f.replies.send = (stream) => { stream.respond({ ":status": 503 }); stream.end(); };
  const retained = await append(app.session);
  await until(app.session, t.signal, async () => (await delivery(app.session, first, retained))?.state === "queued");
  if (initial === "retrying") {
    app.session.resume();
    await until(app.session, t.signal, async () => (await delivery(app.session, first, retained))?.state === "retrying");
  }
  await chmod(f.config.key_file, 0o644);
  await f.reopen(); app = f.current.value;
  assert.deepEqual(await app.notifications.request({ type: "status", installation_id: first }), { configured: false, registered: true });
  app.session.resume();
  if (initial === "retrying") clock.advance(15 * 60_000);
  await until(app.session, t.signal, async () => (await app.session.snapshot(NotificationState, BACKGROUND_CONTEXT))?.active === null);
  assert.equal((await delivery(app.session, first, retained))?.state, initial,
    "An unavailable local credential is not delivery supersession or a provider receipt");
  const newer = await append(app.session);
  await until(app.session, t.signal, async () => (await app.session.snapshot(NotificationState, BACKGROUND_CONTEXT))?.cursor === newer.id);
  assert.equal((await delivery(app.session, first, newer))?.state, "queued", "Opted-in devices retain new work during a credential outage");
  assert.equal((await app.session.snapshot(NotificationState, BACKGROUND_CONTEXT))?.active, null);
  await chmod(f.config.key_file, 0o600);
  f.replies.send = (stream) => { stream.respond({ ":status": 200 }); stream.end(); };
  await f.reopen(); app = f.current.value; app.session.resume();
  await until(app.session, t.signal, async () => (await delivery(app.session, first, retained))?.state === "accepted" &&
    (await delivery(app.session, first, newer))?.state === "accepted");
  assert.equal(f.requests.length, initial === "retrying" ? 3 : 2);
});

test("a named-pipe credential is rejected without waiting for a writer or blocking coordinator startup", { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-apns-fifo-")), fifo = join(directory, "AuthKey.p8");
  await chmod(directory, 0o700); execFileSync("mkfifo", [fifo]); await chmod(fifo, 0o600);
  const program = `const { ApnsClient } = await import(process.argv[1]);
process.stdout.write("loaded\\n");
const client = new ApnsClient({ team_id: "TEAM000001", key_id: "KEY0000001", topic: "dev.example.Agent", environment: "sandbox", key_file: process.argv[2] });
try { await client.ready(); process.exitCode = 2; }
catch { process.stdout.write("rejected\\n"); }
finally { client.close(); }`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", program,
    new URL("../src/notifications.js", import.meta.url).href, fifo], { stdio: ["ignore", "pipe", "pipe"], signal: t.signal });
  let output = ""; child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const failed = new Promise<never>((_resolve, reject) => { child.once("error", reject); });
  t.after(async () => { child.kill("SIGKILL"); await closed; await rm(directory, { recursive: true, force: true }); });
  assert.deepEqual(await Promise.race([closed, failed]), { code: 0, signal: null }); assert.equal(output, "loaded\nrejected\n");
});

test("known APNs rejection sleeps durably before retrying the same notification and expires bounded offline work", { timeout: 10_000 }, async (t) => {
  const clock = new FakeClock(Date.now()), f = await fixture(t, undefined, clock), app = f.current.value;
  await app.notifications.request({ type: "register", installation_id: first, token });
  f.replies.send = (stream) => { stream.respond({ ":status": f.requests.length === 1 ? 503 : 200 }); stream.end(JSON.stringify({ reason: "ServiceUnavailable" })); };
  const entry = await append(app.session); app.session.resume();
  await until(app.session, t.signal, async () => {
    const saved = await delivery(app.session, first, entry); return saved !== undefined && saved !== null && saved.state !== "queued" && saved.state !== "attempting";
  });
  assert.equal((await delivery(app.session, first, entry))?.state, "retrying", "A definite temporary provider rejection must not discard the notification");
  await until(app.session, t.signal, async () => {
    const state = await app.session.snapshot(NotificationState, BACKGROUND_CONTEXT);
    return state?.active !== null && state?.active !== undefined &&
      (await app.session.commit((tx) => tx.task(state.active!), BACKGROUND_CONTEXT))?.state.status === "sleeping";
  });
  const state = await app.session.snapshot(NotificationState, BACKGROUND_CONTEXT); assert.ok(state?.active !== null && state?.active !== undefined);
  const task = await app.session.commit((tx) => tx.task(state.active!), BACKGROUND_CONTEXT);
  assert.ok(task?.state.status === "sleeping"); assert.equal(task.state.until, clock.value + 15 * 60_000);
  await app.notifications.request({ type: "register", installation_id: second, token: replacement });
  const newer = await append(app.session);
  await until(app.session, t.signal, async () => (await delivery(app.session, second, newer)) !== undefined);
  const queued = await delivery(app.session, second, newer), active = await app.session.snapshot(NotificationState, BACKGROUND_CONTEXT);
  assert.ok(active?.active !== null && active?.active !== undefined);
  const current = await app.session.commit((tx) => tx.task(active.active!), BACKGROUND_CONTEXT);
  assert.ok(queued?.state === "accepted" || current?.state.status !== "sleeping" || (current.state.until !== undefined && current.state.until <= clock.value),
    "A new queued reply must wake the dispatcher rather than wait behind another delivery's rejection");
  await until(app.session, t.signal, async () => (await delivery(app.session, second, newer))?.state === "accepted");
  assert.equal(f.requests.length, 3, "Both current devices receive the newer reply before the old retry deadline");
  await f.reopen(); const recovered = f.current.value; recovered.session.resume();
  clock.advance(15 * 60_000 - 1); assert.equal(f.requests.length, 3);
  clock.advance(1);
  await until(recovered.session, t.signal, async () => (await delivery(recovered.session, first, entry))?.state === "accepted");
  assert.equal(f.requests.length, 4); assert.equal(f.requests[0]?.headers["apns-id"], f.requests[3]?.headers["apns-id"]);
  assert.equal(f.requests[0]?.headers["apns-collapse-id"], f.requests[3]?.headers["apns-collapse-id"]);
  const expiration = Number(f.requests[0]?.headers["apns-expiration"]);
  assert.ok(expiration > Date.now() / 1000 + 23 * 3_600 && expiration <= Date.now() / 1000 + 24 * 3_600);
  assert.equal(f.requests[0]?.headers["apns-expiration"], f.requests[3]?.headers["apns-expiration"]);
  await recovered.notifications.request({ type: "unregister", installation_id: second });
  f.replies.send = (stream) => { stream.respond({ ":status": 429 }); stream.end(JSON.stringify({ reason: "TooManyRequests" })); };
  const limited = await append(recovered.session);
  await until(recovered.session, t.signal, async () => {
    const saved = await delivery(recovered.session, first, limited); return saved !== undefined && saved !== null && saved.state !== "queued" && saved.state !== "attempting";
  });
  assert.equal((await delivery(recovered.session, first, limited))?.state, "retrying");
  clock.advance(24 * 3_600_000 + 60_000);
  await until(recovered.session, t.signal, async () => (await recovered.session.snapshot(NotificationState, BACKGROUND_CONTEXT))?.active === null);
  assert.equal((await delivery(recovered.session, first, limited))?.state, "expired"); assert.equal(f.requests.length, 5);
});

test("a retained device token has one installation owner after reinstall", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t), app = f.current.value;
  await app.notifications.request({ type: "register", installation_id: first, token });
  await app.notifications.request({ type: "register", installation_id: second, token });
  const entry = await append(app.session); app.session.resume();
  await until(app.session, t.signal, async () => (await delivery(app.session, second, entry))?.state === "accepted");
  assert.equal(f.requests.length, 1, "Two installation IDs with the same native token must not send twice to one app");
  assert.deepEqual(await app.notifications.request({ type: "status", installation_id: first }), { configured: true, registered: false });
});

for (const bind of [false, true]) test(`configured outbox recovery keeps restored background work owned until ${bind ? "transport binding" : "EOF"}`, { timeout: 15_000 }, async (t) => {
  const clock = new FakeClock(Date.now() - 60_000), f = await fixture(t, undefined, clock);
  let app = f.current.value;
  const indexing = gate(), planning = gate(); let holdTimers = false;
  const untilStopped = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
    const abort = () => reject(new Error("The original fixture owner closed"));
    if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
  });
  const scheduler = new BackgroundScheduler(app.session, app.registry, new TaskStore(app.session, new ConversationModels(createModels())), {
    async plan(cadence, _after, now, signal) {
      if (holdTimers) { planning.resolve(); await untilStopped(signal); }
      assert.equal(cadence.type, "interval");
      return { due: now, next: now + (cadence.type === "interval" ? cadence.seconds : 60) * 1000 };
    },
    async refreshSources() {}, async triageSources() {}, async collectResources() {}, async runJob() {},
    async indexHistory(signal) { indexing.resolve(); await untilStopped(signal); },
  });
  await new HistoryStore(app.session).import({ host_id: first, thread: { id: "retained-background-history", title: "Retained history", cwd: "/example",
    created_at: 1, updated_at: 1, version: "one", version_reliable: true, archived: true, forked_from_id: null, parent_thread_id: null },
    items: [{ id: "original", turn_id: "original", kind: "agentMessage", role: "assistant", text: "Retained source evidence", version: "one", order: 0,
      timestamp_ms: 1, data: { type: "agentMessage", text: "Retained source evidence", phase: "final_answer" }, assets: [] }], next_cursor: null, gaps: [], complete: true });
  await scheduler.start({ poll_interval_seconds: 60, sources: false, jobs: null }); await indexing.promise;
  holdTimers = true; clock.advance(60_000); await planning.promise;
  const original = (await app.session.inspect(BACKGROUND_CONTEXT)).tasks.find(task => task.record.kind === "agent.background" &&
    object(task.record.input) && task.record.input.type === "work" && object(task.record.input.work) && task.record.input.work.type === "history");
  assert.ok(original);
  await f.reopen(); app = f.current.value;
  await app.notifications.request({ type: "register", installation_id: first, token });
  const entry = await append(app.session);
  await until(app.session, t.signal, async () => (await delivery(app.session, first, entry))?.state === "queued");
  app.notifications.close(); await app.session.close(BACKGROUND_CONTEXT);
  const preload = join(f.directory, "local-apns.mjs");
  // Redirect only Apple's transport boundary in this owned child. The bridge,
  // native task recovery, signing and HTTP/2 producer run unchanged.
  await writeFile(preload, `import http2 from "node:http2";
import { syncBuiltinESMExports } from "node:module";
const original = http2.connect;
http2.connect = (authority, ...options) => {
  if (String(authority) !== "https://api.sandbox.push.apple.com") throw new Error("Unexpected APNs authority");
  return original(process.env.AGENT_TEST_APNS_ORIGIN, ...options);
};
syncBuiltinESMExports();
`, { mode: 0o600 });
  const done = gate(), delivered = gate(), statuses = new Map<number, ReturnType<typeof gate>>(), embeddings: string[] = [];
  f.replies.send = (stream) => { stream.respond({ ":status": 200 }); stream.end(); delivered.resolve(); };
  const child = spawn(process.execPath, ["--no-warnings", "--import", preload, fileURLToPath(new URL("../src/bridge.js", import.meta.url)), f.directory],
    { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, OPENAI_API_KEY: "", AGENT_APNS_CONFIG: JSON.stringify(f.config), AGENT_TEST_APNS_ORIGIN: f.origin } });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once("close", (code, signal) => resolve({ code, signal }))), lines = createInterface({ input: child.stdout });
  const frames: RuntimeEvent[] = []; let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
  const abort = () => { const error = new Error("Configured coordinator did not resume notification delivery: " + errors); done.reject(error); delivered.reject(error); for (const reply of statuses.values()) reply.reject(error); };
  t.signal.addEventListener("abort", abort, { once: true }); child.once("close", abort);
  lines.on("line", (line) => {
    const frame: unknown = JSON.parse(line); assert.ok(validEvent(frame)); frames.push(frame);
    if (frame.event.type === "failure") { const error = new Error(frame.event.message); done.reject(error); delivered.reject(error); }
    else if (frame.id === 1 && frame.event.type === "done") done.resolve();
    else if (frame.event.type === "job_status") statuses.get(frame.id)?.resolve();
    else if (frame.event.type === "host_call") {
      assert.equal(frame.id, 2, "Restored work must use the bound background request's receipt owner");
      const command = frame.event.command; let result: HostResult;
      if (command.type === "embed") {
        embeddings.push(...command.texts);
        result = { type: "embeddings", batch: { space: { id: "startup-ownership", model_revision: "fixture", model_digest: "fixture", dimensions: 3,
          pooling: "last", normalization: "l2", instruction_version: 1 }, vectors: command.texts.map(() => [1, 0, 0]) } };
      } else if (command.type === "background" && command.request.type === "plan") {
        result = { type: "background", response: { type: "plan", plan: { due: null, next: command.request.now + 60_000 } } };
      } else { assert.fail(`Unexpected background host effect ${command.type}`); }
      child.stdin.write(JSON.stringify({ version: 1, id: frame.id, command: { type: "host_reply", call_id: frame.event.call_id, result } } satisfies RuntimeRequest) + "\n");
    }
  });
  const status = async (id: number) => {
    const reply = gate(); statuses.set(id, reply);
    child.stdin.write(JSON.stringify({ version: 1, id, command: { type: "job_status" } } satisfies RuntimeRequest) + "\n");
    await reply.promise; statuses.delete(id);
    const frame = frames.findLast(frame => frame.id === id && frame.event.type === "job_status");
    assert.ok(frame?.event.type === "job_status"); return frame.event.status;
  };
  try {
    child.stdin.write(JSON.stringify({ version: 1, id: 1, command: { type: "configure_coordinator", bootstrap: { node: null,
      settings: { model: DEFAULT_MODEL, instructions: "", context_repositories: [], sources: [] } } } }) + "\n");
    await Promise.all([done.promise, delivered.promise]);
    assert.equal(f.requests.length, 1); assert.ok(object(f.requests[0]?.body));
    assert.deepEqual(f.requests[0].body.agent, { conversation_id: ROOT_CONVERSATION_ID.toString(), entry_id: entry.id.toString(), installation_id: first });
    assert.equal(frames.some((frame) => ["host_call", "answer", "input_accepted"].includes(frame.event.type)), false,
      "Notification recovery must not ask a model, admit input or allocate a Rex worker");
    const waiting = await status(3);
    assert.deepEqual(waiting.errors, [], "Restored work must wait for its transport without recording a failed attempt");
    assert.ok(waiting.pending > 0, "The same admitted background work must remain owned while notification delivery continues");
    if (bind) {
      child.stdin.write(JSON.stringify({ version: 1, id: 2, command: { type: "run_background", settings: {
        poll_interval_seconds: 60, sources: false, jobs: null } } } satisfies RuntimeRequest) + "\n");
      let current = await status(4);
      for (let id = 5; current.pending > 0; id += 1) current = await status(id);
      assert.deepEqual(current.errors, []);
      assert.equal(embeddings.filter(text => text.includes("Retained source evidence")).length, 1,
        "The original history task must index its retained evidence once after binding");
    }
    child.off("close", abort); child.stdin.end(); assert.deepEqual(await closed, { code: 0, signal: null });
    await f.reopen(); app = f.current.value;
    const recovered = await app.session.getTask(original.record.id, BACKGROUND_CONTEXT); assert.ok(recovered);
    if (bind) {
      assert.equal(recovered.state.status, "terminal");
      if (recovered.state.status === "terminal") assert.equal(recovered.state.outcome.status, "completed");
    } else {
      assert.equal(recovered.state.status, "pending");
      if (recovered.state.status === "pending") assert.deepEqual(recovered.state.checkpoint, { phase: "execute", attempt: 0 });
    }
    assert.equal(f.requests.length, 1, "Transport binding and cleanup cannot replay the notification");
  } finally {
    t.signal.removeEventListener("abort", abort); child.off("close", abort); lines.close(); child.kill("SIGKILL"); await closed;
  }
});

test("native presentation annotations suppress unseen and already queued entries without rewriting history", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t); await f.current.value.notifications.request({ type: "register", installation_id: first, token });
  let hidden: EntryRecord | undefined;
  await f.reopen(async (session) => {
    hidden = await append(session);
    await annotateTranscript(session, await session.root(BACKGROUND_CONTEXT), [{ entry_id: hidden.id.toString(), classification: "internal_receipt" }]);
  });
  const app = f.current.value; assert.ok(hidden);
  assert.equal(await delivery(app.session, first, hidden), undefined, "Hidden committed entries must not enter the outbox during restart reconciliation");
  const queued = await append(app.session);
  await until(app.session, t.signal, async () => (await delivery(app.session, first, queued))?.state === "queued");
  await annotateTranscript(app.session, await app.session.root(BACKGROUND_CONTEXT), [{ entry_id: queued.id.toString(), classification: "maintenance_control" }]);
  app.session.resume();
  await until(app.session, t.signal, async () => (await delivery(app.session, first, queued))?.state === "superseded");
  assert.equal(f.requests.length, 0, "Queued entries must recheck authoritative visibility before the external effect");
  await annotateTranscript(app.session, await app.session.root(BACKGROUND_CONTEXT), [{ entry_id: queued.id.toString(), classification: "visible" }]);
  const fresh = await append(app.session);
  await until(app.session, t.signal, async () => (await delivery(app.session, first, fresh))?.state === "accepted");
  assert.equal(f.requests.length, 1, "Restoring an old row must not replay its alert");
});

/** An owner gate a test opens or refuses by hand. It starts closed. */
function ownerGate() {
  const waiting: { open(): void; refuse(error: Error): void }[] = [];
  let closed = true;
  const gate: OwnerGate = {
    fresh: (signal) => !closed ? Promise.resolve() : new Promise<void>((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("The wait at the gate was aborted")), { once: true });
      waiting.push({ open: resolve, refuse: reject });
    }),
  };
  return { gate, waiting, open() { closed = false; for (const waiter of waiting.splice(0)) waiter.open(); } };
}

test("a replicated owner's push waits at the owner gate after its attempt is saved, and reaches APNs once the gate opens", { timeout: 10_000 }, async (t) => {
  const owner = ownerGate(), f = await fixture(t, undefined, undefined, owner.gate), app = f.current.value;
  await app.notifications.request({ type: "register", installation_id: first, token });
  const reply = await append(app.session); app.session.resume();
  await eventually(() => owner.waiting.length === 1, "the push asks the owner gate");
  assert.equal((await delivery(app.session, first, reply))?.state, "attempting", "the attempt is saved before the gate is asked");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(f.requests.length, 0, "nothing reaches APNs while the gate is closed");
  owner.open();
  await until(app.session, t.signal, async () => (await delivery(app.session, first, reply))?.state === "accepted");
  assert.equal(f.requests.length, 1);
});

test("an attempt the owner gate turns away is saved as never sent, and a later dispatcher sends it once", { timeout: 10_000 }, async (t) => {
  const owner = ownerGate(), f = await fixture(t, undefined, undefined, owner.gate), app = f.current.value;
  await app.notifications.request({ type: "register", installation_id: first, token });
  const reply = await append(app.session); app.session.resume();
  await eventually(() => owner.waiting.length === 1, "the push asks the owner gate");
  owner.waiting[0]?.refuse(new Error("The authority's answer never came"));
  await until(app.session, t.signal, async () => (await delivery(app.session, first, reply))?.state === "queued");
  const unsent = await delivery(app.session, first, reply);
  assert.equal(unsent?.attempts, 0, "a turned-away attempt is not counted");
  assert.equal(f.requests.length, 0);
  assert.equal((await app.session.snapshot(NotificationState, BACKGROUND_CONTEXT))?.active, null, "the dispatcher ended without a result");
  owner.open();
  const next = await append(app.session);
  await until(app.session, t.signal, async () => (await delivery(app.session, first, next))?.state === "accepted" && (await delivery(app.session, first, reply))?.state === "accepted");
  assert.equal(f.requests.length, 2, "each reply reaches APNs once");
});

// Pi takes no commit from a task while its Harness closes, so the saved attempt
// outlives the wait. The next start reads it as it reads any attempt whose
// outcome it cannot know: uncertain, and never sent again.
test("a coordinator that closes while a push waits at the owner gate sends nothing, and after it reopens the attempt is uncertain and stays unsent", { timeout: 10_000 }, async (t) => {
  const owner = ownerGate(), f = await fixture(t, undefined, undefined, owner.gate);
  let app = f.current.value;
  await app.notifications.request({ type: "register", installation_id: first, token });
  const reply = await append(app.session); app.session.resume();
  await eventually(() => owner.waiting.length === 1, "the push asks the owner gate");
  await f.reopen(async () => { owner.open(); });
  app = f.current.value; app.session.resume();
  await until(app.session, t.signal, async () => (await delivery(app.session, first, reply))?.state === "uncertain");
  const next = await append(app.session);
  await until(app.session, t.signal, async () => (await delivery(app.session, first, next))?.state === "accepted");
  assert.deepEqual(f.requests.map((request) => object(request.body) && object(request.body.agent) && request.body.agent.entry_id), [next.id.toString()],
    "the reopened coordinator sends new replies and never the interrupted one");
});

/** Waits until an entry's delivery leaves the queue, and returns how it ended. */
async function settledDelivery(session: Harness, signal: AbortSignal, installation: string, entry: EntryRecord) {
  await until(session, signal, async () => !["queued", "attempting", undefined].includes((await delivery(session, installation, entry))?.state));
  return (await delivery(session, installation, entry))?.state;
}

/** HumanLayer's notice in Main for one transition key, such as `approval:<id>`, once it is written. */
async function humanLayerNotice(session: Harness, key: string): Promise<EntryRecord | undefined> {
  const root = await session.root(BACKGROUND_CONTEXT);
  const page = await root.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
  return page.items.find((entry) => UserNoticeEntry.is(entry) && entry.data.source_entry_id === `humanlayer:${key}`);
}

test("a HumanLayer notice about a task the user has open in HumanLayer holds its push, while the notice, its card and the Active Work row still go out", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t), app = f.current.value;
  await app.notifications.request({ type: "register", installation_id: first, token });
  const mock = await HumanLayerMock.start();
  const file = join(f.directory, "humanlayer-session.json");
  await writeFile(file, JSON.stringify(mock.sessionFile()), { mode: 0o600 });
  const bridge = new HumanLayerBridge(app.session, mock.handoff(file), { workosOrigin: mock.origin, retryDelayMs: () => 0, defaultHost: "desktop",
    feeds: { pollIntervalMs: 20, errorBackoffMs: () => 1, retryMs: 20, liveTimeoutMs: 2_000, fetchTimeoutMs: 2_000 } });
  t.after(async () => { bridge.close(); await mock.close(); });
  // As the coordinator wires it.
  app.notifications.useHold((entry, now) => bridge.holdsPush(entry, now));
  let snapshots = 0;
  bridge.watch(() => { snapshots += 1; });
  await bridge.start();
  await eventually(() => bridge.ready, "The shapes did not reach their first snapshot");
  app.session.resume();

  const ids: LaunchIds = { task_id: "01a00000-0000-7000-8000-0000000000f1", session_id: "01a00000-0000-7000-8000-0000000000f2",
    event_id: "01a00000-0000-7000-8000-0000000000f3" };
  const held = "01a00000-0000-7000-8000-0000000000f9", pushed = "01a00000-0000-7000-8000-0000000000fa";
  assert.equal((await bridge.launch({ project: "web-app", request: "Fix the flaky test", workflow: "freeform", host: "desktop" }, ids)).status, "launched");
  await eventually(() => bridge.activeWork().some((row) => row.source?.type === "humanlayer" && row.source.task_id === ids.task_id),
    "The task did not reach Active Work");

  // The user opens the task in HumanLayer, which stamps their own settings row.
  const ownSettings = "01a00000-0000-7000-8000-0000000000fb";
  mock.put("task_user_settings", { id: ownSettings, task_id: ids.task_id, user_id: USER_ID, organization_id: ORGANIZATION_ID, last_focused_at: String(Date.now()) });
  await eventually(() => bridge.focusedAt(ids.task_id) !== undefined, "The focus stamp did not reach the bridge");

  const before = snapshots;
  mock.put("approvals", { id: held, session_id: ids.session_id, task_id: ids.task_id, status: "pending", tool_name: "Bash",
    tool_input: { command: "npm test -- --runInBand" }, created_at: String(Date.now()) });
  mock.patch("sessions", ids.session_id, { status: "needs_approval" });
  let notice: EntryRecord | undefined;
  await eventually(async () => (notice = await humanLayerNotice(app.session, `approval:${held}`)) !== undefined, "The approval was not announced");
  assert.ok(notice !== undefined && UserNoticeEntry.is(notice));
  assert.equal(await settledDelivery(app.session, t.signal, first, notice), "held");
  assert.equal(f.requests.length, 0, "Nothing reaches APNs while the user has the task open");
  // Everything but the push still happens: the card waits on a decision, and Active Work says the task needs the user.
  const card = await bridge.ledger.get(`humanlayer:approval:${held}`);
  assert.equal(card?.action?.state, "paused");
  assert.equal(notice.data.audit_id, card?.audit_id, "The held notice still carries its card");
  const row = bridge.activeWork().find((item) => item.source?.type === "humanlayer" && item.source.task_id === ids.task_id);
  assert.equal(row?.status, "waiting_owner");
  assert.ok(row?.source?.type === "humanlayer" && row.source.pending_approval_id === held);
  assert.ok(snapshots > before, "Active Work watchers heard of the change");
  // Only HumanLayer's notices about that task wait: a reply still pushes.
  const reply = await append(app.session);
  await until(app.session, t.signal, async () => (await delivery(app.session, first, reply))?.state === "accepted");
  assert.equal(f.requests.length, 1);

  // The user switched away a minute ago, and another member now has the task open: neither holds the next push.
  const switchedAway = Date.now() - FOCUS_HOLD_MS - 1_000;
  mock.patch("task_user_settings", ownSettings, { last_focused_at: String(switchedAway) });
  mock.put("task_user_settings", { id: "01a00000-0000-7000-8000-0000000000fc", task_id: ids.task_id, user_id: OTHER_USER_ID, organization_id: ORGANIZATION_ID,
    last_focused_at: String(Date.now()) });
  await eventually(() => bridge.focusedAt(ids.task_id) === switchedAway, "The older focus stamp did not reach the bridge");
  mock.put("approvals", { id: pushed, session_id: ids.session_id, task_id: ids.task_id, status: "pending", tool_name: "Bash",
    tool_input: { command: "git push origin HEAD" }, created_at: String(Date.now()) });
  let later: EntryRecord | undefined;
  await eventually(async () => (later = await humanLayerNotice(app.session, `approval:${pushed}`)) !== undefined, "The second approval was not announced");
  assert.ok(later !== undefined);
  assert.equal(await settledDelivery(app.session, t.signal, first, later), "accepted");
  assert.equal(f.requests.length, 2);
  const sent = f.requests[1];
  assert.ok(sent !== undefined && object(sent.body) && object(sent.body.agent) && object(sent.body.aps) && object(sent.body.aps.alert));
  assert.equal(sent.body.agent.entry_id, later.id.toString());
  assert.match(String(sent.body.aps.alert.body), /git push origin HEAD/);
  assert.equal((await delivery(app.session, first, notice))?.state, "held", "A held push is never sent later");
  bridge.close();
  // Reopening the coordinator never re-queues or re-sends a held push.
  await f.reopen();
  const reopened = f.current.value;
  reopened.session.resume();
  const afterReopen = await append(reopened.session);
  assert.equal(await settledDelivery(reopened.session, t.signal, first, afterReopen), "accepted");
  assert.equal((await delivery(reopened.session, first, notice))?.state, "held");
  assert.equal(f.requests.length, 3);
});

test("startup waits for task_user_settings before announcing a pending approval so an open task is held from the first snapshot", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t), app = f.current.value;
  await app.notifications.request({ type: "register", installation_id: first, token });
  const mock = await HumanLayerMock.start();
  const file = join(f.directory, "humanlayer-session.json");
  await writeFile(file, JSON.stringify(mock.sessionFile()), { mode: 0o600 });
  const taskId = "01a00000-0000-7000-8000-0000000001a1", sessionId = "01a00000-0000-7000-8000-0000000001a2";
  const approvalId = "01a00000-0000-7000-8000-0000000001a9";
  const now = String(Date.now());
  mock.put("tasks", { id: taskId, name: "Startup race check", slug: "startup-race-check", project_id: "01a00000-0000-7000-8000-00000000000a",
    workflow_type: "freeform", archived: false, is_draft: false, resource_owner_user_id: USER_ID, slack_notifications_muted: true, created_at: now, updated_at: now });
  mock.put("sessions", { id: sessionId, task_id: taskId, host_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "needs_approval", title: null,
    permissions_mode: "accept_edits", error_message: null, archived: false, num_events: 2, created_at: now, updated_at: now });
  mock.put("approvals", { id: approvalId, session_id: sessionId, task_id: taskId, status: "pending", tool_name: "Bash",
    tool_input: { command: "echo startup" }, created_at: now });
  mock.put("task_user_settings", { id: "01a00000-0000-7000-8000-0000000001ab", task_id: taskId, user_id: USER_ID, organization_id: ORGANIZATION_ID,
    last_focused_at: now });
  let releaseSettings!: () => void;
  mock.shapeGates.set("task_user_settings", new Promise<void>((resolve) => { releaseSettings = resolve; }));

  const bridge = new HumanLayerBridge(app.session, mock.handoff(file), { workosOrigin: mock.origin, retryDelayMs: () => 0, defaultHost: "desktop",
    feeds: { pollIntervalMs: 20, errorBackoffMs: () => 1, retryMs: 20, liveTimeoutMs: 2_000, fetchTimeoutMs: 2_000 } });
  t.after(async () => { releaseSettings(); bridge.close(); await mock.close(); });
  app.notifications.useHold((entry, clock) => bridge.holdsPush(entry, clock));
  await bridge.start();
  app.session.resume();
  await eventually(() => bridge.ready && mock.shapeRequests("/v2/approvals").length > 0 && mock.shapeRequests("/v2/artifacts/metadata").length > 0,
    "The other shapes did not seed while task_user_settings was gated");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(await humanLayerNotice(app.session, `approval:${approvalId}`), undefined, "Announcements wait until task_user_settings has seeded");
  assert.equal(f.requests.length, 0);

  releaseSettings();
  let notice: EntryRecord | undefined;
  await eventually(async () => (notice = await humanLayerNotice(app.session, `approval:${approvalId}`)) !== undefined, "The approval did not announce after settings seeded");
  assert.ok(notice !== undefined);
  assert.equal(await settledDelivery(app.session, t.signal, first, notice), "held");
  assert.equal(f.requests.length, 0);
  bridge.close();
});

test("push hold boundaries, proposal exclusion, deleted focus rows, and failing-open hold callback", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t), app = f.current.value;
  await app.notifications.request({ type: "register", installation_id: first, token });
  const mock = await HumanLayerMock.start();
  const file = join(f.directory, "humanlayer-session.json");
  await writeFile(file, JSON.stringify(mock.sessionFile()), { mode: 0o600 });
  const bridge = new HumanLayerBridge(app.session, mock.handoff(file), { workosOrigin: mock.origin, retryDelayMs: () => 0, defaultHost: "desktop",
    feeds: { pollIntervalMs: 20, errorBackoffMs: () => 1, retryMs: 20, liveTimeoutMs: 2_000, fetchTimeoutMs: 2_000 } });
  t.after(async () => { bridge.close(); await mock.close(); });
  app.notifications.useHold((entry, clock) => bridge.holdsPush(entry, clock));
  await bridge.start();
  await eventually(() => bridge.ready, "The shapes did not reach their first snapshot");
  app.session.resume();

  const ids: LaunchIds = { task_id: "01a00000-0000-7000-8000-0000000001b1", session_id: "01a00000-0000-7000-8000-0000000001b2",
    event_id: "01a00000-0000-7000-8000-0000000001b3" };
  assert.equal((await bridge.launch({ project: "web-app", request: "Edge checks", workflow: "freeform", host: "desktop" }, ids)).status, "launched");
  await eventually(() => bridge.activeWork().some((row) => row.source?.type === "humanlayer" && row.source.task_id === ids.task_id), "Task did not reach Active Work");

  // Omitted and null last_focused_at both read as unfocused.
  const rowId = "01a00000-0000-7000-8000-0000000001bb";
  mock.put("task_user_settings", { id: rowId, task_id: ids.task_id, user_id: USER_ID, organization_id: ORGANIZATION_ID });
  const stamp = Date.now();
  mock.patch("task_user_settings", rowId, { last_focused_at: String(stamp) });
  await eventually(() => bridge.focusedAt(ids.task_id) === stamp, "Initial focus stamp did not arrive");

  // Non-approval HumanLayer notice (session_failed) is held while focused.
  mock.patch("sessions", ids.session_id, { status: "failed", error_message: "oom", updated_at: String(Date.now() + 1_000) });
  let failedNotice: EntryRecord | undefined;
  await eventually(async () => (failedNotice = await humanLayerNotice(app.session, `session:${ids.session_id}:failed:1`)) !== undefined, "Failure was not announced");
  assert.ok(failedNotice !== undefined);
  assert.equal(await settledDelivery(app.session, t.signal, first, failedNotice), "held");
  assert.equal(f.requests.length, 0);

  // Exact window boundaries and future-skewed broken-clock guard.
  assert.equal(bridge.holdsPush(failedNotice, stamp + FOCUS_HOLD_MS - 1), true);
  assert.equal(bridge.holdsPush(failedNotice, stamp + FOCUS_HOLD_MS), false);
  assert.equal(bridge.holdsPush(failedNotice, stamp - FOCUS_HOLD_MS + 1), true);
  assert.equal(bridge.holdsPush(failedNotice, stamp - FOCUS_HOLD_MS), false);

  // Proposal confirmation notices from Beep Boop are not held even while the task is focused.
  const proposalEntry = await app.session.commit((tx) => tx.appendEntry(UserNoticeEntry, ROOT_CONVERSATION_ID, {
    data: { task_id: null, source_conversation_id: "humanlayer", source_entry_id: "humanlayer:proposal:aud_0123456789abcdef0123456789abcdef",
      text: "Confirm merge: example/web-app#1",
      notice_details: { source_conversation_id: "humanlayer", source_entry_id: "humanlayer:proposal:aud_0123456789abcdef0123456789abcdef",
        sources: [{ provider: "humanlayer", account: "humanlayer.example.invalid", thread_id: ids.task_id, title: "Edge checks" }] } },
  }), BACKGROUND_CONTEXT);
  assert.equal(bridge.holdsPush(proposalEntry, stamp), false);
  assert.equal(await settledDelivery(app.session, t.signal, first, proposalEntry), "accepted");
  assert.equal(f.requests.length, 1);

  // Nulling or deleting the settings row stops holding.
  mock.patch("task_user_settings", rowId, { last_focused_at: null });
  await eventually(() => bridge.focusedAt(ids.task_id) === undefined, "Null focus stamp did not clear");
  assert.equal(bridge.holdsPush(failedNotice, stamp), false);
  mock.patch("task_user_settings", rowId, { last_focused_at: String(stamp) });
  await eventually(() => bridge.focusedAt(ids.task_id) === stamp, "Re-stamped focus did not arrive");
  mock.remove("task_user_settings", rowId);
  await eventually(() => bridge.focusedAt(ids.task_id) === undefined, "Deleted settings row did not clear focus");
  assert.equal(bridge.holdsPush(failedNotice, stamp), false);

  // A push hold that throws fails open so the push still goes out.
  app.notifications.useHold(() => { throw new Error("Simulated hold failure"); });
  const reply = await append(app.session);
  assert.equal(await settledDelivery(app.session, t.signal, first, reply), "accepted");
  assert.equal(f.requests.length, 2);
  bridge.close();
});
