import assert from "node:assert/strict";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { changeScopes } from "../src/coding/admission.js";
import { codingDigest } from "../src/coding/records.js";
import { beginFenceDrain, completeCodingDrain } from "../src/coding/scopes.js";
import type { CodingOperatorAction } from "../src/generated/CodingOperatorAction.js";
import type { CodingCommand } from "../src/generated/CodingCommand.js";
import type { CodingAdmissionPlan } from "../src/generated/CodingAdmissionPlan.js";
import { intakeConfig, openCoding, request, spec } from "./fixtures/coding-runtime.js";
import { coordinatorWorld } from "./fixtures/coordinator-world.js";
import { LegacyTasks } from "./fixtures/state-storage.js";

test("chat with no policy refuses a managed or draining cwd before accepting input", { timeout: 30_000 }, async t => {
  const world = await coordinatorWorld(t, async ([home]) => {
    const app = await openCoding(join(home, "state"));
    try {
      const drain = await beginFenceDrain(app.tasks, app.authority, spec("project-id").scopes);
      await completeCodingDrain(app.tasks, app.authority, drain, { token: drain.token, observedAt: Date.now(),
        inventoryRef: "verified", quiescent: true });
      await beginFenceDrain(app.tasks, app.authority, [{ type: "checkout", key: "/fixture/project-checkout" }]);
    } finally { await app.close(); }
  });
  const context = { instructions: "", origin_host_id: null, cwd: "/fixture/PROJECT-ID/src", hosts: [] };
  await world.script("Unplanned", Array.from({ length: 3 }, () => ({ text: "Wrongly admitted." })));
  const chat = await world.exchange({ type: "chat", ...context, input: "Unplanned", model: null });
  const steer = await world.exchange({ type: "main_input", context: { ...context, cwd: "/fixture/project-checkout" },
    input_id: randomUUID(), mode: "steer", input: "Unplanned" });
  const [created] = await world.exchange({ type: "create_sidechat", title: "Fixture", charter: "Check the project." });
  assert.equal(created?.type, "sidechat");
  const side = await world.exchange({ type: "sidechat_input", context, conversation_id: created.sidechat.conversation_id,
    input_id: randomUUID(), mode: "follow_up", input: "Unplanned" });
  for (const frames of [chat, steer, side]) {
    assert.equal(frames[0]?.type, "failure");
    assert.match(frames[0].message, /requires coding admission/);
    assert.equal(frames.some(event => event.type === "input_accepted"), false);
  }
  await world.script("ordinary", [{ text: "Unrelated work." }]);
  assert.ok((await world.cli(0, ["chat", "ordinary"])).some(event => event.type === "answer" && event.text === "Unrelated work."));
});

function chatPlan(origin: Extract<CodingAdmissionPlan["origin"], { type: "chat" }>) {
  const coordinator = randomUUID(), requestId = randomUUID(), head = "7".repeat(40);
  const input = request(requestId, "base");
  input.cause = { ...input.cause, coordinator, origin: "chat" };
  const plan: CodingAdmissionPlan = { origin, request: input,
    change: { forge: "example.invalid", baseRepositoryId: "base", headRepositoryId: "base", baseRef: "main", branch: "feature",
      checkout: "demo:private", pullNumber: 12, head, partition: "team", intent: "repair", evidenceId: "case", evidenceVersion: "v1", state: "open" },
    responders: [{ type: "unixOwner" }], observedAt: Date.now(), expiresAt: Date.now() + 60_000 };
  return { coordinator, requestId, head, input, plan };
}

test("a private Unix request admits the pinned successor without running the predecessor's queued input", { timeout: 30_000 }, async t => {
  const heldTaskId = randomUUID();
  const { coordinator, requestId, head, input, plan } = chatPlan({ type: "chat", project: "demo", heldTaskId });
  const world = await coordinatorWorld(t, async ([home]) => {
    const state = join(home, "state"), app = await openCoding(state);
    try {
      await app.session.commit(async tx => {
        const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
        (await tx.doc(LegacyTasks)).tasks.push({ id: heldTaskId, conversation_id: String(conversation.id), title: "Prior work", outcome: "Wait",
          model: null, summary: "", state: { state: "open" }, agents: [], worker: { state: "unassigned" }, updated_at: 1,
          sources: [{ provider: "github", account: "example", thread_id: "old" }], pending: [{ id: "old", content: "Do not run" }] });
      }, context);
      const drain = await beginFenceDrain(app.tasks, app.authority, changeScopes(input, plan.change));
      await completeCodingDrain(app.tasks, app.authority, drain, { token: drain.token, observedAt: Date.now(), inventoryRef: "private", quiescent: true });
    } finally { await app.close(); }
    await writeFile(join(state, "coordinator-id"), coordinator);
    await appendFile(join(home, "agent.toml"), intakeConfig({ coordinator, plans: [plan] }));
  });
  const [view] = await world.exchange({ type: "coding", command: { type: "inspect" } });
  assert.ok(view?.type === "coding_result" && view.result.type === "inspect");
  const { lane, epoch } = view.result;
  const command = { type: "request", coordinator, lane, epoch, project: "demo", head, effect: "repair", requestId,
    digest: codingDigest(["agent.coding.plan", 1, plan.origin, input, plan.change]) } as const;
  const [accepted] = await world.exchange({ type: "coding", command });
  assert.ok(accepted?.type === "coding_result" && accepted.result.type === "request" && accepted.result.match.type === "created");
  assert.doesNotMatch(JSON.stringify(accepted), /private-grant|demo:private|Do not run/);
  const tasks = await world.tasks();
  assert.deepEqual(tasks.find(task => task.id === heldTaskId)?.pending.map(item => item.id), ["old"]);
  assert.deepEqual(tasks.map(task => task.worker.state), ["unassigned", "unassigned"]);
  assert.deepEqual(JSON.parse(await readFile(world.queue, "utf8")), {});
});

test("service and bridge bind the native request to the same plan as the owner without starting a worker", { timeout: 30_000 }, async t => {
  const { coordinator, requestId, head, input, plan } = chatPlan({ type: "chat", project: "demo" });
  const world = await coordinatorWorld(t, async ([home]) => {
    const state = join(home, "state");
    await writeFile(join(state, "coordinator-id"), coordinator);
    await appendFile(join(home, "agent.toml"), intakeConfig({ coordinator, plans: [plan], localOperator: true }));
  });
  const run = async (command: CodingCommand, native = false) => {
    const frames = await world.exchange(native ? { type: "native", request: { type: "coding", command } } : { type: "coding", command });
    assert.deepEqual(frames.map(frame => frame.type).slice(1), ["done"]);
    assert.doesNotMatch(JSON.stringify(frames), /demo:private|private-brief|private-grant|fixture-owner/);
    return frames[0];
  };
  const view = await run({ type: "inspect" }, true);
  assert.ok(view?.type === "coding_result" && view.result.type === "inspect", JSON.stringify(view));
  assert.equal(view.result.coordinator, coordinator);
  assert.deepEqual(view.result.work, []);
  const { lane, epoch } = view.result;
  const operate = async (action: CodingOperatorAction) => {
    const event = await run({ type: "operate", coordinator, lane, epoch, action });
    assert.ok(event?.type === "coding_result" && event.result.type === "operate", JSON.stringify(event));
    return event.result.outcome;
  };
  const requestIds = [requestId];
  const drain = async () => {
    const start = await operate({ type: "beginDrain", requestIds });
    assert.equal(start.type, "draining");
    const { token, since } = start;
    const inventory = { token, since, inventoryRef: "isolated", observedAt: Date.now(), quiescent: true };
    const complete = (patch: Partial<typeof inventory>) => operate({ type: "completeDrain", requestIds, inventory: { ...inventory, ...patch } });
    assert.deepEqual(await complete({ quiescent: false }), { type: "blocked", reason: "Inventory does not prove quiescence" });
    assert.deepEqual(await complete({ token: randomUUID() }), { type: "blocked", reason: "Stale coding drain" });
    assert.deepEqual(await complete({ observedAt: since - 1 }), { type: "blocked", reason: "Scope inventory predates the drain" });
    assert.deepEqual(await complete({ observedAt: Date.now() + 60_000 }), { type: "blocked", reason: "Scope inventory is from the future" });
    assert.deepEqual(await operate({ type: "completeDrain", requestIds, inventory }), { type: "managed" });
    return () => operate({ type: "release", requestIds, inventory: { ...inventory, observedAt: Date.now(), inventoryRef: "verified" } });
  };
  assert.equal((await run({ type: "operate", coordinator, lane: randomUUID(), epoch, action: { type: "disable" } }))?.type, "failure");
  assert.deepEqual(await operate({ type: "disable" }), { type: "disabled" });
  const release = await drain();
  assert.deepEqual(await release(), { type: "legacy" });
  const releaseLive = await drain();
  const command = { type: "request", coordinator, lane, epoch, project: "demo", head, effect: "repair", requestId,
    digest: codingDigest(["agent.coding.plan", 1, plan.origin, input, plan.change]) } as const;
  assert.equal((await run({ ...command, digest: "f".repeat(64) }))?.type, "failure");
  assert.equal((await run({ ...command, lane: randomUUID() }, true))?.type, "failure");
  assert.deepEqual(await run(command), { type: "coding_result", result: { type: "request", match: { type: "held" } } });
  assert.deepEqual(await operate({ type: "enable" }), { type: "enabled" });
  const [accepted, retry] = await Promise.all([run(command), run(command, true)]);
  assert.ok(accepted?.type === "coding_result" && accepted.result.type === "request" && accepted.result.match.type === "created", JSON.stringify(accepted));
  assert.deepEqual(retry, accepted);
  const { parentId } = accepted.result.match;
  assert.deepEqual(await operate({ type: "disable" }), { type: "disabled" });
  assert.deepEqual(await releaseLive(), { type: "blocked", reason: "Cannot release a live coding lead" });
  assert.deepEqual(await operate({ type: "beginDrain", requestIds }), { type: "blocked", reason: "Coding scope is already managed" });
  const pause = await run({ type: "control", input: { coordinator, lane, epoch, parentId, requestId: randomUUID(),
    expectedActivation: 1, expectedControlVersion: 0, expectedRevision: 1, action: "pause" } }, true);
  assert.deepEqual(pause, { type: "coding_result", result: { type: "control", controlVersion: 1 } });
  const paused = await run({ type: "inspect" });
  assert.ok(paused?.type === "coding_result" && paused.result.type === "inspect");
  assert.deepEqual(paused.result.work.map(row => [row.parentId, row.state]), [[parentId, "paused"]]);
  const duplicate = await world.exchange({ type: "main_input", input_id: requestId, mode: "steer", input: "Not a second dispatch" });
  assert.equal(duplicate[0]?.type, "failure");
  assert.deepEqual((await world.tasks()).map(task => [task.id, task.worker.state]), [[parentId, "unassigned"]]);
  assert.deepEqual(JSON.parse(await readFile(world.queue, "utf8")), {});
  await world.script("unrelated-fixture", [{ text: "Ordinary response." }]);
  assert.ok((await world.cli(0, ["chat", "unrelated-fixture"])).some(item => item.type === "answer" && item.text === "Ordinary response."));
});
