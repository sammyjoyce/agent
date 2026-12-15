import { ROOT_CONVERSATION_ID, type Tx } from "@earendil-works/pi-durable";
import type { CodingChange } from "../generated/CodingChange.js";
import type { CodingRequest } from "../generated/CodingRequest.js";
import type { ScheduledJob } from "../generated/ScheduledJob.js";
import type { ScheduledOccurrence } from "../generated/ScheduledOccurrence.js";
import { scheduledTaskId } from "../scheduled.js";
import { nativeConversationId, type TaskStore } from "../tasks.js";
import { admitChangeIn } from "./admission.js";
import type { CodingAuthority } from "./authority.js";
import { codingDigest } from "./records.js";

export type JobDecision =
  | { type: "native"; stillPermitted(): boolean }
  | { type: "held" }
  | { type: "managed"; authority: CodingAuthority; request: CodingRequest; change: CodingChange; stillPermitted(): boolean };

export const jobHeld = "This job occurrence is held";

export function sameJob(occurrence: ScheduledOccurrence, applied: ScheduledJob | undefined) {
  return applied !== undefined && applied.schedules.some(schedule => schedule.id === occurrence.schedule_id) &&
    codingDigest(applied) === codingDigest(occurrence.job);
}

async function actorReceivedOccurrence(tx: Tx, tasks: TaskStore, occurrence: ScheduledOccurrence) {
  const owners = await tasks.sourceLinksIn(tx, [{ provider: "scheduled_jobs", account: "local", thread_id: occurrence.job.id }]);
  for (const owner of owners) {
    const task = await tasks.findIn(tx, owner.task_id);
    if (!task || (task.scheduled_run && "manual:" + task.scheduled_run.request_id === occurrence.id) ||
        task.pending.some(input => input.id === occurrence.id) ||
        await tx.submissionByRequest(nativeConversationId(task.conversation_id), occurrence.id)) return true;
  }
  return false;
}

function requestBindsOccurrence(request: CodingRequest, occurrence: ScheduledOccurrence, applied: ScheduledJob | undefined) {
  return request.cause.origin === "job" && request.cause.requestId === occurrence.id && request.mode === "codingOnly" &&
    request.destination === ROOT_CONVERSATION_ID.toString() && occurrence.job.delivery_sidechat === undefined && sameJob(occurrence, applied);
}

export async function admitJobIn(tx: Tx, tasks: TaskStore, decision: Exclude<JobDecision, { type: "native" }>,
  occurrence: ScheduledOccurrence, applied: ScheduledJob | undefined) {
  if (decision.type === "held") return;
  const { request, authority, change } = decision;
  if (!requestBindsOccurrence(request, occurrence, applied) || await tasks.findIn(tx, scheduledTaskId(occurrence.id)) ||
      await actorReceivedOccurrence(tx, tasks, occurrence) || decision.stillPermitted() !== true) return;
  const stage = await admitChangeIn(tx, tasks, authority, request, change);
  const saved = stage.result.type === "replayed" ? stage.result.original : stage.result;
  return { stage, parentId: saved.type === "created" || saved.type === "joined" ? saved.parentId : undefined };
}
