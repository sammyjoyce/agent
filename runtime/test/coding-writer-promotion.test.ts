import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { codingDigest, parseCoding } from "../src/coding/records.js";
import { unfinishedEffects } from "../src/failover/inspect.js";
import { appliedPosition, lastPiSequence, sessionDatabasePath } from "../src/failover/state-directory.js";
import type { EffectChallenge } from "../src/generated/EffectChallenge.js";
import type { HostResult } from "../src/generated/HostResult.js";
import { protocolLines, validEvent, validRequest } from "../src/protocol.js";
import { writerPlan } from "./fixtures/coding-writer.js";
import { writerPeer as peer } from "./fixtures/writer-peer.js";
import { writerSessions } from "./fixtures/promoted-writer-authority.js";
import { denyOldOwner } from "./fixtures/promoted-writer-storage.js";

const script = fileURLToPath(new URL("./fixtures/promoted-writer-broker.js", import.meta.url));

function report(line: string) {
  const value: unknown = JSON.parse(line);
  assert.ok(value && typeof value === "object" && "operations" in value && Array.isArray(value.operations));
  const operations = value.operations.map((operation: unknown) => parseCoding("operation", operation));
  return { value, operations };
}

function driver(t: TestContext, directory: string, node: ReturnType<typeof peer>) {
  const placement = { version: 1, id: 1, command: { type: "set_connected_nodes", host_ids: [node.route.host_id],
    placement: { general_host_ids: [], coding: [node.route] } } };
  const sessions = () => writerSessions(directory, node.route.coordinator_id, codingDigest([placement, node.plan]));
  function run(mode?: "authority" | "fresh" | "promote" | "inspect") {
    const args = [script, JSON.stringify(placement), JSON.stringify(node.plan)];
    if (mode) args.push(directory, mode);
    const child = spawn(process.execPath, args);
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const closed = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => resolve());
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    });
    const lines = protocolLines(child.stdout);
    async function next() {
      const line = await lines.next();
      assert.ok(!line.done, stderr || "Missing broker frame");
      assert.doesNotMatch(line.value, /synthetic primary|synthetic correction/u);
      return line.value;
    }
    async function call() {
      const frame: unknown = JSON.parse(await next());
      assert.ok(validEvent(frame) && frame.event.type === "host_call");
      const { call_id, command } = frame.event;
      assert.ok(command.type === "on_node" && command.host_id === node.route.host_id);
      return { command: command.command, reply(result: HostResult) {
        const reply = { version: frame.version, id: frame.id, command: { type: "host_reply", call_id, result } };
        assert.ok(validRequest(reply));
        child.stdin.write(JSON.stringify(reply) + "\n");
      } };
    }
    async function finish(kill = false) {
      if (kill) assert.ok(child.kill("SIGKILL"));
      else child.stdin.end();
      assert.ok((await lines.next()).done, "Unexpected extra broker frame");
      await closed;
      if (kill) assert.equal(child.signalCode, "SIGKILL", stderr);
      else assert.equal(child.exitCode, 0, stderr);
      return stderr;
    }
    return { next, call, finish };
  }
  return { run, sessions };
}

for (const outcome of ["observed", "unknown"] as const) {
  test(`lost steer on the promoted writer is ${outcome} with ${outcome === "observed" ? "its original" : "a rebound"} receipt`,
    { timeout: 45_000 }, async t => {
      const directory = await mkdtemp(join(tmpdir(), "writer-promotion-"));
      t.after(() => rm(directory, { recursive: true, force: true }));
      const primary = join(directory, "primary", "data"), standby = join(directory, "standby", "data");
      const node = peer();
      node.route.owner_epoch = 2;
      node.route.coordinator_id = randomUUID();
      const { run, sessions } = driver(t, directory, node);
      const { targets, assignmentId } = writerPlan(node.route, node.plan);
      const offer = run();
      assert.deepEqual(JSON.parse(await offer.next()), targets);
      assert.equal(await offer.finish(), "");
      const authority = run("authority");
      assert.deepEqual(JSON.parse(await authority.next()), { ready: true, epoch: 1, coordinator_id: node.route.coordinator_id });
      assert.equal(appliedPosition(primary), 0);
      const fresh = run("fresh");
      let previous: EffectChallenge | undefined;
      for (const target of targets) {
        const prepare = await fresh.call();
        assert.deepEqual(prepare.command, { type: "prepare", target });
        node.clock.value = Date.now();
        const challenge = node.challenge(target);
        prepare.reply({ type: "prepared", challenge });
        const apply = await fresh.call();
        assert.deepEqual(apply.command, { type: "apply", challenge });
        const receipt = node.consume(challenge);
        if (target.action === "pi_steer") { previous = challenge; break; }
        apply.reply({ type: "applied", receipt });
      }
      assert.equal(await fresh.finish(true), "");
      assert.deepEqual(node.applied.map(item => item.target.action), ["place_link", "start_pi", "pi_prompt", "pi_steer"]);
      const lost = node.applied[3];
      assert.ok(lost && previous);
      const head = appliedPosition(primary), sequence = lastPiSequence(primary);
      assert.ok(head && sequence > 0 && !existsSync(standby));

      const promote = run("promote");
      const { operations, value } = report(await promote.next());
      assert.equal(await promote.finish(), "");
      assert.ok("epoch" in value && value.epoch === 3 && "late_owner_denied" in value && value.late_owner_denied === true);
      assert.ok("sealed_head" in value && value.sealed_head === head && "applied" in value && value.applied === head);
      assert.ok("pi_seq" in value && value.pi_seq === sequence && "route" in value);
      assert.ok(value.route && typeof value.route === "object" && "connection_id" in value.route && typeof value.route.connection_id === "string");
      assert.notEqual(value.route.connection_id, node.route.connection_id);
      const route = { ...node.route, connection_id: value.route.connection_id, owner_epoch: 4 };
      assert.deepEqual(value.route, route);
      assert.notEqual((await stat(sessionDatabasePath(primary))).ino, (await stat(sessionDatabasePath(standby))).ino);
      assert.equal(appliedPosition(standby), head);
      assert.equal(lastPiSequence(standby), sequence);
      assert.deepEqual(operations.map(op => op.key), targets.map(target => target.key));
      const before = operations[3]?.ordinals[0];
      assert.ok(before && before.disposition === "attempting" && before.ordinal === lost.target.ordinal);
      assert.equal(before.challengeDigest, lost.challenge_digest);
      assert.deepEqual(before.effect?.target, lost.target);
      assert.equal(before.effect?.proof, undefined);
      const held = (await unfinishedEffects(standby)).recovery.coding.holds;
      assert.ok("holds" in value);
      assert.deepEqual(value.holds, held);
      assert.ok(held.some(hold => hold.reason === "uncertain_operation"));
      const claims = held.filter(hold => hold.reason === "protected_claim");
      assert.ok(claims.length > 0);

      await denyOldOwner(await sessions(), { type: "apply", challenge: previous });
      const inspect = run("inspect");
      const check = await inspect.call(), target = { ...lost.target, route };
      assert.deepEqual(check.command, { type: "inspect_effect", target });
      check.reply({ type: "inspected", target, receipt: outcome === "observed" ? lost : { ...lost, target } });
      const result = report(await inspect.finish());
      assert.ok("assignmentId" in result.value && result.value.assignmentId === assignmentId);
      assert.deepEqual(result.operations.slice(0, 3), operations.slice(0, 3));
      assert.equal(result.operations.length, 4);
      const correction = result.operations[3], after = correction?.ordinals[0];
      assert.ok(correction && after && correction.ordinals.length === 1);
      assert.equal(correction.key, lost.target.key);
      assert.equal(after.dispatchId, before.dispatchId);
      assert.equal(after.epoch, "2");
      assert.equal(after.disposition, outcome);
      assert.deepEqual(after.effect?.target, lost.target);
      assert.deepEqual(after.effect?.proof, outcome === "observed" ? lost.proof : undefined);
      assert.deepEqual(after.receiptRefs, outcome === "observed" ? [lost.receipt_id] : []);
      assert.deepEqual(after.verificationRefs, []);
      const recovery = (await unfinishedEffects(standby)).recovery;
      assert.ok(recovery.applied && recovery.applied > head && recovery.pi_seq > sequence);
      assert.equal(appliedPosition(primary), head);
      assert.equal(lastPiSequence(primary), sequence);
      assert.deepEqual(recovery.coding.holds.filter(hold => hold.reason === "protected_claim"), claims);
      assert.equal(recovery.coding.holds.some(hold => hold.reason === "uncertain_operation"), outcome === "unknown");
      assert.equal(recovery.coding.holds.filter(hold => hold.reason === "unverified_outcome").length, outcome === "observed" ? 4 : 3);
      assert.equal(node.applied.length, 4);
      assert.equal(await authority.finish(), "");
      t.diagnostic(JSON.stringify({ head, sequence, inspected: recovery.applied, key: correction.key, ordinal: after.ordinal,
        oldOwnerDenied: value.late_owner_denied, disposition: after.disposition, holds: recovery.coding.holds.map(hold => hold.reason) }));
    });
}
