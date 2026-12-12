import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { appliedPosition, unfinishedEffects } from "../src/failover/state-directory.js";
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
  assert.throws(() => unfinishedEffects(directory), /has no session\.sqlite/);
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
  assert.deepEqual(unfinishedEffects(directory), held);
  await migrateStorage(directory);
  assert.deepEqual(unfinishedEffects(directory), held);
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
  assert.deepEqual(unfinishedEffects(directory).deliveries, [delivery]);
  storeAsSchemaV2(directory);
  assert.deepEqual(unfinishedEffects(directory).deliveries, [delivery], "the same delivery is reported from a database that an older Pi Durable wrote");
});
