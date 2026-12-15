import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createRegistry, type Storage } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { admitCoding } from "../src/coding/admission.js";
import { codingClaims, CodingError, codingKind } from "../src/coding/records.js";
import { recoverAborted } from "../src/coding/supervisor.js";
import { openConversationDatabase } from "../src/conversation-database.js";
import { unfinishedEffects } from "../src/failover/inspect.js";
import { openBridgeHarness } from "./bridge-harness.js";
import { openCoding, request } from "./fixtures/coding-runtime.js";

async function directory(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "coding-startup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function stored<T>(root: string, read: (storage: Storage) => Promise<T>): Promise<T> {
  const storage = await SqliteStorage.open(await openConversationDatabase(join(root, "session.sqlite")));
  try { return await read(storage); }
  finally { await storage.close(context); }
}

async function interrupted(root: string, version?: number) {
  const app = await openCoding(root, undefined, signal => new Promise<void>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  try { await app.admit(request("original", "one", "two")); }
  finally { await app.close(); }
  return stored(root, async storage => {
    const [task] = (await storage.scanTasks({ kind: codingKind }, 1, undefined, context)).items;
    assert.ok(task?.state.status === "pending");
    const running = { ...task, version: version ?? task.version, state: { ...task.state, status: "running" as const } };
    assert.equal((await storage.commit([[{ type: "task", value: running }]], () => {}, context)).kind, "stored");
    return running;
  });
}

for (const failure of ["missing", "replacement", "newer stored version"] as const) {
  test(`${failure} supervisor refuses writable recovery before Pi changes a crashed task`, async t => {
    const root = await directory(t);
    const running = await interrupted(root, failure === "newer stored version" ? 2 : undefined);
    const registry = createRegistry();
    const stop = registry.subscribe(() => {
      const task = registry.snapshot().task(codingKind);
      if (!task) return;
      stop();
      if (failure === "missing") registry.uninstall({ name: "coding" });
      if (failure === "replacement") registry.install({ name: "coding", tasks: [{ definition: { ...task.definition, phases: {} } }] });
    });
    await assert.rejects(openCoding(root, undefined, undefined, registry).then(app => app.close()), CodingError);
    assert.deepEqual(await stored(root, storage => storage.task(running.id, context)), running);
  });
}

test("Pi accounts for an interrupted compatible supervisor under quarantine without advancing its checkpoint", async t => {
  const root = await directory(t), running = await interrupted(root);
  await writeFile(join(root, "coding-quarantine"), "fixture");
  const app = await openCoding(root);
  await app.close();
  const recovered = await stored(root, storage => storage.task(running.id, context));
  assert.ok(recovered?.state.status === "pending");
  assert.deepEqual(recovered.state.checkpoint, running.state.checkpoint);
  assert.equal(recovered.restarts, (running.restarts ?? 0) + 1);
});

test("a restore hold from an older binary blocks coding even without a quarantine marker", async t => {
  const root = await directory(t);
  await writeFile(join(root, "restore-hold.json"), "{}");
  const app = await openCoding(root);
  try { await assert.rejects(app.admit(request()), /held for restored archive/); }
  finally { await app.close(); }
});

test("a released restore with no coding records denies direct admission across the namespace, not native tasks", async t => {
  const root = await directory(t), restored = join(root, "restore-hold.json");
  const prior = await directory(t);
  const native = await openCoding(prior);
  try { await native.tasks.create({ title: "Agenda", outcome: "Review the agenda" }); }
  finally { await native.close(); }
  await copyFile(join(prior, "session.sqlite"), join(root, "session.sqlite"));
  const source = await openCoding(prior);
  t.after(() => source.close());
  const original = request();
  const parent = await source.parent(await source.admit(original));
  const [member] = parent.assignments; assert.ok(member);
  await source.parked(member.id);
  await writeFile(restored, "{}");
  await writeFile(join(root, "coding-quarantine"), "fixture");
  for (const released of [false, true]) {
    if (released) await unlink(restored);
    const app = await openCoding(root);
    try {
      await assert.rejects(app.admit(original), CodingError);
      await assert.rejects(app.admit(request("renamed", "unrelated")), CodingError);
      await assert.rejects(admitCoding(app.tasks, source.authority, original), CodingError);
      assert.equal((await app.live()).length, 0);
      assert.equal(await app.session.snapshot(codingClaims.directory, context), undefined);
      if (released) await app.tasks.create({ title: "Calendar", outcome: "Find a date" });
    } finally { await app.close(); }
  }
  const reopened = await openCoding(root);
  try { assert.deepEqual((await reopened.tasks.list()).map(task => task.title).sort(), ["Agenda", "Calendar"]); }
  finally { await reopened.close(); }
});

test("quarantine follows the name even for a broken symlink; registry removal closes an open session", async t => {
  const root = await directory(t), registry = createRegistry();
  const app = await openCoding(root, undefined, undefined, registry);
  try {
    registry.uninstall({ name: "coding" });
    await assert.rejects(app.admit(request()), CodingError);
  } finally { await app.close(); }
  await symlink("missing", join(root, "coding-quarantine"));
  const quarantined = await openCoding(root);
  try { await assert.rejects(quarantined.admit(request()), CodingError); }
  finally { await quarantined.close(); }
});

test("a local abort retains its claim but allows other work; a lost membership bucket blocks all admissions", async t => {
  const root = await directory(t);
  const first = await openCoding(root);
  let aborted: string;
  try {
    const [member] = (await first.parent(await first.admit(request()))).assignments; assert.ok(member);
    aborted = member.id;
    const task = await first.parked(member.id);
    await first.session.abortTask(task.id, context);
    await first.session.waitForTask(task.id, context);
  } finally { await first.close(); }
  const second = await openCoding(root);
  try {
    await assert.rejects(second.admit(request("overlap")), /already protected/u);
    const [member] = (await second.parent(await second.admit(request("other", "other")))).assignments; assert.ok(member);
    await second.parked(member.id);
  } finally { await second.close(); }
  await stored(root, async storage => {
    const [bucket] = (await storage.scanDocuments({ scope: { kind: "session" }, at: "current", kind: "agent.coding.claim.membership" }, 1, undefined, context)).items;
    assert.ok(bucket);
    assert.equal((await storage.commit([[{ type: "document.retire", id: bucket.id }]], () => {}, context)).kind, "stored");
  });
  const held = await openCoding(root);
  try {
    await assert.rejects(held.admit(request("new", "third")), CodingError);
    await assert.rejects(recoverAborted(held.tasks, held.authority, aborted, 1), CodingError);
    assert.equal((await held.assignment(aborted)).route.type, "aborted");
  } finally { await held.close(); }
});

test("the bridge refuses an unreadable supervisor before recovery touches the task", { timeout: 20_000 }, async t => {
  let original: Awaited<ReturnType<typeof interrupted>> | undefined;
  const bridge = await openBridgeHarness(t, {}, async root => {
    original = await interrupted(root, 2);
    await assert.rejects(unfinishedEffects(root), CodingError);
  });
  t.after(() => bridge.close());
  assert.ok(original);
  assert.ok(bridge.frames.some(({ id, event }) => id === 1 && event.type === "failure"));
  const task = original;
  assert.deepEqual(await stored(bridge.directory, storage => storage.task(task.id, context)), task);
});

test("run_background cannot seed a quarantined sibling; normal bridge chat and inspection still work", { timeout: 20_000 }, async t => {
  const bridge = await openBridgeHarness(t, { calendar: [{ text: "Tuesday." }] }, async root => {
    await interrupted(root);
    const { coding } = (await unfinishedEffects(root)).recovery;
    assert.equal(coding.assignments, 1);
    assert.equal(coding.claims, 2);
    await writeFile(join(root, "coding-quarantine"), "fixture");
  });
  t.after(() => bridge.close());
  bridge.send(3, { type: "run_background", settings: { poll_interval_seconds: 60, sources: false, jobs: null } });
  bridge.send(4, { type: "main_input", input_id: "general", input: "calendar", mode: "steer" });
  assert.ok((await bridge.collect(4)).some(event => event.type === "answer" && event.text === "Tuesday."));
  bridge.send(5, { type: "read_task_graph", graph_version: 1 });
  const graph = (await bridge.collect(5)).find(event => event.type === "task_graph");
  assert.ok(graph);
  const supervisors = graph.graph.nodes.filter(node => node.kind.type === "other" && node.kind.name === codingKind);
  assert.equal(supervisors.length, 1);
  assert.equal(supervisors[0]?.blocked, "missing_task");
  assert.ok(!JSON.stringify(bridge.frames).includes("private-grant"));
});
