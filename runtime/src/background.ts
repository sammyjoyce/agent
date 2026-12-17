import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, defineEntry, defineTask, LiveDoc, ROOT_CONVERSATION_ID, type Harness, type Registry,
  type ConversationId, type HarnessInspection, type NextTaskState, type Task, type TaskId as NativeTaskId, type TaskInspection, type TaskRecord, type Tx } from "@earendil-works/pi-durable";
import { afterChangeCommit } from "./coding/admission.js";
import { admitJobIn, jobHeld, sameJob, type JobDecision } from "./coding/job-intake.js";
import type { BackgroundCadence } from "./generated/BackgroundCadence.js";
import type { BackgroundCheckpoint } from "./generated/BackgroundCheckpoint.js";
import type { BackgroundSettings } from "./generated/BackgroundSettings.js";
import type { BackgroundStatus } from "./generated/BackgroundStatus.js";
import type { BackgroundTaskInput } from "./generated/BackgroundTaskInput.js";
import type { BackgroundTriggerKey } from "./generated/BackgroundTriggerKey.js";
import type { BackgroundWork } from "./generated/BackgroundWork.js";
import type { InputBlockReason } from "./generated/InputBlockReason.js";
import type { OccurrencePlan } from "./generated/OccurrencePlan.js";
import type { ScheduledJob } from "./generated/ScheduledJob.js";
import type { ScheduledOccurrence } from "./generated/ScheduledOccurrence.js";
import type { ScheduledJobStatus } from "./generated/ScheduledJobStatus.js";
import type { JobSchedule } from "./generated/JobSchedule.js";
import type { JobSyncReport } from "./generated/JobSyncReport.js";
import type { JobRunReceipt } from "./generated/JobRunReceipt.js";
import type { JobExecution } from "./generated/JobExecution.js";
import type { JobExecutionState } from "./generated/JobExecutionState.js";
import type { RuntimeCommand } from "./generated/RuntimeCommand.js";
import { TaskError, TaskStore } from "./tasks.js";
import { ScheduledReconciliationPending, scheduledTaskId } from "./scheduled.js";

type Trigger = { key: BackgroundTriggerKey; generation: number; revision: string;
  task: NativeTaskId<null> | null; cursor: number | null; last: number | null; next: number | null; enabled: boolean;
  error: string | null; error_scope: "plan" | "work" | null };
type QueuedWork = { key: BackgroundTriggerKey; work: BackgroundWork };
type JobPreparation = { type: "replay"; receipt: JobRunReceipt } | { type: "admit"; occurrence: ScheduledOccurrence };
type RunReference = { task: NativeTaskId<null>; request_id: string; schedule_id: string; scheduled_at: number; revision: string;
  actor_task_id?: string; managed_task_id?: string };
type Lane = { id: string; active: NativeTaskId<null> | null; pending: QueuedWork[]; actor_task_id: string | null; last_run?: RunReference };
type State = { triggers: Trigger[]; lanes: Lane[]; jobs: ScheduledJob[] };
const State = defineDoc<State>({ kind: "agent.background", scope: "session", version: 1,
  initial: () => ({ triggers: [], lanes: [], jobs: [] }), checkpointWhen: () => true });
type NativeTask = Task<BackgroundTaskInput, BackgroundCheckpoint, null, object>;
/** Native indexed admission evidence; omitted from model context. */
export const JobRunReceiptEntry = defineEntry<JobRunReceipt>("agent.job_run");
const JobRunHold = defineEntry<string>("agent.job_run_held");

export type { JobDecision };
export type BackgroundCallbacks = {
  ready?(signal: AbortSignal): Promise<void>;
  plan(cadence: BackgroundCadence, after: number | null, now: number, signal: AbortSignal): Promise<OccurrencePlan>;
  refreshSources(signal: AbortSignal): Promise<void>;
  triageSources(signal: AbortSignal): Promise<void>;
  collectResources(signal: AbortSignal): Promise<void>;
  indexHistory(signal: AbortSignal): Promise<void>;
  codingJob?(occurrence: ScheduledOccurrence, signal?: AbortSignal): Promise<JobDecision>;
  jobActor?(job: ScheduledJob): Promise<string | undefined>;
  runJob(occurrence: ScheduledOccurrence, signal: AbortSignal, actorId: string): Promise<void>;
};

function key(value: BackgroundTriggerKey): string {
  return value.type === "builtin" ? JSON.stringify([value.type, value.name])
    : JSON.stringify([value.type, value.job_id, value.schedule_id]);
}
function laneId(value: BackgroundTriggerKey): string {
  return value.type === "builtin" ? key(value) : JSON.stringify([value.type, value.job_id]);
}
function same(left: BackgroundTriggerKey, right: BackgroundTriggerKey): boolean { return key(left) === key(right); }
function terminal(): NextTaskState<BackgroundCheckpoint, null> {
  return { status: "terminal", outcome: { status: "completed", result: null } };
}
function failure(error: unknown): string { return error instanceof Error ? error.message : "Background execution failed"; }
function restartLimited(record: TaskRecord<JsonValue, JsonValue, JsonValue> | undefined): record is TaskRecord<BackgroundTaskInput, JsonValue, JsonValue> {
  if (record?.kind !== "agent.background" || record.state.status !== "terminal" || record.state.outcome.status !== "faulted") return false;
  const detail = record.state.outcome.error.detail;
  return typeof detail === "object" && detail !== null && !Array.isArray(detail) && detail.reason === "restart_limit";
}
function isNewOccurrence(saved: Trigger, due: number) {
  return (saved.cursor === null || due > saved.cursor) && (saved.key.type !== "job" || saved.last === null || due > saved.last);
}
function catalogJobAtAdmission(state: State, scheduled: ScheduledJob) {
  return state.jobs?.find(job => job.id === scheduled.id) ?? scheduled;
}
function occurrenceId(value: BackgroundTriggerKey, scheduledAt: number): string {
  // A configuration revision diagnoses a run, but never creates a second occurrence.
  return createHash("sha256").update(JSON.stringify([key(value), scheduledAt])).digest("hex");
}
function unclaimedScheduledJobRun({ key, work }: QueuedWork, reference: RunReference | undefined, task: NativeTaskId<null>) {
  if (work.type !== "job" || key.type !== "job" || reference?.task !== task ||
      reference.actor_task_id !== undefined || reference.managed_task_id !== undefined) return;
  const { occurrence } = work;
  if (key.job_id !== occurrence.job.id || key.schedule_id !== occurrence.schedule_id || occurrence.id !== occurrenceId(key, occurrence.scheduled_at) ||
      reference.request_id !== occurrence.id || reference.schedule_id !== key.schedule_id || reference.scheduled_at !== occurrence.scheduled_at ||
      reference.revision !== occurrence.job.revision) return;
  return reference;
}
function revision(job: ScheduledJob, schedule: JobSchedule): string {
  return createHash("sha256").update(JSON.stringify([job.id, job.title, job.prompt,
    job.model.provider, job.model.model_id, job.model.reasoning, job.model.fast, job.timezone, job.cwd,
    job.delivery_sidechat ?? null,
    schedule.id, schedule.recurrence, schedule.focus, schedule.prompt])).digest("hex");
}
function selectedSchedule(job: ScheduledJob, request: Extract<RuntimeCommand, { type: "run_job" }>): JobSchedule {
  const schedule = request.schedule_id === null
    ? job.schedules.length === 1 ? job.schedules[0] : undefined
    : job.schedules.find((schedule) => schedule.id === request.schedule_id);
  if (schedule === undefined) throw new TaskError(request.schedule_id === null
    ? `Choose a schedule for ${job.id}: ${job.schedules.map((schedule) => schedule.id).join(", ")}`
    : `Unknown schedule for ${job.id}; choose ${job.schedules.map((schedule) => schedule.id).join(", ")}`);
  return schedule;
}

/** Sources and jobs share this single native Pi state machine and its durable timer. */
export class BackgroundScheduler {
  private readonly task: NativeTask;
  constructor(private readonly session: Harness, registry: Registry, private readonly tasks: TaskStore, private readonly callbacks: BackgroundCallbacks) {
    this.task = defineTask<BackgroundTaskInput, BackgroundCheckpoint, null>({
      name: "agent.background", version: 1,
      initial: (input) => input.type === "trigger" ? { phase: "tick", cursor: null } : { phase: "execute", attempt: 0 },
      phases: {
        tick: async (task, runtime, context) => {
          if (task.input.type !== "trigger") throw new Error("Background timer has execution input");
          await callbacks.ready?.(runtime.signal);
          runtime.signal.throwIfAborted();
          const input = task.input, observedAt = runtime.now();
          const cursor = task.state.checkpoint.cursor ?? (await this.session.snapshot(State, context))?.triggers
            .find((trigger) => same(trigger.key, input.key) && trigger.generation === input.generation)?.cursor ?? null;
          let plan: OccurrencePlan;
          try { plan = await callbacks.plan(input.cadence, cursor, observedAt, runtime.signal); }
          catch (error) {
            await runtime.commit(async (tx) => {
              const state = await tx.doc(State);
              const saved = state.triggers.find((trigger) => same(trigger.key, input.key));
              if (saved === undefined || !saved.enabled || saved.generation !== input.generation) return terminal();
              saved.error = failure(error); saved.error_scope = "plan"; saved.next = runtime.now() + 60_000;
              return { status: "sleeping", until: saved.next, checkpoint: { phase: "tick", cursor } };
            }, context);
            return;
          }
          await runtime.commit(async (tx) => {
            const state = await tx.doc(State);
            const saved = state.triggers.find((trigger) => same(trigger.key, input.key));
            if (saved === undefined || !saved.enabled || saved.generation !== input.generation || saved.cursor !== cursor) return terminal();
            if (saved.error_scope === "plan") { saved.error = null; saved.error_scope = null; }
            const due = plan.due;
            if (due !== null && isNewOccurrence(saved, due)) {
              let work: BackgroundWork;
              if (input.key.type === "builtin") work = { type: input.key.name };
              else {
                if (input.job === null) throw new Error("A job timer has no reviewed definition");
                const job = callbacks.codingJob ? catalogJobAtAdmission(state, input.job) : input.job;
                work = { type: "job", occurrence: { id: occurrenceId(input.key, due), job,
                  schedule_id: input.key.schedule_id, scheduled_at: due } };
              }
              await this.enqueueIn(tx, state, { key: input.key, work });
              saved.last = due;
            }
            const nextCursor = due ?? cursor ?? observedAt;
            saved.cursor = nextCursor; saved.next = plan.next;
            if (plan.next === null) return terminal();
            if (plan.next <= observedAt) throw new Error("Background planner returned a deadline that is already due");
            return { status: "sleeping", until: plan.next, checkpoint: { phase: "tick", cursor: nextCursor } };
          }, context);
        },
        execute: async (task, runtime, context) => {
          if (task.input.type !== "work") throw new Error("Background execution has timer input");
          await callbacks.ready?.(runtime.signal);
          runtime.signal.throwIfAborted();
          const input = task.input;
          try {
            switch (input.work.type) {
              case "sources": await callbacks.refreshSources(runtime.signal); break;
              case "source_triage": await callbacks.triageSources(runtime.signal); break;
              case "resources": await callbacks.collectResources(runtime.signal); break;
              case "history": await callbacks.indexHistory(runtime.signal); break;
              case "job":
              case "manual_job": {
                const occurrence = input.work.occurrence;
                const decision = await this.jobDecision(occurrence, runtime.signal);
                const memoized = await runtime.memo<string>("job_actor_task_id", context);
                if (decision.type !== "native" || decision.stillPermitted() !== true) {
                  let admission: Awaited<ReturnType<typeof admitJobIn>>;
                  await runtime.commit(async tx => {
                    const state = await tx.doc(State), lane = state.lanes.find(item => item.id === laneId(input.key));
                    if (lane?.active !== runtime.taskId) return terminal();
                    const reference = unclaimedScheduledJobRun(input, lane.last_run, runtime.taskId);
                    if (decision.type === "managed" && memoized === undefined && reference) {
                      admission = await admitJobIn(tx, tasks, decision, occurrence, state.jobs?.find(job => job.id === occurrence.job.id));
                      if (admission?.parentId !== undefined) reference.managed_task_id = admission.parentId;
                    }
                    const next = await this.finishIn(tx, state, input.key, runtime.taskId, admission?.parentId === undefined ? "held" : "completed");
                    runtime.signal.throwIfAborted();
                    if (admission?.parentId && decision.type === "managed" && decision.stillPermitted() !== true) throw new TaskError(jobHeld);
                    return next;
                  }, context);
                  if (admission) afterChangeCommit(tasks, admission.stage);
                  return;
                }
                let actorId = memoized !== undefined && !await this.session.commit((tx) => this.tasks.predatesConfinementIn(tx, memoized), context) ? memoized : undefined;
                if (actorId === undefined) {
                  // Work admitted before actor reuse still owns its original task.
                  const legacy = await this.session.commit(async (tx) =>
                    (await this.tasks.findIn(tx, scheduledTaskId(occurrence.id)))?.id, context);
                  const candidate = legacy ?? await this.actorCandidate(occurrence.job);
                  const created = await this.session.commit(async (tx) => {
                    const state = await tx.doc(State);
                    runtime.signal.throwIfAborted();
                    if (decision.stillPermitted() !== true) throw new TaskError(jobHeld);
                    const created = await this.actorIn(tx, state, occurrence.job, candidate, legacy !== undefined);
                    const reference = state.lanes.find((lane) => lane.id === laneId(input.key))?.last_run;
                    if (reference?.task === runtime.taskId) reference.actor_task_id = created.id;
                    return created;
                  }, context);
                  if (created.native !== undefined) this.tasks.rememberConversation(created.native);
                  actorId = memoized === undefined ? await runtime.memo("job_actor_task_id", created.id, context) : created.id;
                }
                runtime.signal.throwIfAborted();
                if (decision.stillPermitted() !== true) throw new TaskError(jobHeld);
                await callbacks.runJob(occurrence, runtime.signal, actorId);
                break;
              }
            }
          } catch (error) {
            if (runtime.signal.aborted) throw error;
            await runtime.commit(async (tx) => {
              const state = await tx.doc(State), saved = state.triggers.find((trigger) => same(trigger.key, input.key));
              if (saved !== undefined) { saved.error = failure(error); saved.error_scope = "work"; }
              // Retain the same admitted work. Its consumer reconciles its stable request identity.
              // An unanswered receipt is rechecked without invoking the actor.
              // Exponential backoff here stranded verified recoveries behind an
              // unrelated hour-long execution retry deadline. Real execution
              // failures retain their existing backoff and visible error.
              const delay = error instanceof ScheduledReconciliationPending ? 60_000
                : Math.min(3_600_000, 60_000 * 2 ** Math.min(task.state.checkpoint.attempt, 6));
              return { status: "sleeping", until: runtime.now() + delay,
                checkpoint: { phase: "execute", attempt: task.state.checkpoint.attempt + 1 } };
            }, context);
            return;
          }
          await runtime.commit(async (tx) => {
            const state = await tx.doc(State);
            // Polling and model judgment have separate durable lanes. Admit
            // judgment after a poll without holding the next source read open.
            if (input.work.type === "sources") await this.requestTriageIn(tx);
            return this.finishIn(tx, state, input.key, runtime.taskId);
          }, context);
        },
      },
      abort: async ({ input, memos }, runtime, context) => {
        await runtime.commit(async tx => {
          if (callbacks.codingJob && input.type === "work" && input.work.type === "job" && memos?.job_actor_task_id === undefined) {
            const state = await tx.doc(State), lane = state.lanes.find(item => item.id === laneId(input.key));
            if (unclaimedScheduledJobRun(input, lane?.last_run, runtime.taskId)) return this.finishIn(tx, state, input.key, runtime.taskId, "aborted");
          }
          return { status: "terminal", outcome: { status: "aborted" } };
        }, context);
      },
    });
    registry.install({ name: "background", tasks: [this.task] });
  }
  private async jobDecision(occurrence: ScheduledOccurrence, signal?: AbortSignal): Promise<JobDecision> {
    if (!this.callbacks.codingJob) return { type: "native", stillPermitted: () => true };
    const decision = await this.callbacks.codingJob(structuredClone(occurrence), signal);
    signal?.throwIfAborted();
    if (decision.type !== "managed") return decision;
    const plan = structuredClone({ request: decision.request, change: decision.change });
    await this.tasks.prepare();
    return { type: "managed", authority: decision.authority, stillPermitted: () => decision.stillPermitted(), ...plan };
  }
  private async finishIn(tx: Tx, state: State, key: BackgroundTriggerKey, task: NativeTaskId<null>,
    outcome: "completed" | "held" | "aborted" = "completed"): Promise<NextTaskState<BackgroundCheckpoint, null>> {
    const lane = state.lanes.find(item => item.id === laneId(key));
    if (lane?.active === task) {
      const pending = lane.pending.shift();
      lane.active = pending === undefined ? null : await this.createWorkIn(tx, pending);
    }
    const saved = state.triggers.find(trigger => same(trigger.key, key));
    if (outcome === "held") {
      if (saved) { saved.error = jobHeld; saved.error_scope = "work"; }
      return { status: "terminal", outcome: { status: "failed", error: { message: jobHeld } } };
    }
    if (saved?.error_scope === "work") { saved.error = null; saved.error_scope = null; }
    return outcome === "aborted" ? { status: "terminal", outcome: { status: "aborted" } } : terminal();
  }
  private async createWorkIn(tx: Tx, work: QueuedWork): Promise<NativeTaskId<null>> {
    // Work is conversation-owned, so replacing its timer cannot abort an admitted run.
    const task = await tx.createTask(this.task, { type: "work", ...work }, {
      ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true,
    });
    if (work.work.type === "job" || work.work.type === "manual_job") {
      const occurrence = work.work.occurrence;
      // Retain only a lookup reference. Pi remains authoritative for timing,
      // lifecycle and the exact submission's answer, including after reopen.
      const lane = this.laneIn(await tx.doc(State), laneId(work.key));
      if (lane.last_run?.request_id === occurrence.id) lane.last_run.task = task;
      else lane.last_run = { task, request_id: occurrence.id, schedule_id: occurrence.schedule_id,
        scheduled_at: occurrence.scheduled_at, revision: occurrence.job.revision };
    }
    return task;
  }
  async requestTriageIn(tx: Tx): Promise<void> {
    await this.enqueueIn(tx, await tx.doc(State), {
      key: { type: "builtin", name: "source_triage" }, work: { type: "source_triage" },
    });
  }
  private async enqueueIn(tx: Tx, state: State, work: QueuedWork): Promise<void> {
    const lane = this.laneIn(state, laneId(work.key));
    if (lane.active === null) { lane.active = await this.createWorkIn(tx, work); return; }
    if (work.work.type === "manual_job") { lane.pending.push(work); return; }
    const previous = lane.pending.findIndex((item) => item.work.type !== "manual_job" && same(item.key, work.key));
    if (previous < 0) lane.pending.push(work); else lane.pending[previous] = work;
  }
  private laneIn(state: State, identity: string): Lane {
    if (!state.lanes.some((item) => item.id === identity)) state.lanes.push({ id: identity, active: null, pending: [], actor_task_id: null });
    // Reacquire the committed document's draft after insertion. Mutating the
    // plain object passed to push would bypass Chord's tracked update.
    const lane = state.lanes.find((item) => item.id === identity);
    if (lane === undefined) throw new Error("Background admission lost its serial lane");
    lane.actor_task_id ??= null;
    return lane;
  }
  private async actorCandidate(job: ScheduledJob): Promise<string> {
    const lane = (await this.session.snapshot(State, BACKGROUND_CONTEXT))?.lanes.find((item) => item.id === JSON.stringify(["job", job.id]));
    return lane?.actor_task_id ?? await this.callbacks.jobActor?.(job) ?? scheduledTaskId("job:" + job.id);
  }
  private async actorIn(tx: Tx, state: State, job: ScheduledJob, candidate: string, legacy = false) {
    const lane = this.laneIn(state, JSON.stringify(["job", job.id]));
    const id = legacy ? candidate : lane.actor_task_id ?? candidate;
    const previous = await this.tasks.findIn(tx, id);
    if (previous !== undefined && !previous.sources.some((source) => source.provider === "scheduled_jobs" &&
        source.account === "local" && source.thread_id === job.id)) throw new TaskError("This task is not owned by the scheduled job");
    if (previous === undefined && id !== scheduledTaskId("job:" + job.id)) throw new TaskError("The scheduled job's owned actor is unavailable; reconcile its existing task");
    const replaced = await this.tasks.predatesConfinementIn(tx, id);
    const created = await this.tasks.createIn(tx, { id: replaced ? scheduledTaskId("confined:" + id) : id, title: job.title, outcome: job.prompt, model: job.model,
      job_id: job.id });
    if (replaced && lane.actor_task_id === id) lane.actor_task_id = created.id;
    lane.actor_task_id ??= created.id;
    return created;
  }
  private async receiptIn(tx: Tx, request: Extract<RuntimeCommand, { type: "run_job" }>): Promise<JobRunReceipt | undefined> {
    const saved = await tx.submissionByRequest(ROOT_CONVERSATION_ID, "job-run:" + request.request_id);
    let receipt: JobRunReceipt | undefined;
    if (saved !== undefined) {
      if (saved.type !== "write" || saved.status !== "done") throw new TaskError("The original job run admission needs reconciliation");
      const entry = await tx.entry(saved.entry);
      if (entry && JobRunHold.is(entry)) throw new TaskError(jobHeld);
      if (!entry || !JobRunReceiptEntry.is(entry)) throw new TaskError("The original job run receipt is unavailable");
      receipt = entry.data;
    } else {
      const previous = await this.tasks.findIn(tx, scheduledTaskId("manual:" + request.request_id));
      if (previous === undefined) return undefined;
      receipt = previous.scheduled_run;
    }
    if (receipt === undefined || receipt.request_id !== request.request_id || receipt.job_id !== request.job_id ||
        (request.schedule_id !== null && receipt.schedule_id !== request.schedule_id)) {
      throw new TaskError("This job run request identity already belongs to another selection");
    }
    return { ...receipt };
  }
  async start(settings: BackgroundSettings): Promise<BackgroundStatus> {
    await this.session.root(BACKGROUND_CONTEXT);
    await this.builtins(settings);
    if (settings.jobs !== null) await this.syncJobs(settings.jobs);
    this.session.resume();
    return this.status();
  }
  async runJob(request: Extract<RuntimeCommand, { type: "run_job" }>): Promise<JobRunReceipt> {
    if (request.request_id.trim().length === 0 || request.request_id.length > 128) throw new TaskError("A job run needs a stable request identity");
    const occurrenceId = "manual:" + request.request_id;
    await this.session.root(BACKGROUND_CONTEXT);
    const prepared = await this.session.commit(async (tx): Promise<JobPreparation> => {
      const receipt = await this.receiptIn(tx, request);
      if (receipt !== undefined) return { type: "replay", receipt };
      const job = (await tx.doc(State)).jobs.find((job) => job.id === request.job_id);
      if (job === undefined) throw new TaskError("Unknown scheduled job; list jobs to choose its readable ID");
      const schedule = selectedSchedule(job, request);
      return { type: "admit", occurrence: { id: occurrenceId, schedule_id: schedule.id, scheduled_at: Date.now(),
        job: { ...job, model: { ...job.model }, schedules: job.schedules.map((schedule) => ({ ...schedule })) } } };
    }, BACKGROUND_CONTEXT);
    if (prepared.type === "replay") { this.session.resume(); return prepared.receipt; }
    const { occurrence } = prepared;
    const decision = await this.jobDecision(occurrence);
    const candidate = decision.type === "native" && decision.stillPermitted() === true ? await this.actorCandidate(occurrence.job) : undefined;
    const result = await this.session.commit(async (tx) => {
      // Replay must work after the source file was edited or removed.
      const previous = await this.receiptIn(tx, request);
      if (previous !== undefined) return { receipt: previous };
      const state = await tx.doc(State), job = state.jobs.find((job) => job.id === request.job_id);
      const admission = decision.type === "native" ? undefined : await admitJobIn(tx, this.tasks, decision, occurrence, job);
      let native: ConversationId | undefined, receipt: JobRunReceipt | undefined;
      if (admission?.parentId !== undefined) {
        receipt = { request_id: request.request_id, task_id: admission.parentId, job_id: occurrence.job.id,
          schedule_id: occurrence.schedule_id, revision: occurrence.job.revision, admitted_at: Date.now() };
      } else if (decision.type === "native" && candidate !== undefined && decision.stillPermitted() === true &&
          (!this.callbacks.codingJob || sameJob(occurrence, job))) {
        if (job === undefined) throw new TaskError("Unknown scheduled job; list jobs to choose its readable ID");
        const schedule = selectedSchedule(job, request);
        const created = await this.actorIn(tx, state, job, candidate);
        native = created.native;
        receipt = { request_id: request.request_id, task_id: created.id, job_id: job.id,
          schedule_id: schedule.id, revision: job.revision, admitted_at: Date.now() };
        await this.enqueueIn(tx, state, { key: { type: "job", job_id: job.id, schedule_id: schedule.id },
          work: { type: "manual_job", occurrence: { id: occurrenceId, job, schedule_id: schedule.id, scheduled_at: receipt.admitted_at } } });
      }
      const entry = receipt === undefined ? await tx.appendEntry(JobRunHold, ROOT_CONVERSATION_ID, { data: request.request_id })
        : await tx.appendEntry(JobRunReceiptEntry, ROOT_CONVERSATION_ID, { data: receipt });
      await tx.createSubmission({ type: "write", status: "done", conversationId: ROOT_CONVERSATION_ID,
        requestId: "job-run:" + request.request_id, entry: entry.id });
      if (receipt && decision.type !== "held" && decision.stillPermitted() !== true) throw new TaskError(jobHeld);
      return { receipt, native, admission };
    }, BACKGROUND_CONTEXT);
    if (result.admission) afterChangeCommit(this.tasks, result.admission.stage);
    if (!result.receipt) throw new TaskError(jobHeld);
    if (result.native !== undefined) this.tasks.rememberConversation(result.native);
    this.session.resume();
    return result.receipt;
  }
  private async replaceIn(tx: Tx, state: State, key: BackgroundTriggerKey, revision: string,
    cadence: BackgroundCadence, job: ScheduledJob | null): Promise<NativeTaskId<null> | null> {
    const previous = state.triggers.find((item) => same(item.key, key));
    if (previous?.enabled && previous.revision === revision) return null;
    const old = previous?.task ?? null;
    const saved: Trigger = { key, generation: (previous?.generation ?? 0) + 1, revision,
      task: null, cursor: null, last: previous?.last ?? null, next: null, enabled: true, error: null, error_scope: null };
    saved.task = await this.createTimerIn(tx, { type: "trigger", key, generation: saved.generation, cadence, job });
    if (previous === undefined) state.triggers.push(saved); else Object.assign(previous, saved);
    return old;
  }
  private createTimerIn(tx: Tx, input: Extract<BackgroundTaskInput, { type: "trigger" }>): Promise<NativeTaskId<null>> {
    return tx.createTask(this.task, input, { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true });
  }
  private async replaceRestartLimitedIn(tx: Tx, triggers: readonly Trigger[], lane: Lane | undefined): Promise<boolean> {
    let replaced = false;
    for (const trigger of triggers) {
      const timer = trigger.task === null ? undefined : await tx.task(trigger.task);
      if (!restartLimited(timer) || timer.input.type !== "trigger") continue;
      trigger.task = await this.createTimerIn(tx, timer.input);
      replaced = true;
    }
    const work = lane?.active === null || lane?.active === undefined ? undefined : await tx.task(lane.active);
    if (lane !== undefined && restartLimited(work) && work.input.type === "work") {
      lane.active = await this.createWorkIn(tx, { key: work.input.key, work: work.input.work });
      replaced = true;
    }
    return replaced;
  }
  private async builtins(settings: BackgroundSettings): Promise<void> {
    const old = await this.session.commit(async (tx) => {
      const state = await tx.doc(State), retired: NativeTaskId<null>[] = [];
      const names: Extract<BackgroundTriggerKey, { type: "builtin" }>["name"][] = ["sources", "source_triage", "resources", "history"];
      for (const name of names) {
        const seconds = name === "resources" ? 300 : settings.poll_interval_seconds;
        // Both source callbacks own --no-sources semantics. The judgment timer
        // also resumes admitted work and due checks when polling cannot finish.
        const replaced = await this.replaceIn(tx, state, { type: "builtin", name }, JSON.stringify([seconds, settings.sources]),
          { type: "interval", seconds }, null);
        if (replaced !== null) retired.push(replaced);
      }
      return retired;
    }, BACKGROUND_CONTEXT);
    for (const id of old) await this.session.abortTask(id, BACKGROUND_CONTEXT);
  }
  async syncJobs(jobs: ScheduledJob[]): Promise<JobSyncReport> {
    const desired = new Set<string>(), ids = new Set<string>();
    for (const job of jobs) {
      if (ids.has(job.id)) throw new Error("Duplicate scheduled job identity");
      ids.add(job.id);
      for (const schedule of job.schedules) {
        const identity = key({ type: "job", job_id: job.id, schedule_id: schedule.id });
        if (desired.has(identity)) throw new Error("Duplicate scheduled job identity");
        desired.add(identity);
      }
    }
    await this.session.root(BACKGROUND_CONTEXT);
    const result = await this.session.commit(async (tx) => {
      const state = await tx.doc(State), old: NativeTaskId<null>[] = [];
      const before = state.jobs ?? [];
      const report: JobSyncReport = { added: 0, updated: 0, removed: before.filter((job) => !ids.has(job.id)).length, unchanged: 0 };
      for (const job of jobs) {
        const previous = before.find((saved) => saved.id === job.id);
        if (previous === undefined) report.added += 1;
        else if (previous.revision === job.revision) report.unchanged += 1; else report.updated += 1;
      }
      for (const trigger of state.triggers) {
        if (trigger.key.type !== "job" || !trigger.enabled || desired.has(key(trigger.key))) continue;
        trigger.enabled = false; trigger.generation += 1; trigger.next = null;
        if (trigger.task !== null) old.push(trigger.task);
        trigger.task = null;
      }
      for (const job of jobs) for (const schedule of job.schedules) {
        const identity: BackgroundTriggerKey = { type: "job", job_id: job.id, schedule_id: schedule.id };
        const replaced = await this.replaceIn(tx, state, identity, revision(job, schedule),
          { type: "calendar", schedule, timezone: job.timezone }, job);
        if (replaced !== null) old.push(replaced);
      }
      state.jobs = jobs;
      return { old, report };
    }, BACKGROUND_CONTEXT);
    // The generation commit fences old invocations before their asynchronous abort handlers run.
    for (const id of result.old) await this.session.abortTask(id, BACKGROUND_CONTEXT);
    return result.report;
  }
  async status(): Promise<BackgroundStatus> {
    const state = await this.session.snapshot(State, BACKGROUND_CONTEXT);
    const triggers = state?.triggers.filter((trigger) => trigger.enabled) ?? [];
    const errors = await this.errors(state);
    return { jobs: new Set(triggers.flatMap((trigger) => trigger.key.type === "job" ? [trigger.key.job_id] : [])).size,
      triggers: triggers.length, pending: state?.lanes.reduce((count, lane) => count + lane.pending.length + Number(lane.active !== null), 0) ?? 0,
      errors: (state?.triggers ?? []).flatMap((trigger) => {
        const message = errors.get(key(trigger.key));
        return message === undefined ? [] : [{ key: trigger.key, message }];
      }) };
  }
  private async errors(state: State | undefined, inspected?: HarnessInspection): Promise<Map<string, string>> {
    const inspection = inspected ?? await this.session.inspect(BACKGROUND_CONTEXT);
    const running = new Set(inspection.tasks.filter(task => task.record.kind === "agent.background" && task.state.kind === "running")
      .map(task => task.record.id));
    const blocked = new Map<NativeTaskId, Extract<TaskInspection["state"], { kind: "blocked" }>>();
    for (const task of inspection.tasks) if (task.record.kind === "agent.background" && task.state.kind === "blocked") {
      blocked.set(task.record.id, task.state);
    }
    const live = new Set(inspection.tasks.map(task => task.record.id)), ended = new Set<NativeTaskId>();
    for (const id of new Set([...(state?.triggers ?? []).map(trigger => trigger.task), ...(state?.lanes ?? []).map(lane => lane.active)])) {
      if (id !== null && !live.has(id) && restartLimited(await this.session.getTask(id, BACKGROUND_CONTEXT))) ended.add(id);
    }
    const errors = new Map<string, string>();
    for (const trigger of state?.triggers ?? []) {
      const lane = state?.lanes.find((item) => item.id === laneId(trigger.key));
      const named = [lane?.active ?? null, trigger.task].flatMap(id => id === null ? [] : [id]);
      const paused = named.map(id => blocked.get(id)).find(reason => reason !== undefined);
      // Keep the saved attempt's diagnostic, but do not publish it as current
      // while that exact work is executing. Job lanes are shared by schedules.
      const executing = lane?.active !== null && lane?.active !== undefined && running.has(lane.active) &&
        (trigger.key.type === "builtin" || lane.last_run?.task === lane.active && lane.last_run.schedule_id === trigger.key.schedule_id);
      let message = trigger.error_scope === "work" && executing ? null : trigger.error;
      if (paused !== undefined) message = `Background work is blocked by its native task definition (${paused.reason})`;
      else if (named.some(id => ended.has(id))) {
        message = trigger.key.type === "builtin" && trigger.key.name === "history"
          ? "History indexing is paused after repeated interruptions. Resume with beep-boop import retry-index."
          : "Background work is parked after repeated interrupted restarts; inspect its native task before retrying";
      }
      if (message !== null && message !== undefined) errors.set(key(trigger.key), message);
    }
    return errors;
  }
  async listJobs(inspected?: HarnessInspection): Promise<ScheduledJobStatus[]> {
    const state = await this.session.snapshot(State, BACKGROUND_CONTEXT);
    const errors = await this.errors(state, inspected);
    return (state?.jobs ?? []).map((job) => {
      const task_id = state?.lanes.find((lane) => lane.id === JSON.stringify(["job", job.id]))?.actor_task_id;
      return { job: structuredClone(job), ...(task_id === null || task_id === undefined ? {} : { task_id }),
      schedules: job.schedules.map((schedule) => {
      const trigger = state?.triggers.find((item) => item.key.type === "job" && item.key.job_id === job.id && item.key.schedule_id === schedule.id);
      return { schedule_id: schedule.id, next_at: trigger?.next ?? null, last_at: trigger?.last ?? null,
        error: trigger === undefined ? null : errors.get(key(trigger.key)) ?? null };
    }) };
    });
  }
  /** The current root generation must own, or block, this lane's admitted input. */
  private async actorGeneration(id: string, lane: Lane | undefined, inspection: HarnessInspection): Promise<{ generation: TaskInspection; schedule_id: string } | undefined> {
    if (lane?.active === null || lane?.active === undefined) return;
    const input = inspection.tasks.find(task => task.record.id === lane.active && task.record.kind === "agent.background")?.record.input;
    if (input === null || typeof input !== "object" || Array.isArray(input) || input.type !== "work") return;
    const key = input.key, work = input.work;
    if (key === null || typeof key !== "object" || Array.isArray(key) || key.type !== "job" || key.job_id !== id || typeof key.schedule_id !== "string" ||
      work === null || typeof work !== "object" || Array.isArray(work) || (work.type !== "job" && work.type !== "manual_job")) return;
    const occurrence = work.occurrence;
    if (occurrence === null || typeof occurrence !== "object" || Array.isArray(occurrence) || typeof occurrence.id !== "string") return;
    const requestId = occurrence.id;
    const actorId = (lane.last_run?.task === lane.active ? lane.last_run.actor_task_id : undefined) ?? lane.actor_task_id;
    if (actorId === null || actorId === undefined) return;
    const conversationId = await this.session.commit(async tx => {
      const actor = await this.tasks.findIn(tx, actorId);
      return actor?.sources.some(source => source.provider === "scheduled_jobs" && source.account === "local" && source.thread_id === id)
        ? actor.conversation_id : undefined;
    }, BACKGROUND_CONTEXT);
    if (conversationId === undefined) return;
    const conversation = await this.tasks.conversation(conversationId);
    const run = (await this.session.snapshot(LiveDoc, conversation.id, BACKGROUND_CONTEXT))?.run;
    if (run === undefined) return;
    const current = await this.session.commit(async tx => {
      const submission = await tx.submissionByRequest(conversation.id, requestId);
      return submission?.type === "input" && (submission.status === "queued" ||
        submission.status === "placed" && run.inputs.includes(submission.id)) ? run.taskId : undefined;
    }, BACKGROUND_CONTEXT);
    const generation = inspection.tasks.find(task => task.record.id === current && task.record.conversationId === conversation.id &&
      task.record.kind === "pi.generation" && task.record.owner === undefined && !task.record.background);
    return generation === undefined ? undefined : { generation, schedule_id: key.schedule_id };
  }
  async getJob(id: string): Promise<ScheduledJobStatus> {
    const inspection = await this.session.inspect(BACKGROUND_CONTEXT);
    let job = (await this.listJobs(inspection)).find((item) => item.job.id === id);
    if (job === undefined) throw new Error("Unknown scheduled job");
    const state = await this.session.snapshot(State, BACKGROUND_CONTEXT);
    const lane = state?.lanes.find((item) => item.id === JSON.stringify(["job", id]));
    const reference = lane?.last_run;
    const actorWork = await this.actorGeneration(id, lane, inspection);
    const blocked = actorWork?.generation.state.kind === "blocked" ? actorWork.generation.state.reason : undefined;
    if (blocked !== undefined) {
      const message = `Job model generation is blocked by its native task definition (${blocked})`;
      job = { ...job, schedules: job.schedules.map(schedule => schedule.schedule_id === actorWork?.schedule_id ? { ...schedule, error: message } : schedule) };
    }
    // Older state has no reference; never invent execution times from an
    // admission timestamp or present another occurrence's summary as its output.
    if (reference === undefined) return job;
    const live = inspection.tasks.find((item) => item.record.id === reference.task);
    const record = live?.record ?? await this.session.getTask(reference.task, BACKGROUND_CONTEXT);
    if (record === undefined) return job;
    const trigger = state?.triggers.find((item) => item.key.type === "job" && item.key.job_id === id && item.key.schedule_id === reference.schedule_id);
    let execution: JobExecutionState;
    if (blocked !== undefined && lane?.active === reference.task) execution = { status: "blocked", message: blocked };
    else if (live?.state.kind === "blocked") execution = { status: "blocked", message: live.state.reason };
    else if (live?.state.kind === "pending" || record.state.status === "pending") execution = { status: "queued" };
    else switch (record.state.status) {
      case "running": execution = { status: "running" }; break;
      case "waiting":
      case "completing": execution = { status: "waiting" }; break;
      case "sleeping": execution = record.state.until === undefined ? { status: "waiting" } : { status: "retrying", at: record.state.until,
        message: lane?.active === reference.task && trigger?.error_scope === "work" ? trigger.error : null }; break;
      case "terminal": {
        const outcome = record.state.outcome;
        execution = outcome.status === "completed" ? { status: "completed" }
          : outcome.status === "failed" ? { status: "failed", message: outcome.error.message }
          : outcome.status === "orphaned" ? { status: "blocked", message: outcome.reason ?? "Task definition unavailable" }
          : restartLimited(record) ? { status: "blocked", message: "restart_limit" satisfies InputBlockReason }
          : { status: "stopped" };
        break;
      }
    }
    const actor = reference.actor_task_id === undefined ? undefined : await this.tasks.get(reference.actor_task_id);
    let output: string | null = null;
    if (actor !== undefined) {
      const conversation = await this.tasks.conversation(actor.conversation_id);
      const answer = await this.session.commit(async (tx) => {
        const submission = await tx.submissionByRequest(conversation.id, reference.request_id);
        return submission?.type === "input" && submission.status === "done" ? tx.entry(submission.answer) : undefined;
      }, BACKGROUND_CONTEXT);
      if (answer !== undefined) {
        output = answer.model?.flatMap((message) => message.role !== "assistant" ? []
          : typeof message.content === "string" ? [message.content]
            : message.content.flatMap((part) => part.type === "text" ? [part.text] : [])).join("\n") ?? null;
      }
    }
    const characters = output === null ? [] : Array.from(output);
    const last_run: JobExecution = { schedule_id: reference.schedule_id, scheduled_at: reference.scheduled_at,
      started_at: record.startedAt ?? null, finished_at: record.endedAt ?? null, revision: reference.revision,
      state: execution, task_id: reference.managed_task_id ?? actor?.id ?? null, output: output === null ? null : characters.slice(0, 16000).join(""),
      output_truncated: characters.length > 16000 };
    return { ...job, last_run };
  }
  /** Retry only this applied job's timers and work that Pi ended at its
   * restart limit, retaining the occurrence, cursor and input. A job's model
   * run that ended there settles its input unanswered, which the job reconciles. */
  async retryJob(id: string): Promise<ScheduledJobStatus> {
    const replaced = await this.session.commit(async (tx) => {
      const state = await tx.doc(State);
      if (!state.jobs.some(job => job.id === id)) throw new TaskError("Unknown scheduled job");
      return this.replaceRestartLimitedIn(tx, state.triggers.filter(trigger => trigger.enabled && trigger.key.type === "job" && trigger.key.job_id === id),
        state.lanes.find(lane => lane.id === JSON.stringify(["job", id])));
    }, BACKGROUND_CONTEXT);
    if (!replaced) throw new TaskError("This job has no parked interrupted run or timer to retry");
    return this.getJob(id);
  }
  /** Explicit recovery preserves the existing history lane and its queued
   * passes. Startup must keep Pi's crash-loop protection intact. */
  async retryHistoryIndex(): Promise<BackgroundStatus> {
    const replaced = await this.session.commit(async (tx) => {
      const state = await tx.doc(State);
      const trigger = state.triggers.find(trigger => trigger.enabled && trigger.key.type === "builtin" && trigger.key.name === "history");
      if (trigger === undefined) throw new TaskError("No enabled history indexing timer exists");
      return this.replaceRestartLimitedIn(tx, [trigger], state.lanes.find(lane => lane.id === laneId(trigger.key)));
    }, BACKGROUND_CONTEXT);
    if (!replaced) throw new TaskError("History indexing has no parked interrupted work or timer to retry");
    return this.status();
  }
}
