import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { OwnerGate } from "../src/failover/owner-gate.js";
import { HumanLayerRpc } from "../src/humanlayer/rpc.js";
import { TaskRows } from "../src/humanlayer/rows.js";
import { HumanLayerSession } from "../src/humanlayer/session.js";
import { DEGRADE_AFTER_ERRORS, RECOVER_AFTER_PROBES, ShapeFeed, type ShapeChange, type ShapeName, type ShapeRow } from "../src/humanlayer/shapes.js";
import { HumanLayerMock, USER_ID } from "./humanlayer-mock.js";

const TASK_A = "01a00000-0000-7000-8000-0000000000a1", TASK_B = "01a00000-0000-7000-8000-0000000000b1", TASK_C = "01a00000-0000-7000-8000-0000000000c1";
const POLL_MS = 20;

function task(id: string, name: string, rest: Record<string, unknown> = {}) {
  return { id, name, slug: `${name}-${id.slice(-4)}`, project_id: null, workspace_id: id, workflow_type: "freeform", archived: false, is_draft: false,
    resource_owner_user_id: USER_ID, slack_notifications_muted: true, organization_id: "01a00000-0000-7000-8000-000000000001",
    created_at: "1800000000000", updated_at: "1800000000000", ...rest };
}

async function fixture(t: TestContext, options: { gate?: OwnerGate } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "agent-humanlayer-shapes-"));
  const mock = await HumanLayerMock.start();
  const file = join(directory, "config", "humanlayer-session.json");
  await mkdir(join(directory, "config"), { mode: 0o700 });
  await writeFile(file, JSON.stringify(mock.sessionFile()), { mode: 0o600 });
  const handoff = mock.handoff(file);
  const session = new HumanLayerSession(handoff.section, file, { workosOrigin: mock.origin, retryDelayMs: () => 0 });
  const rpc = new HumanLayerRpc(handoff.section.api_origin, session, { retryDelayMs: () => 0, gate: options.gate });
  const closing = new AbortController();
  const feed = <N extends ShapeName>(name: N) => new ShapeFeed(name, { syncOrigin: handoff.section.sync_origin, credentials: session, rpc, owner: () => USER_ID,
    pollIntervalMs: POLL_MS, errorBackoffMs: () => 1, retryMs: 10, liveTimeoutMs: 2_000, fetchTimeoutMs: 2_000 });
  t.after(async () => { closing.abort(); await mock.close(); await rm(directory, { recursive: true, force: true }); });
  return { mock, feed, rpc, signal: closing.signal };
}

/** Calls `next()` until `done` holds, gathering every change on the way. */
async function until<N extends ShapeName>(feed: ShapeFeed<N>, signal: AbortSignal, done: (changes: ShapeChange<ShapeRow<N>>[]) => boolean, message: string) {
  const changes: ShapeChange<ShapeRow<N>>[] = [];
  for (let attempt = 0; attempt < 200; attempt += 1) {
    changes.push(...await feed.next(signal));
    if (done(changes)) return changes;
  }
  assert.fail(`${message}: ${JSON.stringify(changes)}`);
}

test("a feed reads Electric's snapshot with its text values typed, then each live change, an update carrying only what changed", async (t) => {
  const { mock, feed, signal } = await fixture(t);
  mock.put("tasks", task(TASK_A, "Fix the README"));
  mock.put("tasks", task(TASK_B, "Add a health check", { workflow_type: "outline_only" }));
  const tasks = feed("tasks");
  const snapshot = await until(tasks, signal, () => tasks.seeded, "The snapshot did not finish");
  assert.deepEqual(snapshot.map((change) => [change.type, change.key]).sort(), [["insert", TASK_A], ["insert", TASK_B]]);
  const row = tasks.current.get(TASK_A);
  assert.equal(row?.archived, false, "Electric's `false` is a boolean");
  assert.equal(row?.slack_notifications_muted, true);
  assert.equal(row?.created_at, "1800000000000", "An int8 stays a decimal string, as the sync procedures send it");
  assert.deepEqual(tasks.health(), { state: "ok" });

  mock.patch("tasks", TASK_A, { name: "Fix the README typo", updated_at: "1800000000500" });
  const [changed] = await until(tasks, signal, (changes) => changes.length > 0, "The live update did not arrive");
  assert.equal(changed?.type, "update");
  assert.equal(changed?.value.name, "Fix the README typo");
  assert.equal(changed?.value.workflow_type, "freeform", "Columns the update did not carry are kept");
  assert.equal(changed?.previous?.name, "Fix the README");
  const live = mock.shapeRequests("/v2/tasks").at(-1)?.path ?? "";
  assert.match(live, /live=true/);
  assert.match(live, /handle=handle-/);

  mock.remove("tasks", TASK_B);
  const [removed] = await until(tasks, signal, (changes) => changes.length > 0, "The delete did not arrive");
  assert.deepEqual([removed?.type, removed?.key, removed?.value.name], ["delete", TASK_B, "Add a health check"]);
  assert.equal(mock.called("/rpc/api/v1/sync/v2/tasks").length, 0, "A healthy feed never polls");
});

test("a 409 starts the shape again from a snapshot, which drops the rows it no longer holds and updates the ones that changed", async (t) => {
  const { mock, feed, signal } = await fixture(t);
  mock.put("tasks", task(TASK_A, "Fix the README"));
  mock.put("tasks", task(TASK_B, "Add a health check"));
  const tasks = feed("tasks");
  await until(tasks, signal, () => tasks.seeded, "The snapshot did not finish");

  // While the shape is rotated, one row goes away and another changes without reaching the old log.
  mock.rotate("tasks");
  mock.forget("tasks", TASK_B);
  mock.tasks.set(TASK_A, task(TASK_A, "Fix the README for good"));
  mock.put("tasks", task(TASK_C, "Answer faster"));
  const changes = await until(tasks, signal, (seen) => seen.some((change) => change.type === "delete"), "The resync did not drop the vanished row");
  assert.deepEqual(changes.map((change) => [change.type, change.key]).sort(),
    [["delete", TASK_B], ["insert", TASK_C], ["update", TASK_A]]);
  assert.equal(tasks.current.get(TASK_A)?.name, "Fix the README for good");
  const requests = mock.shapeRequests("/v2/tasks").map((request) => request.path);
  assert.ok(requests.filter((path) => path.includes("offset=-1")).length >= 2, `The resync asks for a new snapshot: ${requests.join(" ")}`);
  assert.deepEqual(tasks.health(), { state: "ok" }, "A 409 is Electric answering, not a failure");
});

test("three Electric failures in a row degrade the feed to polling sync.v2.* every interval, and three healthy probes bring it back", async (t) => {
  const { mock, feed, signal } = await fixture(t);
  mock.put("tasks", task(TASK_A, "Fix the README"));
  mock.put("tasks", task(TASK_B, "Add a health check"));
  mock.put("tasks", task(TASK_C, "Retired work", { archived: true }));
  const tasks = feed("tasks");
  await until(tasks, signal, () => tasks.seeded, "The snapshot did not finish");

  mock.electricDown = true;
  for (let failure = 1; failure < DEGRADE_AFTER_ERRORS; failure += 1) {
    assert.deepEqual(await tasks.next(signal), []);
    assert.deepEqual(tasks.health(), { state: "ok" }, `Failure ${failure} of ${DEGRADE_AFTER_ERRORS} is tolerated`);
    assert.equal(tasks.polling, false);
  }
  // The feed starts each poll's interval when the poll starts, so a time taken before this call bounds it from below.
  const beforeFirstPoll = Date.now();
  const degraded = await tasks.next(signal);
  assert.equal(tasks.polling, true);
  assert.equal(tasks.health().state, "degraded_polling");
  const [poll] = mock.called("/rpc/api/v1/sync/v2/tasks");
  assert.deepEqual(poll?.body.where, { type: "comparison", field: ["archived"], operator: "eq", value: false }, "A poll asks only for open tasks");
  assert.deepEqual(degraded.map((change) => [change.type, change.key]), [["delete", TASK_C]], "An archived task leaves the polled rows");

  // Polling follows changes about every interval.
  mock.patch("tasks", TASK_A, { name: "Fix the README typo" });
  const [changed] = await until(tasks, signal, (changes) => changes.length > 0, "The poll did not see the change");
  assert.deepEqual([changed?.type, changed?.value.name], ["update", "Fix the README typo"]);
  const second = mock.called("/rpc/api/v1/sync/v2/tasks")[1];
  assert.ok(second !== undefined && second.at - beforeFirstPoll >= POLL_MS - 1,
    `Polls are spaced by the interval: the second came ${String((second?.at ?? 0) - beforeFirstPoll)} ms after the first started`);
  assert.equal(tasks.health().state, "degraded_polling");

  // With the API down too, nothing answers.
  mock.syncDown = true;
  await tasks.next(signal);
  assert.equal(tasks.health().state, "unreachable");
  mock.syncDown = false;

  // Electric answers again: three healthy probes in a row return the feed to Electric, from a snapshot.
  mock.electricDown = false;
  for (let probe = 1; probe < RECOVER_AFTER_PROBES; probe += 1) {
    await tasks.next(signal);
    assert.equal(tasks.polling, true, `Healthy probe ${probe} of ${RECOVER_AFTER_PROBES} keeps polling`);
  }
  await tasks.next(signal);
  assert.equal(tasks.polling, false);
  assert.deepEqual(tasks.health(), { state: "ok" });
  const polls = mock.called("/rpc/api/v1/sync/v2/tasks").length;
  // A row that went away before the snapshot is dropped when it is up to date; Electric's shape holds archived tasks too.
  mock.forget("tasks", TASK_B);
  const back = await until(tasks, signal, (changes) => changes.some((change) => change.type === "delete"), "The snapshot after recovery did not reconcile");
  assert.deepEqual(back.map((change) => [change.type, change.key]).sort(), [["delete", TASK_B], ["insert", TASK_C]]);
  assert.equal(mock.called("/rpc/api/v1/sync/v2/tasks").length, polls, "Back on Electric, the feed stops polling");
});

test("a failed probe restarts the count, so recovery needs three healthy answers in a row", async (t) => {
  const { mock, feed, signal } = await fixture(t);
  const tasks = feed("tasks");
  mock.electricDown = true;
  await until(tasks, signal, () => tasks.polling, "The feed did not degrade");
  mock.electricDown = false;
  await tasks.next(signal);
  await tasks.next(signal);
  mock.electricDown = true;
  await tasks.next(signal);
  mock.electricDown = false;
  await tasks.next(signal);
  await tasks.next(signal);
  assert.equal(tasks.polling, true, "Two healthy probes after a failed one are not enough");
  await tasks.next(signal);
  assert.equal(tasks.polling, false);
});

test("a refused token is refreshed once; a refused refresh is auth_expired, and a row that fails its schema is contract_mismatch", async (t) => {
  const { mock, feed, signal } = await fixture(t);
  mock.put("tasks", task(TASK_A, "Fix the README"));
  const tasks = feed("tasks");
  await until(tasks, signal, () => tasks.seeded, "The snapshot did not finish");

  for (const token of mock.accessTokens) mock.accessTokens.delete(token);
  mock.patch("tasks", TASK_A, { name: "Fix the README typo" });
  const [changed] = await until(tasks, signal, (changes) => changes.length > 0, "The refreshed token did not read the change");
  assert.equal(changed?.value.name, "Fix the README typo");
  assert.equal(mock.called("/rpc/api/v1/auth/token/refresh").length, 1);

  for (const token of mock.accessTokens) mock.accessTokens.delete(token);
  mock.refreshRefused = true;
  assert.deepEqual(await tasks.next(signal), []);
  assert.equal(tasks.health().state, "auth_expired");
  mock.refreshRefused = false;

  const hosts = feed("hosts");
  mock.hosts = [{ host_id: "", user_id: USER_ID, host_name: "desktop", status: "online", seen_ago_ms: 0 }];
  assert.deepEqual(await hosts.next(signal), []);
  assert.equal(hosts.health().state, "contract_mismatch", "A host row without its ID is not what Beep Boop reads");
});

test("a feed's reads, live or polled, do not wait at the owner gate, while a call that could act still does", async (t) => {
  const asked: string[] = [];
  const closed: OwnerGate = { fresh: (signal) => new Promise((_resolve, reject) => {
    asked.push("fresh");
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  }) };
  const { mock, feed, rpc, signal } = await fixture(t, { gate: closed });
  mock.put("tasks", task(TASK_A, "Fix the README"));
  const tasks = feed("tasks");
  await until(tasks, signal, () => tasks.seeded, "Electric reads waited at the gate");
  mock.electricDown = true;
  await until(tasks, signal, () => tasks.polling && tasks.health().state === "degraded_polling", "Polls waited at the gate");
  assert.equal(tasks.current.get(TASK_A)?.name, "Fix the README");
  assert.deepEqual(asked, [], "No read asked the gate");
  await assert.rejects(rpc.call("sync.v2.tasks", {}, TaskRows, AbortSignal.timeout(50)));
  assert.deepEqual(asked, ["fresh"], "A call without `follow` waits at the gate");
});
