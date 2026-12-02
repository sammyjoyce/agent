import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AuthorityStorageFull } from "../src/failover/authority-client.js";
import { logEntryDigest, versions } from "../src/failover/log-entry.js";
import { OWNER_FENCED_EXIT } from "../src/generated/owner-fenced-exit.js";
import { exists, HOLDERS, until, World, type CheckpointedReceipt, type EnrolledReceipt, type Run } from "./fixtures/failover-hosts.js";

const [OWNER] = HOLDERS;
const MAX_DATABASE_BYTES = 65_536;

test("coordinator startup fails fast when the authority database is full, and recovers after a checkpoint", { timeout: 120_000 }, async (t) => {
  const world = await World.start(t, { maxDatabaseBytes: MAX_DATABASE_BYTES });
  const coordinator = world.coordinator();
  const owner = await world.host(coordinator, OWNER);
  await owner.create();
  const enrolled = await owner.receipt<EnrolledReceipt>("enroll");

  const installed = { ...await versions(), application: "x".repeat(4096) };
  let head = (await owner.authorityState()).head;
  let filled = false;
  for (let index = 0; index < 100; index += 1) {
    const body = { at: head + 1, epoch: enrolled.epoch, versions: installed, files: [], removed: [], batch: null };
    const entry = { ...body, digest: logEntryDigest(body) };
    try {
      const reply = await owner.link.command({ op: "append", holder: OWNER, entry });
      assert.equal(reply.result, "accepted", JSON.stringify(reply));
      head = entry.at;
    } catch (error) {
      assert.ok(error instanceof AuthorityStorageFull, String(error));
      filled = true;
      break;
    }
  }
  assert.equal(filled, true, "the local authority must reach its database size ceiling");
  // Fill any remaining space on the last allocated SQLite page with small entries so
  // even the coordinator's first small startup commit exceeds the ceiling.
  const small = await versions();
  for (let index = 0; index < 100; index += 1) {
    const body = { at: head + 1, epoch: enrolled.epoch, versions: small, files: [], removed: [], batch: null };
    const entry = { ...body, digest: logEntryDigest(body) };
    try {
      const reply = await owner.link.command({ op: "append", holder: OWNER, entry });
      assert.equal(reply.result, "accepted", JSON.stringify(reply));
      head = entry.at;
    } catch (error) {
      assert.ok(error instanceof AuthorityStorageFull, String(error));
      break;
    }
  }

  // Changing instructions forces a startup commit during environment_configure before agent.sock binds.
  await writeFile(join(owner.home, "AGENTS.md"), "Use only invented test data. Updated for startup commit.\n");
  const serving = owner.serve();
  const outcome = await Promise.race([
    serving.done,
    delay(15_000, "hung" as const, { ref: false }),
  ]);
  if (outcome === "hung") {
    if (serving.child.pid !== undefined) try { process.kill(-serving.child.pid, "SIGKILL"); } catch { /* Ended. */ }
    await serving.done;
    assert.fail("coordinator startup hung against a full authority database");
  }
  const failed: Run = outcome;
  assert.notEqual(failed.code, 0, "coordinator startup must fail when the authority database is full");
  assert.notEqual(failed.code, OWNER_FENCED_EXIT, "a full authority database is not a fenced exit");
  assert.match(failed.stderr, /Coordinator initialization failed/);
  assert.match(failed.stderr, /database is full/i);
  assert.match(failed.stderr, /beep-boop failover checkpoint/);
  assert.equal(await exists(join(owner.state, "agent.sock")), false, "a failed startup must not bind its socket");

  // Startup caught up the local database before failing on its first append, so
  // the stopped owner holds every entry through `head` and can checkpoint.
  const checkpointed = await owner.receipt<CheckpointedReceipt>("checkpoint");
  assert.equal(checkpointed.checkpoint.through, head);

  const recovered = owner.serve();
  try {
    await until(async () => {
      recovered.assertRunning();
      return exists(join(owner.state, "agent.sock"));
    }, "coordinator starts and binds its socket after checkpoint trims the log", 30_000);
  } finally {
    recovered.child.kill("SIGINT");
    const stopped = await recovered.done;
    assert.equal(stopped.code, 0, stopped.stderr);
  }
});
