import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { codingOperations, parseCoding } from "../../src/coding/records.js";
import { openConversationDatabase } from "../../src/conversation-database.js";
import { AuthorityDenied } from "../../src/failover/authority-client.js";
import type { AuthorityLink } from "../../src/failover/authority-link.js";
import { fetchCheckpoint, readCheckpointManifest, storeCheckpoint } from "../../src/failover/checkpoint-store.js";
import { unfinishedEffects } from "../../src/failover/inspect.js";
import { ConfirmGate } from "../../src/failover/owner-gate.js";
import { OwnerFenced } from "../../src/failover/replicated-storage.js";
import { ScopedDatabase } from "../../src/failover/scoped-database.js";
import { scriptSession } from "../../src/failover/session.js";
import { applyLog } from "../../src/failover/standby.js";
import { appliedPosition, lastPiSequence, sessionDatabasePath, verifyStandby } from "../../src/failover/state-directory.js";
import type { AuthorityCommand } from "../../src/generated/AuthorityCommand.js";
import type { EffectTarget } from "../../src/generated/EffectTarget.js";
import type { HostCommand } from "../../src/generated/HostCommand.js";
import { HostRequests } from "../../src/tools.js";
import type { writerSessions } from "./promoted-writer-authority.js";

type Sessions = Awaited<ReturnType<typeof writerSessions>>;

async function scoped(state: string) {
  return ScopedDatabase.over(await openConversationDatabase(sessionDatabasePath(state)));
}

async function accepted(link: AuthorityLink, command: AuthorityCommand) {
  const reply = await link.command(command);
  assert.equal(reply.result, "accepted");
  return reply.state;
}

export async function enrollWriter(directory: string, { primary, standby }: Sessions) {
  const { link, coordinatorId } = await scriptSession(JSON.stringify(primary));
  const archive = join(directory, "primary"), state = join(archive, "data");
  await mkdir(archive, { mode: 0o700 });
  await mkdir(state, { mode: 0o700 });
  await writeFile(join(state, "coordinator-id"), coordinatorId, { flag: "wx", mode: 0o600 });
  const database = await scoped(state);
  await database.stampPosition(0);
  await (await database.openStorage()).close(context);
  const { manifest } = await storeCheckpoint(link, archive, { through: 0, pi_seq: lastPiSequence(state), coordinator_id: coordinatorId });
  const active = await accepted(link, { op: "enroll", holder: primary.holder, checkpoint: { through: 0, manifest } });
  assert.deepEqual(active, { kind: "active", epoch: 1, head: 0, holder: primary.holder });
  await assert.rejects(link.command({ op: "confirm", holder: standby.holder, epoch: 1 }),
    error => error instanceof AuthorityDenied && error.status === 403);
  return { ready: true, coordinator_id: coordinatorId, epoch: active.epoch };
}

export async function writerInventory(state: string, link: AuthorityLink, targets: EffectTarget[]) {
  const { applied, pi_seq } = await verifyStandby(link, state);
  const { recovery, unreadable } = await unfinishedEffects(state);
  assert.deepEqual(unreadable, []);
  assert.equal(recovery.applied, applied);
  assert.equal(recovery.pi_seq, pi_seq);
  const { holds, assignments, operations: count } = recovery.coding;
  assert.equal(assignments, 1);
  assert.equal(count, targets.length);
  assert.ok(holds.some(hold => hold.reason === "protected_claim"));
  assert.ok(holds.some(hold => hold.reason === "unverified_instance"));
  assert.ok(holds.every(hold => ["protected_claim", "unverified_instance", "unverified_outcome", "uncertain_operation"].includes(hold.reason)));
  const storage = await (await scoped(state)).openStorage();
  try {
    const operations = [];
    for (const target of targets) {
      const record = await storage.findDocument({ scope: { kind: "session" }, kind: codingOperations.records.definition.kind,
        key: target.key }, "current", context);
      assert.ok(record);
      const stored = await storage.document(record.id, "current", context);
      const operation = parseCoding("operation", stored?.value.value);
      assert.equal(operation.key, target.key);
      assert.equal(operation.ordinals.length, 1);
      const [dispatch] = operation.ordinals;
      assert.ok(dispatch && dispatch.ordinal === target.ordinal && dispatch.epoch === String(target.route.owner_epoch));
      assert.deepEqual(dispatch.effect?.target, target);
      if (target.action !== "pi_steer") assert.equal(dispatch.disposition, "accepted");
      operations.push(operation);
    }
    return { applied, pi_seq, operations, holds };
  } finally { await storage.close(context); }
}

export async function denyOldOwner({ primary }: Sessions, command: Extract<HostCommand, { type: "prepare" | "apply" }>) {
  const target = command.type === "apply" ? command.challenge.target : command.target;
  const { link } = await scriptSession(JSON.stringify(primary));
  const stopped = new AbortController();
  const gate = new ConfirmGate({ link, holder: primary.holder, epoch: 2, onFenced: error => stopped.abort(error) });
  const requests = new HostRequests(() => assert.fail("The old owner emitted a frame"), undefined, gate);
  const frame = { type: "on_node", host_id: target.route.host_id, command } as const;
  await assert.rejects(requests.call(1, frame, undefined, () => assert.fail("The old owner reached handoff")), OwnerFenced);
  assert.ok(stopped.signal.reason instanceof OwnerFenced && stopped.signal.reason.reason === "fenced");
}

export async function promoteWriter(directory: string, sessions: Sessions, targets: EffectTarget[]) {
  const pid = Number(await readFile(join(directory, "private", "writer.pid"), "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  const { standby, connection } = sessions;
  const { link, coordinatorId } = await scriptSession(JSON.stringify(standby));
  const candidate = standby.holder;
  const sealed = await accepted(link, { op: "promote", expected_epoch: 2, candidate, attestation: null });
  assert.ok(sealed.kind === "sealed" && sealed.holder === sessions.primary.holder && sealed.candidate === candidate && sealed.head > 0);
  const vacant = await accepted(link, { op: "promote", expected_epoch: sealed.epoch, candidate,
    attestation: "The driver reaped the disposable TS coordinator. Its worker may still be running." });
  assert.ok(vacant.kind === "vacant" && vacant.candidate === candidate && vacant.head === sealed.head);
  const record = await link.record();
  assert.ok(record && record.checkpoint.through === 0);
  const manifest = await readCheckpointManifest(link, record.checkpoint.manifest);
  assert.ok(manifest.coordinator_id === coordinatorId && manifest.through === record.checkpoint.through);
  const archive = join(directory, "standby"), state = join(archive, "data");
  await fetchCheckpoint(link, manifest, archive);
  assert.equal(appliedPosition(state), manifest.through);
  const applied = await applyLog({ database: await scoped(state), stateDirectory: state, link });
  assert.equal(applied, sealed.head);
  const inventory = await writerInventory(state, link, targets);
  assert.equal(inventory.applied, sealed.head);
  assert.equal(inventory.operations.at(-1)?.ordinals[0]?.disposition, "attempting");
  assert.ok(inventory.holds.some(hold => hold.reason === "uncertain_operation"));
  const active = await accepted(link, { op: "activate", candidate, applied });
  assert.deepEqual(active, { kind: "active", holder: candidate, epoch: 3, head: sealed.head });
  const steer = targets.at(-1);
  assert.ok(steer && steer.action === "pi_steer");
  await denyOldOwner(sessions, { type: "prepare", target: steer });
  const route = { ...steer.route, connection_id: connection, owner_epoch: active.epoch + 1 };
  return { ...inventory, epoch: active.epoch, sealed_head: sealed.head, route, late_owner_denied: true };
}

export async function claimWriter(directory: string, session: Sessions["primary"], epoch: number) {
  const { link } = await scriptSession(JSON.stringify(session));
  const record = await link.record();
  assert.ok(record && record.state.kind === "active" && record.state.holder === session.holder);
  assert.equal(appliedPosition(directory), record.state.head);
  const state = await accepted(link, { op: "claim", holder: session.holder, expected_epoch: epoch - 1 });
  assert.ok(state.kind === "active" && state.holder === session.holder && state.epoch === epoch);
  return JSON.stringify({ ...session, epoch: state.epoch });
}
