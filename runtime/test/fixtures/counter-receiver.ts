import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfirmGate } from "../../src/failover/owner-gate.js";
import type { CodingRoute } from "../../src/generated/CodingRoute.js";
import type { EffectChallenge } from "../../src/generated/EffectChallenge.js";
import type { EffectReceipt } from "../../src/generated/EffectReceipt.js";
import type { HostCommand } from "../../src/generated/HostCommand.js";
import { validRequest } from "../../src/protocol.js";
import { FakeClock } from "./background-runtime.js";
import { openCounter } from "./coding-counter.js";

export function counterRoute(epoch: number | null = 1): CodingRoute {
  return { version: 1, coordinator_id: "11111111-1111-4111-8111-111111111111", owner_epoch: epoch,
    host_id: "fixture-counter", profile: "portable", connection_id: randomUUID(),
    endpoint: { socket_sha256: "a".repeat(64), instance_id: "22222222-2222-4222-8222-222222222222" } };
}

export function counterLog(directory: string) {
  const path = join(directory, "receiver.jsonl");
  const entries: string[] = existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
  const receipts: EffectReceipt[] = [];
  for (const line of entries) {
    if (!line.startsWith("{")) continue;
    const receipt: unknown = JSON.parse(line);
    const frame = { version: 1, id: 1, command: { type: "host_reply", call_id: randomUUID(), result: { type: "applied", receipt } } };
    assert.ok(validRequest(frame) && frame.command.type === "host_reply" && frame.command.result.type === "applied");
    receipts.push(frame.command.result.receipt);
  }
  return { events: entries.filter(line => !line.startsWith("{")), receipts };
}

export type CounterFrame = Extract<HostCommand, { type: "prepare" | "apply" | "inspect_effect" }>;
type Options = {
  route?: CodingRoute;
  confirm?: (round: number) => Promise<void>;
  frame?: (command: CounterFrame, respond: () => void, callId: string) => void;
  consumed?: (receipt: EffectReceipt, callId: string) => void;
  cancel?: () => void;
  inspectOnly?: boolean;
  wrap?: Parameters<typeof openCounter>[1]["wrap"];
};

/** Every Apply is counted. The disposable receiver deliberately does not deduplicate a second send. */
export async function counterFixture(directory: string, options: Options = {}) {
  const route = options.route ?? counterRoute();
  const epoch = route.owner_epoch;
  const record = (event: string) => appendFileSync(join(directory, "receiver.jsonl"), event + "\n");
  const clock = new FakeClock();
  const boot = randomUUID();
  const holder = "fixture-owner";
  let round = 0;
  const gate = epoch === null ? undefined : new ConfirmGate({ epoch, holder, onFenced: () => {}, link: {
    async command(command) {
      assert.deepEqual(command, { op: "confirm", holder, epoch });
      record("confirm");
      await options.confirm?.(++round);
      return { result: "accepted", state: { kind: "active", epoch, holder, head: 0 } };
    },
    record: async () => assert.fail(), log: async () => assert.fail(), putBlob: async () => assert.fail(), getBlob: async () => assert.fail(),
  } });
  let issued: EffectChallenge | undefined;
  const app = await openCounter(directory, { route, requestId: 1, clock, ...(gate && { gate }),
    ...(options.wrap && { wrap: options.wrap }), ...(options.inspectOnly && { inspectOnly: true }),
    ...(options.cancel && { cancel: options.cancel }),
    emit(request, callId, envelope) {
      assert.ok(envelope.type === "on_node" && envelope.host_id === route.host_id);
      const command = envelope.command;
      assert.ok(command.type === "prepare" || command.type === "apply" || command.type === "inspect_effect");
      record(command.type);
      const expires_at_ms = clock.now() + 10_000;
      const respond = () => {
        if (command.type === "prepare") {
          issued = { target: command.target, nonce: randomUUID(), receiver_boot: boot, expires_at_ms };
          app.hosts.reply(request, callId, { type: "prepared", challenge: structuredClone(issued) });
        } else if (command.type === "apply") {
          assert.deepEqual(command.challenge, issued);
          const { target, nonce, receiver_boot } = command.challenge;
          const receipt = { target, receiver_boot, challenge_digest: createHash("sha256").update(nonce).digest("hex"), receipt_id: randomUUID() };
          record(JSON.stringify(receipt));
          if (options.consumed) options.consumed(receipt, callId);
          else app.hosts.reply(request, callId, { type: "applied", receipt });
        } else {
          const receipt = counterLog(directory).receipts.find(item => item.target.key === command.target.key) ?? null;
          app.hosts.reply(request, callId, { type: "inspected", target: command.target, receipt });
        }
      };
      if (options.frame) options.frame(command, respond, callId);
      else respond();
    },
  });
  return { ...app, route, nonce: () => issued?.nonce, log: () => counterLog(directory) };
}
