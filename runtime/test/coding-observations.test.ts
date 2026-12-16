import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { CodingObservations, type ObservationCall } from "../src/coding/observations.js";
import type { AnomalyPage } from "../src/generated/AnomalyPage.js";
import type { HostResult } from "../src/generated/HostResult.js";
import { counterRoute } from "./fixtures/counter-receiver.js";

function reader(call: ObservationCall) {
  const route = counterRoute(null), { host_id, endpoint } = route;
  const observations = new CodingObservations(call);
  observations.register({ host_id, name: "fixture", home_directory: "/isolated", agent_program: "/fixture", rex_server: null,
    coordinator: null, launch: { config: null, state_dir: null, runtime: null, instructions: null, model: null },
    capabilities: { coding_version: 1, coding_endpoint: endpoint, resume_agent: false, browser: false,
      browser_user_tabs: false, browser_screenshots: false, browser_profiles: false } });
  observations.connect(new Set([host_id]), [route]);
  const target = { route, assignment_id: "a".repeat(64), writer_generation: 1, observation_id: randomUUID(), attempt_id: randomUUID() };
  const description = { type: "described", target, observed_at_ms: Date.now(), rex_api_revision: 18,
    available_inspections: 1, containment_verified: false } as const;
  const binding = { host_id, rex_instance_id: endpoint.instance_id, session_id: "session:" + randomUUID(),
    window_id: "window:" + randomUUID(), block_id: "block:" + randomUUID() };
  const signal = new AbortController().signal;
  return { observations, description, binding, signal,
    read: () => observations.anomaly({ ...description, anomaly_version: 1 }, binding, { offset: 40, max_bytes: 16 }, signal) };
}

test("old peers, invalid windows and stale endpoints get no anomaly calls", async () => {
  let calls = 0;
  const { observations, description, binding, signal, read } = reader(async () => { calls++; assert.fail(); });
  const tail = { max_bytes: 16, offset: null };
  assert.deepEqual(await observations.anomaly(description, binding, tail, signal), { type: "incomplete", reason: "refused" });
  for (const changed of [{ max_bytes: 0 }, { max_bytes: 4097 }, { offset: 1.5 }, { offset: -1 }, { offset: 2 ** 32 }]) {
    const result = await observations.anomaly({ ...description, anomaly_version: 1 }, binding, { ...tail, ...changed }, signal);
    assert.deepEqual(result, { type: "incomplete", reason: "refused" });
  }
  observations.connect(new Set(), []);
  assert.deepEqual(await read(), { type: "incomplete", reason: "placement" });
  assert.equal(calls, 0);
});

test("anomalies reject skipped, oversized and inconsistent pages without exposing a private transport failure", async () => {
  const page: AnomalyPage = { start: 40, end: 56, total: 100, line_breaks: 1, tail: ["partial"] };
  for (const patch of [{ start: 41 }, { end: 40 }, { end: 57 }, { total: 55 }, { line_breaks: 17 }, { line_breaks: 9 }]) {
    const { read } = reader(async command => {
      assert.ok(command.type === "on_node" && command.command.type === "read_anomaly");
      return { type: "observed", subscription: command.command.subscription, sequence: 0, update: { type: "anomaly", page: { ...page, ...patch } } };
    });
    assert.deepEqual(await read(), { type: "incomplete", reason: "gap" });
  }
  for (const outcome of ["sequence", "binding", "size", "disconnect"] as const) {
    const { read } = reader(async (command): Promise<HostResult> => {
      assert.ok(command.type === "on_node" && command.command.type === "read_anomaly");
      const { subscription, page: request } = command.command;
      if (request.type === "start") {
        assert.deepEqual(command.command, { type: "read_anomaly", subscription, page: { type: "start", offset: 40, max_bytes: 16 } });
        return { type: "observed", subscription, sequence: 0, update: { type: "anomaly", page } };
      }
      assert.deepEqual(command.command, { type: "read_anomaly", subscription, page: { type: "next", offset: 56, max_bytes: 16 } });
      if (outcome === "disconnect") throw new Error("private-payload");
      const second = { ...page, start: 56, end: 72, total: outcome === "size" ? 101 : 100 };
      return { type: "observed", subscription: outcome === "binding" ? { ...subscription, block_id: "block:" + randomUUID() } : subscription,
        sequence: outcome === "sequence" ? 57 : 56, update: { type: "anomaly", page: second } };
    });
    const first = await read();
    assert.ok(first.type === "anomaly" && first.next);
    assert.deepEqual(await first.next(), { type: "incomplete", reason: outcome === "disconnect" ? "disconnected" : "gap" });
  }
});
