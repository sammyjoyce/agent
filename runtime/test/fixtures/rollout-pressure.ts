import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineTask } from "@earendil-works/pi-durable";
import { admitCoding, codingTaskId } from "../../src/coding/admission.js";
import type { CodingAuthority } from "../../src/coding/authority.js";
import { codingOpen } from "../../src/coding/records.js";
import type { CodingRequest } from "../../src/generated/CodingRequest.js";
import type { TaskStore } from "../../src/tasks.js";
import { request } from "./coding-runtime.js";

/** Fill the other 63 places with inert supervisors. No extra managed grant or writer is needed. */
export async function loadReservations(tasks: TaskStore, authority: CodingAuthority, canary: CodingRequest) {
  const batch = (name: string, size: number) => {
    const input = request(name, ...Array.from({ length: size }, (_, i) => name + i));
    input.cause.coordinator = canary.cause.coordinator;
    return input;
  };
  const excess = batch("oversized", 17), last = batch("excess", 1);
  const reserved = async () => (await tasks.session.snapshot(codingOpen, context))?.assignments;
  const protectedIds = await reserved();
  assert.equal(protectedIds?.length, 1);
  await assert.rejects(admitCoding(tasks, authority, excess), /malformed coding request/);
  assert.deepEqual(await reserved(), protectedIds);
  const canaryId = await admitCoding(tasks, authority, canary);
  for (const [index, size] of [16, 16, 16, 14].entries()) await admitCoding(tasks, authority, batch("batch-" + index + "-", size));
  const full = await reserved();
  assert.equal(full?.length, 64);
  await assert.rejects(admitCoding(tasks, authority, last), /assignment limit/);
  assert.deepEqual(await reserved(), full);
  assert.equal(await admitCoding(tasks, authority, canary), canaryId);
  const saved = await tasks.list();
  for (const rejected of [excess, last]) assert.ok(!saved.some(item => item.id === codingTaskId(rejected.cause)));
}

/** Unregistered kinds stay blocked and exercise the real bridge graph truncation, not a hand-built frame. */
export async function loadGraph(tasks: TaskStore) {
  const blocked = defineTask<null, { phase: "wait" }, null>({ name: "fixture.blocked", version: 1, initial: () => ({ phase: "wait" }),
    abort: async () => {}, phases: { wait: async () => {} } });
  const large = await tasks.create({ title: "L".repeat(1024 * 1024), outcome: "Oversized legacy work" });
  const conversation = await tasks.conversation(large.conversation_id);
  await tasks.session.commit(async tx => {
    await tx.createTask(blocked, null, { ownership: { kind: "conversation" }, conversationId: conversation.id });
    const other = await tx.createConversation({ ownership: { kind: "ownerless" } });
    const taskId = await tx.createTask(blocked, null, { ownership: { kind: "conversation" }, conversationId: other.id });
    for (let i = 0; i < 501; ++i) {
      await tx.createTask(blocked, null, { ownership: { kind: "task", taskId }, conversationId: other.id });
    }
  }, context);
}
