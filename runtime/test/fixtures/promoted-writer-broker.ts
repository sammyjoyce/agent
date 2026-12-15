import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { codingAssignments, codingClaims, codingDigest, codingKind, piTaskId } from "../../src/coding/records.js";
import { uuid } from "../../src/coding/writer.js";
import { exitFenced, openReplicatedOwnership } from "../../src/failover/ownership.js";
import type { CodingRoute } from "../../src/generated/CodingRoute.js";
import { protocolLines, validEvent, validRequest } from "../../src/protocol.js";
import { openWriter, parseWriterPlan, writerPlan, type WriterPlan } from "./coding-writer.js";
import { serveWriterAuthority, writerSessions } from "./promoted-writer-authority.js";
import { claimWriter, enrollWriter, promoteWriter, writerInventory } from "./promoted-writer-storage.js";

function send(value: unknown) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

async function runWriter(directory: string, mode: "fresh" | "inspect", sessions: Awaited<ReturnType<typeof writerSessions>>,
  original: CodingRoute, spec: WriterPlan, request: { id: number; version: number }) {
  const fresh = mode === "fresh";
  const stateDirectory = join(directory, fresh ? "primary" : "standby", "data");
  const route = fresh ? original : { ...original, connection_id: sessions.connection, owner_epoch: 4 };
  assert.ok(route.owner_epoch && (fresh || route.connection_id !== original.connection_id));
  const session = await claimWriter(stateDirectory, fresh ? sessions.primary : sessions.standby, route.owner_epoch);
  if (fresh) await writeFile(join(directory, "private", "writer.pid"), String(process.pid), { flag: "wx", mode: 0o600 });
  const stopped = new AbortController();
  const owner = await openReplicatedOwnership({ session, stateDirectory, onFenced: exitFenced, signal: stopped.signal });
  try {
    const sent: string[] = [];
    const app = await openWriter(stateDirectory, {
      route, mode, plan: spec, requestId: request.id, storage: owner.storage, gate: owner.gate,
      ready: signal => owner.gate.fresh(signal),
      emit(id, call_id, command) {
        assert.ok(command.type === "on_node" && command.host_id === route.host_id);
        sent.push(command.command.type);
        const frame = { version: request.version, id, event: { type: "host_call", call_id, command } };
        assert.ok(validEvent(frame));
        send(frame);
      },
    });
    const { session: harness, hosts, reports, assignmentId, parentId } = app;
    const { targets } = writerPlan(original, spec);
    try {
      const parked = new Promise<void>(resolve => harness.observeCommits({
        advance({ changes }) {
          if (changes.some(change => change.type === "task" && change.value.kind === codingKind && change.value.state.status === "sleeping")) resolve();
        },
        end() { resolve(); },
      }));
      if (!fresh) {
        const saved = await codingAssignments.get(harness, assignmentId);
        assert.ok(saved && saved.parentId === parentId && saved.route.type === "current" && !saved.route.arm);
      }
      await app.start();
      for await (const line of protocolLines(process.stdin)) {
        const frame: unknown = JSON.parse(line);
        assert.ok(validRequest(frame) && frame.version === request.version && frame.command.type === "host_reply");
        assert.ok(hosts.reply(frame.id, frame.command.call_id, frame.command.result));
      }
      hosts.finish(request.id);
      await Promise.race([parked, delay(5_000, undefined, { ref: false })]);
      assert.deepEqual(reports, []);
      assert.deepEqual(sent, fresh ? targets.flatMap(() => ["prepare", "apply"]) : ["inspect_effect"]);
      const assignment = await codingAssignments.get(harness, assignmentId);
      assert.ok(assignment && assignment.route.type === "current" && assignment.route.arm);
      const task = await harness.getTask(piTaskId(assignment.route.taskId), context);
      assert.equal(task?.state.status, "sleeping");
      assert.deepEqual(assignment.operationKeys, targets.map(target => target.key));
      for (const key of assignment.claimKeys) {
        const claim = await codingClaims.get(harness, key);
        assert.equal(claim?.gate?.type, "managed");
        assert.deepEqual(claim?.reservations[0]?.operationKeys, assignment.operationKeys);
        assert.deepEqual(claim?.reservations[0]?.releaseEvidence, []);
      }
    } finally { await harness.close(context); }
    const inventory = await writerInventory(stateDirectory, owner.link, targets);
    assert.equal(inventory.applied, owner.log.head);
    const disposition = inventory.operations.at(-1)?.ordinals[0]?.disposition;
    assert.ok(fresh ? disposition === "accepted" : disposition === "observed" || disposition === "unknown");
    process.stderr.write(JSON.stringify({ assignmentId, parentId, ...inventory }) + "\n");
  } finally { stopped.abort(); }
}

const [, , placement, specification, directory, mode, ...extra] = process.argv;
assert.ok(placement && specification && !extra.length);
const request: unknown = JSON.parse(placement);
assert.ok(validRequest(request) && request.command.type === "set_connected_nodes");
const route = request.command.placement?.coding[0];
assert.ok(route && route.profile === "portable" && route.owner_epoch === 2 && uuid.test(route.coordinator_id) && uuid.test(route.connection_id));
const spec = parseWriterPlan(JSON.parse(specification));
assert.ok(spec.pi_steer);
const plan = writerPlan(route, spec);
if (directory === undefined) {
  send(plan.targets);
} else {
  const input = codingDigest([request, spec]);
  const sessions = () => writerSessions(directory, route.coordinator_id, input);
  if (mode === "authority") {
    await serveWriterAuthority(directory, route.coordinator_id, input, async () => send(await enrollWriter(directory, await sessions())));
  } else if (mode === "promote") {
    send(await promoteWriter(directory, await sessions(), plan.targets));
  } else {
    assert.ok(mode === "fresh" || mode === "inspect");
    await runWriter(directory, mode, await sessions(), route, spec, request);
  }
}
