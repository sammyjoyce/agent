import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { OwnerGate } from "../src/failover/owner-gate.js";
import { HumanLayerBridge } from "../src/humanlayer/bridge.js";
import { ProjectsReply } from "../src/humanlayer/rows.js";
import { HumanLayerError, HumanLayerRpc, RPC_RETRIES } from "../src/humanlayer/rpc.js";
import { HumanLayerSession } from "../src/humanlayer/session.js";
import { HumanLayerMock, PROJECTS } from "./humanlayer-mock.js";

const LIST = "/rpc/api/v1/projects/v2/list";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "agent-humanlayer-rpc-"));
  const mock = await HumanLayerMock.start();
  const file = join(directory, "config", "humanlayer-session.json");
  await mkdir(join(directory, "config"), { mode: 0o700 });
  const saved = mock.sessionFile();
  await writeFile(file, JSON.stringify(saved), { mode: 0o600 });
  const handoff = mock.handoff(file);
  const session = new HumanLayerSession(handoff.section, file);
  t.after(async () => { await mock.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, mock, handoff, session, saved,
    rpc: (gate?: OwnerGate) => new HumanLayerRpc(mock.origin, session, { gate, retryDelayMs: () => 0 }) };
}
const kind = (expected: HumanLayerError["kind"]) => (error: unknown) => error instanceof HumanLayerError && error.kind === expected;

test("a call leaves this host only after the owner gate answers, and not at all when the gate refuses", async (t) => {
  const { mock, rpc, saved } = await fixture(t);
  let open = () => {};
  const asked: AbortSignal[] = [];
  const gate: OwnerGate = { fresh: (signal) => { if (signal !== undefined) asked.push(signal); return new Promise((resolve) => { open = resolve; }); } };
  const call = rpc(gate).call("projects.v2.list", { archived: false }, ProjectsReply, AbortSignal.timeout(5_000));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(mock.requests.length, 0, "Nothing is sent while ownership is unconfirmed");
  assert.equal(asked.length, 1);
  open();
  const reply = await call;
  assert.deepEqual(reply.projects.map((project) => project.name), ["web-app", "workspace", "chat-bot", "retired"]);
  assert.equal(mock.called(LIST).length, 1);
  assert.equal(mock.called(LIST)[0]?.authorization, `Bearer ${saved.access_token}`);
  assert.deepEqual(mock.called(LIST)[0]?.body, { archived: false });

  const fenced: OwnerGate = { fresh: () => Promise.reject(new Error("fenced")) };
  await assert.rejects(rpc(fenced).call("projects.v2.list", {}, ProjectsReply, AbortSignal.timeout(5_000)), /fenced/);
  assert.equal(mock.called(LIST).length, 1, "A refused gate sends nothing");
});

test("network failures, 429 and 5xx are retried three times, other refusals are not", async (t) => {
  const { mock, rpc } = await fixture(t);
  const unavailable = { status: 503, body: { defined: false, code: "SERVICE_UNAVAILABLE", status: 503, message: "Unavailable" } };
  mock.queued.set(LIST, [unavailable, { status: 429, body: undefined }]);
  await rpc().call("projects.v2.list", {}, ProjectsReply, AbortSignal.timeout(5_000));
  assert.equal(mock.called(LIST).length, 3);

  mock.queued.set(LIST, Array.from({ length: RPC_RETRIES + 1 }, () => unavailable));
  await assert.rejects(rpc().call("projects.v2.list", {}, ProjectsReply, AbortSignal.timeout(5_000)), kind("unreachable"));
  assert.equal(mock.called(LIST).length, 3 + RPC_RETRIES + 1);

  mock.queued.set(LIST, [{ status: 400, body: { defined: true, code: "INPUT_VALIDATION_FAILED", status: 400, message: "Invalid input" } }]);
  await assert.rejects(rpc().call("projects.v2.list", {}, ProjectsReply, AbortSignal.timeout(5_000)),
    (error: unknown) => kind("refused")(error) && (error as HumanLayerError).code === "INPUT_VALIDATION_FAILED");
  assert.equal(mock.called(LIST).length, 3 + RPC_RETRIES + 2, "A refusal is final");

  const closed = new HumanLayerRpc("http://127.0.0.1:9", { accessToken: async () => ({ token: "invented", user_id: "u", organization_id: "o" }),
    refreshNow: async () => {} }, { retryDelayMs: () => 0, timeoutMs: 2_000 });
  await assert.rejects(closed.call("projects.v2.list", {}, ProjectsReply, AbortSignal.timeout(10_000)), kind("unreachable"));
});

test("a 401 refreshes the sign-in once and retries; a second 401 is auth_expired", async (t) => {
  const { mock, rpc, saved } = await fixture(t);
  mock.accessTokens.delete(saved.access_token);
  await rpc().call("projects.v2.list", {}, ProjectsReply, AbortSignal.timeout(5_000));
  assert.equal(mock.called("/rpc/api/v1/auth/token/refresh").length, 1);
  assert.deepEqual(mock.called(LIST).map((request) => request.authorization === `Bearer ${saved.access_token}`), [true, false]);

  mock.queued.set(LIST, [{ status: 401, body: undefined }, { status: 401, body: undefined }]);
  await assert.rejects(rpc().call("projects.v2.list", {}, ProjectsReply, AbortSignal.timeout(5_000)), kind("auth_expired"));
});

test("a reply that fails its schema is contract_mismatch, and the bridge's health says so", async (t) => {
  const { directory, mock, rpc, handoff } = await fixture(t);
  mock.projects = [{ id: "01a00000-0000-7000-8000-00000000000a", name: "web-app", archived: false }];
  await assert.rejects(rpc().call("projects.v2.list", {}, ProjectsReply, AbortSignal.timeout(5_000)),
    (error: unknown) => kind("contract_mismatch")(error) && /projects\.v2\.list/.test((error as Error).message) && /repositories/.test((error as Error).message));

  const session = await Harness.open(await SqliteStorage.open(await openNodeSqliteDatabase(join(directory, "session.sqlite"))),
    { models: createModels(), registry: createRegistry(), identity: { attribution: null } }, BACKGROUND_CONTEXT);
  t.after(() => session.close(BACKGROUND_CONTEXT));
  const bridge = new HumanLayerBridge(session, handoff, { retryDelayMs: () => 0, defaultHost: "desktop" });
  t.after(() => bridge.close());
  await assert.rejects(bridge.launch({ project: "web-app", request: "Fix a typo", workflow: "freeform", host: "desktop" },
    { task_id: "01a00000-0000-7000-8000-0000000000f1", session_id: "01a00000-0000-7000-8000-0000000000f2", event_id: "01a00000-0000-7000-8000-0000000000f3" }),
  kind("contract_mismatch"));
  assert.equal(bridge.health().state, "contract_mismatch");
  assert.equal(mock.called("/rpc/api/v1/tasks/v2/create").length, 0, "Nothing is created from a reply Beep Boop cannot read");
  mock.projects = PROJECTS;
  await bridge.status(undefined);
  assert.equal(bridge.health().state, "ok", "The next readable reply clears it");
});
