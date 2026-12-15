import assert from "node:assert/strict";
import { recordCodingFact } from "../../src/coding/facts.js";
import { codingDigest, operationKey } from "../../src/coding/records.js";
import type { EffectTarget } from "../../src/generated/EffectTarget.js";
import { protocolLines, validEvent, validRequest } from "../../src/protocol.js";
import { counterPlan, openCounter } from "./coding-counter.js";
import { fact } from "./coding-runtime.js";

const [, , placement, directory, attemptId, mode] = process.argv;
assert.ok(placement);
const request: unknown = JSON.parse(placement);
assert.ok(validRequest(request) && request.command.type === "set_connected_nodes");
const route = request.command.placement?.coding[0];
assert.ok(route && route.owner_epoch === null);

if (!directory) {
  const { grant, input, assignmentId, attemptId: plannedAttempt } = counterPlan(route);
  const target = codingDigest({ type: "release", key: "disposable-counter" });
  const key = operationKey({ coordinator: route.coordinator_id, assignmentId, cause: codingDigest(input.cause), slot: "counter", target });
  const plan: EffectTarget = { route, action: "counter", key, ordinal: 1, assignment_id: assignmentId, attempt_id: plannedAttempt,
    writer_generation: grant.writerGeneration, expected_revision: grant.revision, target_digest: target,
    grant_digest: codingDigest(grant), payload_digest: grant.payloadDigest,
    preconditions_digest: codingDigest([grant.fingerprint, grant.grantRef, grant.budgetRef, codingDigest(grant)]) };
  process.stdout.write(JSON.stringify(plan));
} else {
  assert.ok(attemptId && (mode === "start" || mode === "inspect" || mode === "replay"));
  const sent: string[] = [];
  const app = await openCounter(directory, { route, attemptId, requestId: request.id, inspectOnly: mode === "inspect",
    emit(id, call_id, command) {
      assert.ok(command.type === "on_node" && command.host_id === route.host_id);
      sent.push(command.command.type);
      const frame = { version: request.version, id, event: { type: "host_call", call_id, command } };
      assert.ok(validEvent(frame));
      process.stdout.write(JSON.stringify(frame) + "\n");
    },
  });
  try {
    assert.equal(await app.admit(app.input), app.parentId);
    app.session.resume();
    if (mode === "replay") await recordCodingFact(app.session, fact(app.assignmentId, 1));
    let receipt: string | undefined;
    for await (const line of protocolLines(process.stdin)) {
      const frame: unknown = JSON.parse(line);
      assert.ok(validRequest(frame) && frame.command.type === "host_reply");
      const { call_id, result } = frame.command;
      if (result.type === "applied" || result.type === "inspected") receipt = result.receipt?.receipt_id;
      assert.ok(app.hosts.reply(frame.id, call_id, result));
    }
    await app.parked(app.assignmentId, 1, mode === "replay" ? 2 : 1);
    const { ordinals } = await app.operation();
    assert.equal(ordinals.length, 1);
    const dispatch = ordinals[0];
    assert.ok(dispatch && dispatch.attempt === attemptId);
    assert.equal(dispatch.disposition, mode === "inspect" ? "observed" : "accepted");
    assert.deepEqual(sent, mode === "inspect" ? ["inspect_effect"] : mode === "start" ? ["prepare", "apply"] : []);
    assert.equal(dispatch.receiptRefs.length, 1);
    if (mode !== "replay") assert.deepEqual(dispatch.receiptRefs, [receipt]);
    assert.equal(app.faux.state.callCount, 0);
    assert.deepEqual(app.reports, []);
  } finally { await app.close(); }
}
