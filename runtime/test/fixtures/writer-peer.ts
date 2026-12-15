import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { EffectChallenge } from "../../src/generated/EffectChallenge.js";
import type { EffectProof } from "../../src/generated/EffectProof.js";
import type { EffectReceipt } from "../../src/generated/EffectReceipt.js";
import type { EffectTarget } from "../../src/generated/EffectTarget.js";
import { FakeClock } from "./background-runtime.js";
import type { WriterPlan } from "./coding-writer.js";
import { counterRoute } from "./counter-receiver.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

export function writerPeer(correction: "pi_steer" | "pi_follow_up" = "pi_steer") {
  const route = { ...counterRoute(null), host_id: "fixture-portable" };
  const clock = new FakeClock(Date.now());
  const plan: WriterPlan = { launch_id: randomUUID(), session_id: randomUUID(), expires_at_ms: clock.now() + 120_000,
    place_link: hash("placement"), start_pi: hash("start"), pi_prompt: hash("synthetic primary"), [correction]: hash("synthetic correction") };
  const receiver_boot = randomUUID(), boot_id = randomUUID(), incarnation = randomUUID();
  const birth = (pid: number) => ({ pid, boot_id, start_ticks: 100 + pid });
  const applied: EffectReceipt[] = [];
  function proof({ action, attempt_id, route }: EffectTarget): EffectProof {
    assert.ok(plan.session_id);
    switch (action) {
      case "place_link": return { type: "placed", launch_id: attempt_id, incarnation, host_id: route.host_id, instance_id: route.endpoint.instance_id,
        session_id: "session:" + randomUUID(), window_id: "window:" + randomUUID(), block_id: "block:" + randomUUID(), revision: 1,
        server: birth(1), link: birth(2), binding_digest: hash("full placement") };
      case "start_pi": return { type: "started", launch_id: attempt_id, incarnation, session_id: plan.session_id, child: birth(3),
        session_file_digest: hash("session file"), containment_digest: hash("containment") };
      case "pi_prompt": case "pi_steer": case "pi_follow_up": return { type: "input", incarnation, session_id: plan.session_id,
        disposition: action === "pi_prompt" ? "started" : "queued" };
      case "counter": assert.fail("Counter is not a writer grant");
      default: action satisfies never; assert.fail();
    }
  }
  function challenge(target: EffectTarget): EffectChallenge {
    return { target, receiver_boot, nonce: randomUUID(), expires_at_ms: clock.now() + 10_000 };
  }
  function consume({ target, nonce }: EffectChallenge): EffectReceipt {
    const receipt = { target, receiver_boot, challenge_digest: hash(nonce), receipt_id: randomUUID(), proof: proof(target) };
    applied.push(receipt);
    return structuredClone(receipt);
  }
  return { route, plan, clock, challenge, consume, applied };
}
