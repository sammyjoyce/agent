import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { RuntimeRequest } from "../src/generated/RuntimeRequest.js";
import { HumanLayerBridge } from "../src/humanlayer/bridge.js";
import { HumanLayerError } from "../src/humanlayer/rpc.js";
import { HumanLayerSession, REFRESH_RETRIES, refreshDue } from "../src/humanlayer/session.js";
import { DEFAULT_MODEL } from "../src/models.js";
import { validEvent } from "../src/protocol.js";
import { UserNoticeEntry } from "../src/transcript.js";
import { CLIENT_ID, HumanLayerMock, ORGANIZATION_ID, USER_CODE, USER_ID } from "./humanlayer-mock.js";
import { until } from "./fixtures/until.js";

const REFRESH = "/rpc/api/v1/auth/token/refresh";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "agent-humanlayer-session-"));
  const mock = await HumanLayerMock.start();
  const file = join(directory, "config", "humanlayer-session.json");
  t.after(async () => { await mock.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, mock, file, handoff: mock.handoff(file) };
}
async function save(file: string, value: unknown): Promise<void> {
  await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(value), { mode: 0o600 });
}
async function harness(t: TestContext, directory: string): Promise<Harness> {
  const opened = await Harness.open(await SqliteStorage.open(await openNodeSqliteDatabase(join(directory, "session.sqlite"))),
    { models: createModels(), registry: createRegistry(), identity: { attribution: null } }, BACKGROUND_CONTEXT);
  t.after(() => opened.close(BACKGROUND_CONTEXT));
  return opened;
}
async function mainNotices(session: Harness): Promise<string[]> {
  const root = await session.root(BACKGROUND_CONTEXT);
  const page = await root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
  return page.items.flatMap((entry) => UserNoticeEntry.is(entry) && typeof entry.data.text === "string" ? [entry.data.text] : []);
}

test("a token is refreshed once inside its refresh window, at most five minutes before expiry, and the rotated sign-in stays private", async (t) => {
  const { mock, file, handoff } = await fixture(t);
  const hour = 3_600_000, now = Date.now();
  // An hour-long token four minutes from expiry is due; six minutes from expiry it is not.
  const fresh = mock.sessionFile({ obtainedAt: now - hour + 6 * 60_000, expiresAt: now + 6 * 60_000 });
  assert.equal(refreshDue(fresh, now), false);
  await save(file, fresh);
  const session = new HumanLayerSession(handoff.section, file);
  assert.equal((await session.accessToken(AbortSignal.timeout(5_000))).token, fresh.access_token);
  assert.equal(mock.called(REFRESH).length, 0);

  const due = mock.sessionFile({ obtainedAt: now - hour + 4 * 60_000, expiresAt: now + 4 * 60_000 });
  assert.equal(refreshDue(due, now), true);
  await save(file, due);
  const [first, second] = await Promise.all([session.accessToken(AbortSignal.timeout(5_000)), session.accessToken(AbortSignal.timeout(5_000))]);
  assert.equal(mock.called(REFRESH).length, 1, "Concurrent callers share one refresh, since WorkOS rotates the refresh token");
  assert.equal(mock.called(REFRESH)[0]?.body.refreshToken, due.refresh_token);
  assert.equal(first.token, second.token);
  assert.notEqual(first.token, due.access_token);
  assert.deepEqual({ user_id: first.user_id, organization_id: first.organization_id }, { user_id: USER_ID, organization_id: ORGANIZATION_ID });
  const saved = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  assert.equal(saved.access_token, first.token);
  assert.notEqual(saved.refresh_token, due.refresh_token);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  // A five-minute WorkOS token refreshes 25 seconds early, not on every call.
  assert.equal(refreshDue({ ...fresh, obtained_at: now - 200_000, expires_at: now + 100_000 }, now), false);
  assert.equal(refreshDue({ ...fresh, obtained_at: now - 280_000, expires_at: now + 20_000 }, now), true);
});

test("an expired token whose refresh is refused every time is auth_expired, and the bridge reports it", async (t) => {
  const { directory, mock, file, handoff } = await fixture(t);
  const now = Date.now();
  await save(file, mock.sessionFile({ obtainedAt: now - 301_000, expiresAt: now - 1_000 }));
  mock.refreshRefused = true;
  const session = new HumanLayerSession(handoff.section, file, { retryDelayMs: () => 0 });
  await assert.rejects(session.accessToken(AbortSignal.timeout(5_000)),
    (error: unknown) => error instanceof HumanLayerError && error.kind === "auth_expired");
  assert.equal(mock.called(REFRESH).length, 1 + REFRESH_RETRIES, "A refusal counts only once it repeats");

  const bridge = new HumanLayerBridge(await harness(t, directory), handoff, { workosOrigin: mock.origin, retryDelayMs: () => 0 });
  t.after(() => bridge.close());
  await assert.rejects(bridge.status(undefined), (error: unknown) => error instanceof HumanLayerError && error.kind === "auth_expired");
  assert.equal(bridge.health().state, "auth_expired");
  assert.equal(mock.called("/rpc/api/v1/sync/v2/tasks").length, 0, "No API call leaves without a token");
});

test("a refresh HumanLayer refuses while WorkOS is failing is retried before the sign-in counts as spent", async (t) => {
  const { mock, file, handoff } = await fixture(t);
  const now = Date.now(), due = mock.sessionFile({ obtainedAt: now - 280_000, expiresAt: now + 20_000 });
  await save(file, due);
  // auth.token.refresh answers a WorkOS outage with this same 400.
  const refused = { status: 400, body: { defined: true, code: "BAD_REQUEST", status: 400, message: "Bad Request", data: { message: "Failed to refresh token" } } };
  mock.queued.set(REFRESH, [refused, refused]);
  const session = new HumanLayerSession(handoff.section, file, { retryDelayMs: () => 0 });
  const credentials = await session.accessToken(AbortSignal.timeout(5_000));
  assert.notEqual(credentials.token, due.access_token, "The third attempt refreshes");
  assert.equal(mock.called(REFRESH).length, 3);
  assert.equal(JSON.parse(await readFile(file, "utf8")).access_token, credentials.token);
});

test("while every refresh fails, the stored token is used until it expires, and no sign-in is asked for", async (t) => {
  const { directory, mock, file, handoff } = await fixture(t);
  const now = Date.now(), due = mock.sessionFile({ obtainedAt: now - 280_000, expiresAt: now + 20_000 });
  await save(file, due);
  mock.refreshRefused = true;
  const bridge = new HumanLayerBridge(await harness(t, directory), handoff, { workosOrigin: mock.origin, retryDelayMs: () => 0 });
  t.after(() => bridge.close());
  assert.deepEqual(await bridge.status(undefined), { status: "found", tasks: [] });
  assert.equal(mock.called("/rpc/api/v1/sync/v2/tasks")[0]?.authorization, `Bearer ${due.access_token}`);
  assert.equal(mock.called(REFRESH).length, 1 + REFRESH_RETRIES);
  assert.equal(bridge.health().state, "ok");
  assert.equal(mock.called("/user_management/authorize/device").length, 0, "No sign-in is asked for while the token still works");
});

test("a sign-in file others can read, or one another server issued, is not used", async (t) => {
  const { mock, file, handoff } = await fixture(t);
  const session = new HumanLayerSession(handoff.section, file);
  assert.equal(await session.identity(), undefined, "No file is no sign-in");
  await save(file, { ...mock.sessionFile(), api_origin: "https://other.example.invalid" });
  assert.equal(await session.identity(), undefined);
  await save(file, mock.sessionFile());
  assert.deepEqual(await session.identity(), { user_id: USER_ID, organization_id: ORGANIZATION_ID });
  await chmod(file, 0o640);
  await assert.rejects(session.identity(), (error: unknown) => error instanceof HumanLayerError && error.kind === "auth_expired" && /owner/.test(error.message));
});

test("with no sign-in the bridge posts one notice in Main with the URL and code, and confirming it writes a private session file", async (t) => {
  const { directory, mock, file, handoff } = await fixture(t);
  mock.pendingPolls = 2;
  const session = await harness(t, directory);
  const bridge = new HumanLayerBridge(session, handoff, { workosOrigin: mock.origin, retryDelayMs: () => 0 });
  t.after(() => bridge.close());
  await bridge.start();
  const waiting = bridge.health();
  assert.equal(waiting.state, "auth_expired");
  assert.equal(waiting.sign_in?.code, USER_CODE);
  assert.equal(mock.called("/user_management/authorize/device")[0]?.body.client_id, CLIENT_ID);
  // A second request for the same sign-in, such as a tool call meanwhile, posts nothing new.
  assert.equal((await bridge.signIn())?.code, USER_CODE);
  assert.equal(mock.called("/user_management/authorize/device").length, 1);

  await until(async () => (await stat(file).catch(() => undefined)) !== undefined && bridge.health().state === "ok",
    "Confirming the code writes the session file and clears the health");
  const notices = await mainNotices(session);
  const asked = notices.filter((text) => text.includes("needs a sign-in"));
  assert.equal(asked.length, 1, JSON.stringify(notices));
  assert.match(asked[0] ?? "", new RegExp(`https://auth\\.example\\.invalid/activate\\?user_code=${USER_CODE}`));
  assert.match(asked[0] ?? "", new RegExp(USER_CODE));
  await until(async () => (await mainNotices(session)).some((text) => text.includes("signed in to HumanLayer")), "Main says the sign-in finished");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const saved = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  assert.deepEqual([saved.user_id, saved.organization_id, saved.api_origin, saved.workos_client_id], [USER_ID, ORGANIZATION_ID, mock.origin, CLIENT_ID]);
  const polls = mock.called("/user_management/authenticate");
  assert.equal(polls.length, 3);
  assert.equal(polls[0]?.body.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
  assert.equal(mock.called("/rpc/api/v1/auth/user/organizations/list").length, 1);
  assert.equal(mock.called(REFRESH).length, 0, "A token already scoped to the active organization is kept");

  // Signed in, the bridge reads HumanLayer with the saved token: on the call, or from the shapes it now follows.
  const report = await bridge.status(undefined);
  assert.deepEqual(report, { status: "found", tasks: [] });
  const reads = mock.requests.filter((request) => request.path === "/rpc/api/v1/sync/v2/tasks" || request.path.startsWith("/v2/tasks?"));
  assert.ok(reads.length > 0);
  assert.ok(reads.every((request) => request.authorization === `Bearer ${String(saved.access_token)}`));
  const root = await session.root(BACKGROUND_CONTEXT);
  assert.equal(root.id, ROOT_CONVERSATION_ID);
});

test("an account with one organization and no active one is scoped to it, and several without an active one ask the user to choose", async (t) => {
  const { directory, mock, file, handoff } = await fixture(t);
  mock.pendingPolls = 0; mock.activeOrganizationId = null;
  const session = new HumanLayerSession(handoff.section, file, { workosOrigin: mock.origin });
  await (await session.beginDeviceSignIn(AbortSignal.timeout(5_000))).completed;
  assert.equal(mock.called(REFRESH).length, 1);
  assert.equal(mock.called(REFRESH)[0]?.body.organizationId, ORGANIZATION_ID);
  assert.deepEqual(await session.identity(), { user_id: USER_ID, organization_id: ORGANIZATION_ID });

  await rm(file);
  mock.organizations = [...mock.organizations, { organizationId: "org_01EXAMPLESECOND", organizationName: "Second" }];
  const other = new HumanLayerSession(handoff.section, join(directory, "second.json"), { workosOrigin: mock.origin });
  await assert.rejects((await other.beginDeviceSignIn(AbortSignal.timeout(5_000))).completed,
    (error: unknown) => error instanceof HumanLayerError && error.kind === "auth_expired" && /several organizations/.test(error.message));
  assert.equal(await other.identity(), undefined);
});

/** Runs the real runtime as Rust starts it, with only WorkOS's origin redirected to the mock, until it is configured and `settled` holds. */
async function coordinator(t: TestContext, directory: string, mock: HumanLayerMock, env: Record<string, string>, settled: () => Promise<boolean>) {
  const preload = join(directory, "local-workos.mjs");
  await writeFile(preload, `const original = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return original(url.startsWith("https://api.workos.com/") ? process.env.AGENT_TEST_WORKOS_ORIGIN + url.slice(22) : input, init);
};
`, { mode: 0o600 });
  const state = join(directory, "state");
  await mkdir(state, { mode: 0o700 });
  const inherited = { ...process.env };
  delete inherited.AGENT_PROFILE; delete inherited.AGENT_HUMANLAYER_CONFIG;
  const child = spawn(process.execPath, ["--no-warnings", "--import", preload, fileURLToPath(new URL("../src/bridge.js", import.meta.url)), state],
    { stdio: ["pipe", "pipe", "pipe"], env: { ...inherited, OPENAI_API_KEY: "", ...env, AGENT_TEST_WORKOS_ORIGIN: mock.origin } });
  const closed = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
  let configured = false, errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const frame: unknown = JSON.parse(line);
    assert.ok(validEvent(frame));
    if (frame.id === 1 && frame.event.type === "done") configured = true;
  });
  t.after(() => { child.kill("SIGKILL"); });
  child.stdin.write(JSON.stringify({ version: 1, id: 1, command: { type: "configure_coordinator", bootstrap: { node: null,
    settings: { model: DEFAULT_MODEL, instructions: "", context_repositories: [], sources: [] } } } } satisfies RuntimeRequest) + "\n");
  await until(async () => configured && await settled(), "The coordinator did not settle: " + errors, 10_000);
  child.stdin.end();
  assert.equal(await closed, 0, errors);
  return harness(t, state);
}

test("a coordinator Rust starts as assistant posts the sign-in in Main and saves the confirmed session; a full one never reaches HumanLayer", async (t) => {
  const { directory, mock, file, handoff } = await fixture(t);
  mock.pendingPolls = 0;
  const session = await coordinator(t, directory, mock, { AGENT_PROFILE: "assistant", AGENT_HUMANLAYER_CONFIG: JSON.stringify(handoff) },
    async () => (await stat(file).catch(() => undefined)) !== undefined);
  assert.equal(mock.called("/user_management/authorize/device")[0]?.body.client_id, CLIENT_ID);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const notices = await mainNotices(session);
  assert.equal(notices.filter((text) => text.includes(USER_CODE)).length, 1, JSON.stringify(notices));

  const full = await fixture(t);
  await coordinator(t, full.directory, full.mock, { AGENT_HUMANLAYER_CONFIG: JSON.stringify(full.handoff) },
    async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return true; });
  assert.deepEqual(full.mock.requests, [], "Without the assistant profile the section is ignored");
  assert.equal(await stat(full.file).catch(() => undefined), undefined);
});
