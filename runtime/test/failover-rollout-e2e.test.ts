import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { codingTaskId } from "../src/coding/admission.js";
import { unfinishedEffects } from "../src/failover/inspect.js";
import { codingDigest, operationKey } from "../src/coding/records.js";
import type { CodingAdmissionPlan } from "../src/generated/CodingAdmissionPlan.js";
import type { CodingCommand } from "../src/generated/CodingCommand.js";
import type { CodingOperatorAction } from "../src/generated/CodingOperatorAction.js";
import { OWNER_FENCED_EXIT } from "../src/generated/owner-fenced-exit.js";
import { intakeConfig, producer, request } from "./fixtures/coding-runtime.js";
import { exists, type PromotedReceipt } from "./fixtures/failover-hosts.js";
import { sessionPath } from "./fixtures/failover-state.js";
import { failoverWorld, type CoordinatorHost, type FailoverWorld } from "./fixtures/failover-world.js";
import { ChatLoad } from "./fixtures/rollout-chat.js";

const stock = process.env.AGENT_ROLLOUT_STOCK;

async function refused(world: FailoverWorld, host: CoordinatorHost, command: CodingCommand) {
  const [failure, end] = await world.request(host, { type: "coding", command });
  assert.ok(failure?.type === "failure" && failure.code === "invalid_request", JSON.stringify(failure));
  assert.equal(end?.type, "done");
}

async function deniedLegacy(world: FailoverWorld, host: CoordinatorHost, cwd: string, conversation: string) {
  const id = randomUUID();
  const input = "forbidden-" + id;
  await world.script(input, [{ text: "Unexpected legacy admission" }]);
  const frames = await world.request(host, { type: "sidechat_input", conversation_id: conversation, mode: "follow_up", input_id: id, input,
    context: { instructions: "", origin_host_id: null, cwd, hosts: [] } });
  assert.ok(frames.some(event => (event.type === "failure" || event.type === "input_rejected") && /requires coding admission/.test(event.message)), JSON.stringify(frames));
  assert.ok(!frames.some(event => event.type === "input_accepted"));
  assert.equal(world.saved(host, id), 0);
}

async function incompatibleBuild(world: FailoverWorld, stockConfig: string) {
  const { owner } = world;
  const archive = join(world.directory, "rollback-archive");
  const create = world.launch(owner, ["backup", "create", archive], "");
  assert.equal(await create.exited, 0, create.errors());
  await writeFile(join(owner.home, "agent.toml"), stockConfig);
  await rename(join(owner.home, "upgraded"), join(owner.home, "stock"));
  const restore = world.launch(owner, ["backup", "restore", archive, join(world.directory, "restored")], "");
  assert.notEqual(await restore.exited, 0);
  assert.match(restore.errors(), /backup format|minimum_reader/);
  const serve = world.starting(owner);
  assert.notEqual(await serve.exited, 0);
  assert.match(serve.errors(), /is not a coordinator ID/);
  assert.equal(await world.bound(owner), false);
}

function plan(coordinator: string, project: string): CodingAdmissionPlan {
  const input = request(randomUUID(), project);
  input.cause.origin = "chat";
  input.cause.coordinator = coordinator;
  return { request: input, origin: { type: "chat", project },
    change: { forge: "example.invalid", baseRepositoryId: project, headRepositoryId: project, baseRef: "main", branch: "feature",
      checkout: "/fixture/" + project, pullNumber: 12, head: "7".repeat(40), partition: "team", intent: "repair", evidenceId: "case", evidenceVersion: "v1", state: "open" },
    responders: [{ type: "unixOwner" }], observedAt: Date.now(), expiresAt: Date.now() + 120_000 };
}

async function clients(world: FailoverWorld, host: CoordinatorHost, pressure = false) {
  const read = async (rich: boolean) => {
    const [event, end] = await world.request(host, rich ? { type: "native", request: { type: "task_graph", graph_version: 1 } } : { type: "read_task_graph" });
    assert.equal(end?.type, "done");
    assert.ok(event?.type === "task_graph", JSON.stringify(event));
    const { graph } = event;
    assert.ok(graph.nodes.length <= 500);
    assert.ok(Buffer.byteLength(JSON.stringify(graph)) <= 1024 * 1024);
    assert.ok(Buffer.byteLength(JSON.stringify({ version: 1, id: 1, event })) < 4 * 1024 * 1024);
    if (pressure) {
      assert.ok(graph.omitted > 0 && graph.omitted_work === 1);
      if (rich) assert.equal(graph.nodes.length, 499);
    }
    return graph;
  };
  const legacy = await read(false), rich = await read(true);
  assert.ok(legacy.omitted > 0 && legacy.nodes.every(({ state }) =>
    state.status !== "waiting_signal" && !(state.status === "waiting" && state.policy === "any")));
  assert.ok(rich.nodes.some(node => node.kind.type === "other" && node.kind.name === "agent.coding.reconcile" && node.state.status === "waiting_signal"));
}

async function connect(world: FailoverWorld) {
  const invoke = async (command: CodingCommand) => {
    const [reply, end] = await world.request(world.owner, { type: "coding", command });
    assert.equal(end?.type, "done");
    assert.ok(reply?.type === "coding_result", JSON.stringify(reply));
    return reply.result;
  };
  const inspect = async () => {
    const view = await invoke({ type: "inspect" });
    assert.equal(view.type, "inspect");
    return view;
  };
  const { coordinator, lane, epoch } = await inspect(), address = { coordinator, lane, epoch };
  const operate = async (action: CodingOperatorAction) => {
    const result = await invoke({ type: "operate", ...address, action });
    assert.equal(result.type, "operate");
    return result.outcome;
  };
  const admit = async ({ request, origin, change }: CodingAdmissionPlan) => {
    assert.equal(origin.type, "chat");
    const result = await invoke({ type: "request", ...address, requestId: request.cause.requestId, project: origin.project,
      head: change.head, effect: change.intent, digest: codingDigest(["agent.coding.plan", 1, origin, request, change]) });
    assert.equal(result.type, "request");
    return result.match;
  };
  return { invoke, address, inspect, operate, admit };
}

test("released upgrades, promotion and rollback preserve legacy chat and the managed lead", { timeout: 240_000 }, async t => {
  const world = await failoverWorld(t, { runtimeEntry: "./rollout-runtime.js", async prepareOwner(state) {
    if (stock) await writeFile(join(state, "..", "stock"), stock);
    const fixture = new URL("../../test/fixtures/rollout/schema-3.sqlite.gz", import.meta.url);
    await writeFile(sessionPath(state), gunzipSync(await readFile(fixture)), { mode: 0o600 });
  } });
  const { owner, standby } = world;
  const path = join(owner.home, "agent.toml");
  const config = await readFile(path, "utf8");
  const enrolled = await world.enroll();
  assert.equal(enrolled.checkpoint.through, 0);
  await world.serve(owner);
  const chat = new ChatLoad(world);
  let effect: { key: string; receiptId: string; target: string; ordinal: number; choice: string };
  async function handover(from: CoordinatorHost, to: CoordinatorHost) {
    const record = await world.record();
    assert.ok(record?.state.kind === "active" && record.state.holder === from.holder);
    await chat.redirect(to);
    const result = await world.receipt<PromotedReceipt>(to, "promote", "--replace-epoch", String(record.state.epoch), "--wait", "60");
    assert.deepEqual(result.evidence, { kind: "released" });
    assert.equal(await from.serving?.exited, OWNER_FENCED_EXIT);
    assert.equal(result.recovery.applied, result.sealed_head);
    assert.equal(result.coding_quarantined, to === standby);
    await world.serve(to);
    await chat.progress(4);
    await chat.replay(to);
    t.diagnostic(`Released to ${to.name} at epoch ${result.epoch}, head ${result.sealed_head}, ${result.recovery.coding.assignments} assignments`);
    return result;
  }
  try {
    await chat.progress(5);
    const [tasks] = await world.request(owner, { type: "list_tasks" });
    assert.ok(tasks?.type === "tasks" && tasks.tasks.length === 1);
    const [prior] = tasks.tasks;
    assert.equal(prior?.title, "Stock readback");
    if (stock) assert.equal((await world.logEntries())[0]?.versions.application, "0.1.0");
    await world.join();
    await world.follow();
    await handover(owner, standby);
    const upgrade = await world.record();
    assert.equal(upgrade?.minimum_reader, 2);
    assert.equal((await world.logEntries()).at(-1)?.versions.application, "0.2.0");
    if (stock) {
      const old = world.launch(owner, ["failover", "promote", "--replace-epoch", String(upgrade.state.epoch), "--wait", "0"], "");
      assert.notEqual(await old.exited, 0);
      assert.match(old.errors(), /minimum_reader|unsupported_reader/);
      assert.equal((await world.record())?.state.epoch, upgrade.state.epoch);
      await rename(join(owner.home, "stock"), join(owner.home, "upgraded"));
    }
    const primary = plan(world.id, "orchard"), other = plan(world.id, "garden"), canary = plan(world.id, "canary");
    const stage = () => {
      const plans = [primary, other, canary].map(plan => ({ ...plan, observedAt: Date.now(), expiresAt: Date.now() + 120_000 }));
      return writeFile(path, intakeConfig({ coordinator: world.id, plans, localOperator: true }) + config);
    };
    await stage();
    await handover(standby, owner);
    const before = await connect(world);
    const requestIds = [primary.request.cause.requestId, other.request.cause.requestId];
    const drain = await before.operate({ type: "beginDrain", requestIds });
    assert.equal(drain.type, "draining");
    const [created] = await world.request(owner, { type: "create_sidechat", title: "Orchard", charter: "Inspect the orchard checkout." });
    assert.ok(created?.type === "sidechat");
    const conversation = created.sidechat.conversation_id;
    await deniedLegacy(world, owner, primary.change.checkout, conversation);
    const inventory = { token: drain.token, since: drain.since, inventoryRef: "before", observedAt: Date.now(), quiescent: true };
    assert.deepEqual(await before.operate({ type: "completeDrain", requestIds, inventory }), { type: "managed" });
    const accepted = await before.admit(primary);
    assert.equal(accepted.type, "created");
    await world.until(async () => (await before.inspect()).work[0]?.state === "waiting", "parked supervisor");
    await chat.progress(3);
    await clients(world, owner);
    async function advance(command: string, done: string) {
      await writeFile(join(owner.home, command), command);
      await world.until(async () => {
        const error = join(owner.home, "producer-error");
        if (await exists(error)) assert.fail(await readFile(error, "utf8"));
        return exists(join(owner.home, done));
      }, command, undefined, 60_000);
    }
    await advance("pressure", "full");
    await chat.progress(2);
    const result = await handover(owner, standby);
    assert.equal(result.recovery.coding.assignments, 64);
    assert.equal(result.recovery.coding.holds.length, 65);
    assert.ok(result.recovery.coding.holds.every(item => item.reason === "protected_claim"));
    await clients(world, standby);
    await deniedLegacy(world, standby, primary.change.checkout, conversation);
    const fenced = world.starting(owner);
    assert.equal(await fenced.exited, OWNER_FENCED_EXIT, fenced.errors());
    assert.equal(await world.bound(owner), false);
    await stage();
    await handover(standby, owner);
    const current = await connect(world);
    assert.deepEqual(await current.admit(primary), accepted);
    assert.deepEqual(await current.operate({ type: "disable" }), { type: "disabled" });
    assert.deepEqual(await current.admit(other), { type: "held" });
    const work = (await current.inspect()).work.find(item => item.assignmentId === accepted.assignmentId);
    assert.ok(work && work.assignmentId === accepted.assignmentId);
    const [question] = work.questions;
    assert.ok(question, JSON.stringify(work));
    const reply = { parentId: accepted.parentId, assignmentId: accepted.assignmentId, requestId: "rollout-answer", decisionId: question.decisionId,
      expectedVersion: question.version, digest: question.digest, expectedRevision: 1, choice: "approveOnce" } as const;
    await refused(world, owner, { type: "respondDecision", input: { ...reply, ...before.address } });
    await refused(world, owner, { type: "respondDecision", input: { ...reply, ...current.address, expectedVersion: question.version + 1 } });
    const answer = () => current.invoke({ type: "respondDecision", input: { ...reply, ...current.address } });
    const claim = await answer();
    assert.equal(claim.type, "respondDecision");
    assert.equal(claim.status, "pending");
    const target = codingDigest([producer.attempt, producer.incarnation, "fixture-turn", "fixture-question"]);
    const key = operationKey({ coordinator: world.id, assignmentId: accepted.assignmentId, cause: question.decisionId, slot: "answer", target });
    effect = { key, receiptId: claim.receiptId, target, ordinal: 1, choice: reply.choice };
    await world.until(async () => (await current.inspect()).work.some(item => item.assignmentId === accepted.assignmentId && item.state === "waiting"), "answer reconciliation", undefined, 30_000);
    assert.deepEqual(await answer(), { ...claim, status: "resolved" });
    const release = () => current.operate({ type: "release", requestIds, inventory: { ...inventory, observedAt: Date.now(), inventoryRef: "after" } });
    assert.deepEqual(await release(), { type: "blocked", reason: "Cannot release a live coding lead" });
    await deniedLegacy(world, owner, primary.change.checkout, conversation);
    await chat.progress(3);
    const canaryId = codingTaskId(canary.request.cause);
    const control = (action: "stop" | "pause", version: number) => current.invoke({ type: "control", input: { ...current.address, action, parentId: canaryId,
      requestId: randomUUID(), expectedRevision: 1, expectedActivation: 1, expectedControlVersion: version } });
    assert.deepEqual(await control("pause", 0), { type: "control", controlVersion: 1 });
    const held = (await current.inspect()).work.find(item => item.parentId === canaryId);
    assert.equal(held?.state, "paused");
    assert.deepEqual(held.controls, ["stop"]);
    assert.deepEqual(await control("stop", 1), { type: "control", controlVersion: 2 });
    assert.equal((await current.inspect()).work.find(item => item.parentId === canaryId)?.state, "stopping");
    await advance("reconcile", "retired");
    await deniedLegacy(world, owner, primary.change.checkout, conversation);
    assert.deepEqual(await release(), { type: "legacy" });
    assert.deepEqual(await current.admit(primary), accepted);
    await chat.legacy(primary.change.checkout);
    const [saved] = await world.request(owner, { type: "read_task", task_id: prior.id });
    assert.ok(saved?.type === "task" && saved.task.title === prior.title);
    await advance("graph", "loaded");
    await clients(world, owner, true);
    await chat.progress(3);
  } finally { await chat.stop(); }
  await chat.replayAll();
  assert.equal(await world.stop(owner), 0);
  assert.equal((await world.follow()).applied, (await world.record())?.state.head);
  for (const host of [owner, standby]) {
    const { recovery } = await unfinishedEffects(host.state);
    const { assignments, operations, claims, holds } = recovery.coding;
    t.diagnostic(JSON.stringify({ host: host.name, assignments, operations, claims, holds: holds.length, reasons: [...new Set(holds.map(item => item.reason))] }));
    assert.equal(assignments, 64);
    assert.equal(operations, 1);
    assert.equal(holds.filter(item => item.reason === "protected_claim").length, 63);
    assert.deepEqual(holds.map(item => item.reason).filter(reason => reason !== "protected_claim"), ["stop_debt", "stop_debt"]);
  }
  const ledger = (await readFile(join(owner.home, "consumed.jsonl"), "utf8")).trim().split("\n");
  assert.equal(ledger.length, 1, "the receiver consumed the answer once");
  const [consumed] = ledger;
  assert.ok(consumed);
  assert.partialDeepStrictEqual(JSON.parse(consumed), { subject: effect, inputDigest: codingDigest([codingDigest("Run checks?"), effect.choice]) });
  const stats = await chat.verify();
  t.diagnostic("rollout " + JSON.stringify(stats));
  // Five Linux runs alongside failover tests reached 1,679 ms p95 and 29,629 ms peak while seeding. Allow 3x, rounded up.
  assert.ok(stats.p95 <= 5_250, `ordinary turn p95: ${stats.p95} ms`);
  const peak = Math.max(...stats.timings);
  assert.ok(peak <= 89_000, `slowest ordinary turn: ${peak} ms`);
  if (stock) await incompatibleBuild(world, config);
});
