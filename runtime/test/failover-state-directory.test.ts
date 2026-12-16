import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDocFamily } from "@earendil-works/pi-durable";
import { LEGACY_APPLICATION_VERSION } from "../src/generated/failover-operator.js";
import { storeCheckpoint } from "../src/failover/checkpoint-store.js";
import { sha256Hex } from "../src/failover/log-entry.js";
import { unfinishedEffects } from "../src/failover/inspect.js";
import { appliedPosition, verifyStandby } from "../src/failover/state-directory.js";
import { digested, primaryHolder } from "./fixtures/failover-authority-cells.js";
import { NotificationDeliveries } from "../src/notifications.js";
import { MemoryAuthority } from "./fixtures/failover-memory-authority.js";
import { enroll, migrateStorage, openOwner, restoredDirectory, stamp, stateDirectory, storeAsSchemaV2, tables, unstampedDirectory } from "./fixtures/failover-state.js";

const HOLD_EXCLUSIVE = `
const { DatabaseSync } = require("node:sqlite");
const database = new DatabaseSync(process.argv[1]);
database.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE");
process.stdout.write("locked\\n");
setTimeout(() => { database.exec("COMMIT"); database.close(); }, 400);
`;

test("a read of the position waits for another process that holds the database, as a follow pass does", async (t) => {
  const directory = await unstampedDirectory(t);
  assert.equal(appliedPosition(directory), undefined, "a directory without a session database holds no position");
  await assert.rejects(unfinishedEffects(directory), /has no session\.sqlite/);
  await stamp(directory, 4);
  assert.equal(appliedPosition(directory), 4);

  const holder = spawn(process.execPath, ["-e", HOLD_EXCLUSIVE, `${directory}/session.sqlite`], { stdio: ["ignore", "pipe", "inherit"] });
  await once(holder.stdout, "data");
  const started = Date.now();
  assert.equal(appliedPosition(directory), 4, "the read waits for the lock and is not refused as locked");
  assert.ok(Date.now() - started >= 200, "the read happened while the other process still held the database");
  await once(holder, "close");
});

test("the tool call a 1.4.0 owner left unfinished is reported from its database as 1.4.0 stored it, and again once the installed Pi opened it", async (t) => {
  const saved = JSON.parse(await readFile(new URL("../../test/fixtures/failover-log-1.4.0/owner-tables.json", import.meta.url), "utf8")) as Record<string, string[]>;
  const directory = await restoredDirectory(t, saved);
  const held = { tools: [{ conversation_id: "1", tool: "hold", call_id: "tool:1795060598156:uvw0b7jux3", replay_safe: false }], deliveries: [], unreadable: [] };
  assert.deepEqual(tables(directory), saved, "the directory holds the rows as Pi Durable 1.4.0 stored them");
  const before = await unfinishedEffects(directory);
  assert.deepEqual({ tools: before.tools, deliveries: before.deliveries, unreadable: before.unreadable }, held);
  assert.deepEqual(tables(directory), saved, "reading older state must not migrate it in place");
  await migrateStorage(directory);
  assert.deepEqual(await unfinishedEffects(directory), before);
});

test("promotion rechecks the checkpoint and complete prefix even after catch-up", async t => {
  const directory = await stateDirectory(t), link = new MemoryAuthority();
  await writeFile(join(directory, "coordinator-id"), primaryHolder);
  const { manifest } = await storeCheckpoint(link, directory, { through: 0, pi_seq: 0, coordinator_id: primaryHolder });
  const enrolled = await link.command({ op: "enroll", holder: primaryHolder, checkpoint: { through: 0, manifest } });
  assert.equal(enrolled.result, "accepted");
  const { harness } = await openOwner(directory, link, { epoch: enrolled.state.epoch });
  await harness.commit(async tx => { await tx.doc(NotificationDeliveries, "one", null); }, BACKGROUND_CONTEXT);
  await harness.close(BACKGROUND_CONTEXT);
  const original = link.entries.get(1);
  assert.ok(original?.batch && link.entries.size >= 2);
  const good = await verifyStandby(link, directory);
  link.entries.set(1, digested({ ...original, versions: { ...original.versions, application: LEGACY_APPLICATION_VERSION } }));
  assert.deepEqual(await verifyStandby(link, directory), good);
  link.entries.delete(1);
  await assert.rejects(verifyStandby(link, directory), /expected position 1/);
  link.entries.set(1, { ...original, digest: "0".repeat(64) });
  await assert.rejects(verifyStandby(link, directory), /digest/);
  link.entries.set(1, digested({ ...original, versions: { ...original.versions, application: "99.0.0" } }));
  await assert.rejects(verifyStandby(link, directory), /application/);
  const body = Buffer.from("[]");
  link.entries.set(1, digested({ ...original, batch: { pi_seq: original.batch.pi_seq,
    body: { kind: "blob", sha256: sha256Hex(body), size: body.byteLength } } }));
  await assert.rejects(verifyStandby(link, directory), /holds no blob/);
  link.entries.set(1, original);
  assert.ok(link.current);
  link.current.checkpoint.through = 1;
  await assert.rejects(verifyStandby(link, directory), /checkpoint.*position/i);
  link.current.checkpoint.through = 0;
  assert.deepEqual(await verifyStandby(link, directory), good);
});

test("preflight reports unresolved Rex writes behind deltas by document ID without disclosing the target", async t => {
  const directory = await stateDirectory(t), link = new MemoryAuthority();
  const { harness } = await openOwner(directory, link, { epoch: await enroll(link) });
  const owned = defineDocFamily<{ uncertain: { id: string } | null; pending: string[] }, null>({
    kind: "agent.rex.owned", scope: "session", family: true, version: 1, checkpointWhen: () => false,
    initial: () => ({ uncertain: null, pending: [] }),
  });
  await harness.commit(async tx => { await tx.doc(owned, "private-target", null); }, BACKGROUND_CONTEXT);
  await harness.commit(async tx => { (await tx.doc(owned, "private-target", null)).uncertain = { id: "private-mutation" }; }, BACKGROUND_CONTEXT);
  const inventory = (await unfinishedEffects(directory)).recovery;
  assert.equal(inventory.uncertain_rex_documents.length, 1);
  assert.equal(inventory.applied, appliedPosition(directory));
  assert.doesNotMatch(JSON.stringify(inventory), /private-/);
  await harness.commit(async tx => { (await tx.doc(owned, "private-target", null)).uncertain = null; }, BACKGROUND_CONTEXT);
  await harness.close(BACKGROUND_CONTEXT);
  assert.deepEqual((await unfinishedEffects(directory)).recovery.uncertain_rex_documents, []);
});

test("a delivery claimed behind a delta is visible without recovering the owner's tasks", async t => {
  const directory = await stateDirectory(t), link = new MemoryAuthority();
  const { harness } = await openOwner(directory, link, { epoch: await enroll(link) });
  const entry = defineDocFamily<{ delivery: { state: string; conversation_id: string; entry_id: string; installation_id: string; apns_id: string } }, null>({
    kind: "agent.notification-delivery", scope: "session", family: true, version: 1, checkpointWhen: () => false,
    initial: () => ({ delivery: { state: "pending", conversation_id: "1", entry_id: "7", installation_id: "device", apns_id: "test-id" } }),
  });
  await harness.commit(async tx => { await tx.doc(entry, "one", null); }, BACKGROUND_CONTEXT);
  await harness.commit(async tx => { (await tx.doc(entry, "one", null)).delivery.state = "attempting"; }, BACKGROUND_CONTEXT);
  await harness.close(BACKGROUND_CONTEXT);
  const before = tables(directory);
  assert.ok(before.document_revisions?.some(line => line.includes('"kind":"delta"') && line.includes("attempting")));
  const report = await unfinishedEffects(directory);
  assert.deepEqual(report.deliveries, [{ conversation_id: "1", entry_id: "7", installation_id: "device", apns_id: "test-id" }]);
  assert.deepEqual(tables(directory), before);
});

test("a phone notification left attempting is reported from a database in either form Pi Durable stores it", async (t) => {
  const directory = await stateDirectory(t), link = new MemoryAuthority();
  const { harness } = await openOwner(directory, link, { epoch: await enroll(link) });
  const delivery = { conversation_id: "1", entry_id: "7", installation_id: "invented-installation", apns_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" };
  await harness.commit(async (tx) => {
    (await tx.doc(NotificationDeliveries, "invented-delivery-key", null)).delivery = { ...delivery, generation: "invented-generation",
      state: "attempting", status: null, attempts: 1, retry_at: null, expires_at: 4_102_444_800_000 };
  }, BACKGROUND_CONTEXT);
  await harness.close(BACKGROUND_CONTEXT);
  assert.deepEqual((await unfinishedEffects(directory)).deliveries, [delivery]);
  storeAsSchemaV2(directory);
  assert.deepEqual((await unfinishedEffects(directory)).deliveries, [delivery], "the same delivery is reported from a database that an older Pi Durable wrote");
});
