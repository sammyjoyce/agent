import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { assignmentIn, codingDigest, CodingError } from "../src/coding/records.js";
import { handoffStatus, recordHandoff } from "../src/coding/handoff.js";
import type { CodingCondition } from "../src/generated/CodingCondition.js";
import type { CodingHandoffState } from "../src/generated/CodingHandoffState.js";
import { openCoding, request } from "./fixtures/coding-runtime.js";
import { binding, node } from "./fixtures/scheduled-runtime.js";
import { fixtureModel } from "./model.js";

const armed = { type: "armed", next: "draftReply" } as const;
const result = { resultId: codingDigest("verification"), artifactDigest: codingDigest("artifact") };
const verified = { type: "verified", result } as const;

async function setup(t: TestContext, mixed = true) {
  const directory = await mkdtemp(join(tmpdir(), "coding-handback-"));
  let app = await openCoding(directory);
  t.after(async () => {
    try { await app.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const input = request();
  if (mixed) input.mode = "mixed";
  const parentId = await app.admit(input);
  const [producer] = (await app.parent(parentId)).assignments; assert.ok(producer);
  await app.parked(producer.id);
  const condition: CodingCondition = { parentId, producerId: producer.id, revision: 1, activation: 1, writerGeneration: 1,
    principal: input.cause.principal, destination: input.destination, grantRef: input.grantRef, isolation: input.isolation,
    subject: producer.spec.subject, predicate: producer.spec.predicate };
  return {
    get app() { return app; }, parentId, condition,
    change(state: Exclude<CodingHandoffState, { type: "admitted" }>, patch: Partial<CodingCondition> = {}) {
      return recordHandoff(app.tasks, app.authority, { condition: { ...condition, ...patch }, state });
    },
    async reopen() { await app.close(); app = await openCoding(directory); },
  };
}

for (const early of [true, false]) {
  test(`result ${early ? "before" : "after"} its condition survives restart and queues one native continuation`, async t => {
    const state = await setup(t);
    const { change, condition, parentId } = state;
    await change(early ? verified : armed);
    assert.deepEqual((await state.app.tasks.get(parentId)).pending, []);
    await state.reopen();
    assert.deepEqual((await state.app.parent(parentId)).handoffs, [{ condition, state: early ? verified : armed }]);
    await Promise.all([change(armed), change(verified), change(verified), change(armed)]);
    const original = await state.app.tasks.get(parentId);
    assert.equal(original.pending.length, 1);
    const [delivery] = original.pending; assert.ok(delivery);
    assert.match(delivery.content, /draft/i);
    assert.ok(delivery.content.includes(result.artifactDigest));
    assert.ok(!JSON.stringify(original).includes(condition.grantRef));
    assert.equal(await handoffStatus(state.app.tasks, condition), "pending");
    assert.equal((await state.app.session.inspect(context)).submissions.length, 0);
    await state.reopen();
    await change(verified);
    assert.deepEqual((await state.app.tasks.get(parentId)).pending, original.pending);
    await assert.rejects(change({ type: "armed", next: "summarize" }), CodingError);
    await assert.rejects(change({ type: "verified", result: { ...result, artifactDigest: codingDigest("different") } }), CodingError);
    assert.equal(state.app.faux.state.callCount, 0);
  });
}

test("a pending result resumes one actual Pi input and replays do not submit another", { timeout: 15_000 }, async t => {
  const state = await setup(t);
  const { change, condition, parentId } = state;
  await change(armed);
  await change(verified);
  await state.reopen();
  const { tasks, faux, session } = state.app;
  const recipient = await tasks.get(parentId);
  const [input] = recipient.pending; assert.ok(input);
  const conversation = await tasks.conversation(recipient.conversation_id);
  await tasks.selection(parentId, fixtureModel);
  await tasks.dispatch(parentId, { ...node, cwd: "/workspace/example" }, async () => ({ type: "spawned", binding }));
  faux.setResponses([fauxAssistantMessage("The reply is drafted, not sent.")]);
  tasks.useActorExecution({ available: () => true, extensions: () => [], bind: () => () => {},
    call: async () => { throw new Error("The handoff must not run a host command"); } });
  try {
    const start = await tasks.ensureActor({ task_id: parentId });
    assert.equal(start.state, "started");
    await start.exit;
    assert.equal(await handoffStatus(tasks, condition), "answered");
    await change(verified);
    await change(armed);
    assert.deepEqual((await tasks.get(parentId)).pending, []);
    assert.equal(faux.state.callCount, 1);
    const native = await session.commit(tx => tx.submissionByRequest(conversation.id, input.id), context);
    assert.ok(native?.type === "input" && native.status === "done");
    assert.equal(native.requestId, input.id);
  } finally { await tasks.detachActors(); }
  await state.reopen();
  assert.equal(await handoffStatus(state.app.tasks, condition), "answered");
});

test("a stale, foreign or redirected proof cannot resume the native parent", async t => {
  const { change, parentId, app } = await setup(t);
  await change(armed);
  for (const patch of [{ revision: 2 }, { activation: 2 }, { writerGeneration: 2 }, { principal: "other" },
    { destination: "different" }, { isolation: "public" }, { grantRef: "new" }, { predicate: "other" }, { subject: "moved" }]) {
    await assert.rejects(change(verified, patch), CodingError);
  }
  await app.tasks.setDeliveryConversation(parentId, "different");
  await assert.rejects(change(verified), CodingError);
  assert.deepEqual((await app.tasks.get(parentId)).pending, []);
  assert.equal((await app.parent(parentId)).handoffs?.[0]?.state.type, "armed");
});

test("recovery holds delivery when a verified handoff loses its producer backlink", async t => {
  const state = await setup(t);
  await state.change(verified);
  await state.app.session.commit(async tx => {
    const producer = await assignmentIn(tx, state.condition.producerId);
    producer.proofRefs = [];
  }, context);
  await state.reopen();
  await assert.rejects(state.change(armed), /incomplete history/u);
  assert.deepEqual((await state.app.tasks.get(state.parentId)).pending, []);
});

test("a coding-only parent never receives a native continuation", async t => {
  const { app, change, parentId } = await setup(t, false);
  await assert.rejects(change(armed), CodingError);
  await assert.rejects(change(verified), CodingError);
  assert.deepEqual((await app.tasks.get(parentId)).pending, []);
});
