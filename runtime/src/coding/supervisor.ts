import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineTask, type ConversationId, type NextTaskState, type Registry, type RunningTask, type Tx } from "@earendil-works/pi-durable";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingCheckpoint } from "../generated/CodingCheckpoint.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingSupervisorInput } from "../generated/CodingSupervisorInput.js";
import type { TaskStore } from "../tasks.js";
import { seedMember } from "./admission.js";
import { actAnswer, nextAnswer, type AnswerAccess } from "./answers.js";
import type { CodingAuthority } from "./authority.js";
import { actOperation, nextOperationIn, settleOperationIn, wakeQueuedWriterIn, type OperationAccess } from "./operations.js";
import { reconcileDecisions } from "./decision-state.js";
import { codingChanged } from "./facts.js";
import { inspectQuota } from "./metering.js";
import { actPublication, nextPublicationIn, type PublisherAccess } from "./publisher.js";
import { quotaInspectionAtIn } from "./quota.js";
import { assignmentIn, CodingError, codingDigest, codingKind, codingOperations, codingSupervisorVersion, operationKey, parseCoding, piTaskId, reservationIn, type ReconcileTask } from "./records.js";

const backstop = 600_000;
const maxArms = 256;
const memoBytes = 64 * 1024;
const nextSignalMemoReserve = 256;
const retired = { status: "terminal", outcome: { status: "completed", result: null } } as const;

type Running = RunningTask<CodingSupervisorInput, CodingCheckpoint, null>;
type Next = NextTaskState<CodingCheckpoint, null>;

async function currentIn(tx: Tx, task: Running): Promise<CodingAssignment | undefined> {
  const input = parseCoding("input", task.input);
  parseCoding("checkpoint", task.state.checkpoint);
  const assignment = await assignmentIn(tx, input.assignmentId);
  return assignment.supervisorGeneration === input.supervisorGeneration && assignment.route.type === "current" &&
    assignment.route.taskId === task.id ? assignment : undefined;
}

async function parentIn(tx: Tx, tasks: TaskStore, assignment: CodingAssignment, conversationId: ConversationId): Promise<CodingParent> {
  const saved = await tasks.codingIn(tx, assignment.parentId);
  if (!saved || saved.conversationId !== conversationId || !saved.parent.assignments.slice(0, saved.parent.seeded).some(item => item.id === assignment.id)) {
    throw new CodingError("Missing coding membership");
  }
  return saved.parent;
}

async function parkingObservationDigest(tx: Tx, parent: CodingParent, assignment: CodingAssignment): Promise<string> {
  const member = parent.assignments.find(item => item.id === assignment.id);
  if (!member || codingDigest(member.claimKeys) !== codingDigest(assignment.claimKeys)) throw new CodingError("Missing coding claim links");
  const operations = [];
  for (const key of assignment.operationKeys) {
    const operation = parseCoding("operation", await codingOperations.valueIn(tx, key));
    if (operation.key !== key || key !== operationKey(operation) || operation.assignmentId !== assignment.id ||
        operation.coordinator !== parent.cause.coordinator) throw new CodingError("Unrelated coding operation");
    operations.push(codingDigest(operation));
  }
  const claims = [];
  for (const key of assignment.claimKeys) {
    const { claim } = await reservationIn(tx, assignment, key);
    claims.push(codingDigest(claim));
  }
  const edges = [];
  for (const edge of member.spec.prerequisites) {
    const index = parent.assignments.findIndex(item => item.spec.slot === edge.producer);
    const producer = parent.assignments[index];
    if (!producer) throw new CodingError("Missing coding prerequisite");
    if (index >= parent.seeded) continue;
    const saved = await assignmentIn(tx, producer.id);
    edges.push([producer.id, saved.revision, saved.factRev, saved.proofRefs, saved.desired]);
  }
  return codingDigest([parent, assignment, claims, edges, operations]);
}

async function replace(tx: Tx, task: ReconcileTask, conversationId: ConversationId, assignment: CodingAssignment): Promise<void> {
  const supervisorGeneration = assignment.supervisorGeneration + 1;
  const taskId = await tx.createTask(task, { assignmentId: assignment.id, supervisorGeneration }, {
    ownership: { kind: "conversation" }, conversationId, background: true,
  });
  assignment.supervisorGeneration = supervisorGeneration;
  assignment.route = { type: "current", taskId, ordinal: 0 };
}

/** Repair of a proved Pi abort retains drain intent, outstanding facts and all exclusions. */
export async function recoverAborted(tasks: TaskStore, authority: CodingAuthority, id: string, expectedGeneration: number): Promise<boolean> {
  const recovered = await tasks.session.commit(async tx => {
    const task = authority.requireSupervisor(tasks);
    const assignment = await assignmentIn(tx, id);
    if (assignment.supervisorGeneration !== expectedGeneration || assignment.route.type !== "aborted") return false;
    const previous = await tx.task(piTaskId(assignment.route.previousTaskId));
    if (previous?.kind !== codingKind || previous.version !== task.definition.version || previous.state.status !== "terminal" || previous.state.outcome.status !== "aborted") return false;
    const input = parseCoding("input", previous.input);
    if (input.assignmentId !== id || input.supervisorGeneration !== expectedGeneration) return false;
    await parentIn(tx, tasks, assignment, previous.conversationId);
    await replace(tx, task, previous.conversationId, assignment);
    return true;
  }, BACKGROUND_CONTEXT);
  if (recovered) tasks.session.resume();
  return recovered;
}

function armAfterLocalInspection(assignment: CodingAssignment, parent: CodingParent, now: number, quotaAt: number | undefined): Next {
  const route = assignment.route;
  if (route.type !== "current") return retired;
  reconcileDecisions(parent, assignment, now);
  const last = assignment.lastCompleteInspection;
  const full = last === undefined || now < last || now >= last + backstop ? now : last;
  assignment.lastCompleteInspection = full;
  let until = full + backstop;
  if (quotaAt !== undefined && quotaAt > now) until = Math.min(until, quotaAt);
  const deadline = parent.assignments.find(item => item.id === assignment.id)?.spec.deadline;
  if (deadline !== undefined && deadline > now) until = Math.min(until, deadline);
  for (const fact of assignment.facts) {
    if (fact.deadline !== undefined && fact.deadline > now) until = Math.min(until, fact.deadline);
  }
  for (const decision of assignment.decisions ?? []) {
    if (!decision.closed && !decision.answer && decision.offer.expiresAt > now) until = Math.min(until, decision.offer.expiresAt);
  }
  assignment.processedRev = assignment.factRev;
  route.arm = assignment.supervisorGeneration + ":" + ++route.ordinal;
  return { status: "sleeping", checkpoint: { phase: "inspect", seeded: parent.seeded }, signals: [codingChanged.key(route.arm)], until };
}

/** Install on the existing Harness registry, before notifications or any scheduling entry. */
export function installCodingSupervisor(registry: Registry, binding?: {
  requireTasks(): TaskStore;
  operations(id: string): OperationAccess | undefined;
  answers(): AnswerAccess | undefined;
  publisher(): PublisherAccess | undefined;
  ready(signal: AbortSignal): Promise<void>;
}) {
  function bound() {
    if (!binding) throw new CodingError("Offline coding reader cannot run a supervisor");
    return binding;
  }
  const supervisor: ReconcileTask = defineTask<CodingSupervisorInput, CodingCheckpoint, null>({
    name: codingKind, version: codingSupervisorVersion, initial: () => ({ phase: "inspect", seeded: 0 }),
    phases: {
      inspect: async (task, runtime, context) => {
        await bound().ready(runtime.signal);
        runtime.signal.throwIfAborted();
        const wake = task.state.wake;
        if (wake?.reason === "signal") {
          const hint = await runtime.readSignal(codingChanged, wake.key, context);
          if (wake.signal !== codingChanged.name || hint?.kind !== "value" || !Number.isSafeInteger(hint.value.revision) || hint.value.revision < 1) {
            throw new CodingError("Invalid coding supervisor wake");
          }
        }
        const { operations } = bound();
        const access = operations(task.input.assignmentId);
        const mayPlan = access?.writer && access.meter ? await inspectQuota(runtime, context, access, access.meter, async tx => {
          const tasks = bound().requireTasks();
          const assignment = await currentIn(tx, task);
          if (!assignment) return;
          const parent = await parentIn(tx, tasks, assignment, task.conversationId);
          return { tasks, assignment, parent, operations };
        }) : true;
        await runtime.commit(async tx => {
          const tasks = bound().requireTasks();
          const assignment = await currentIn(tx, task);
          if (!assignment || assignment.route.type !== "current") return retired;
          const parent = await parentIn(tx, tasks, assignment, task.conversationId);
          const route = assignment.route;
          if (route.arm !== undefined) {
            if ((wake?.reason !== "expired" && (wake?.reason !== "signal" || wake.key !== route.arm)) ||
                route.arm !== assignment.supervisorGeneration + ":" + route.ordinal) throw new CodingError("Stale coding supervisor wake");
            delete route.arm;
          }
          const next = parent.assignments[parent.seeded];
          if (next && parent.assignments[0]?.id === assignment.id && !parent.stopped && assignment.desired === "inspect") {
            await seedMember(tx, supervisor, task.conversationId, parent, next);
            parent.seeded++;
            return { status: "running", checkpoint: { phase: "inspect", seeded: parent.seeded } };
          }
          const key = nextAnswer(assignment, bound().answers(), runtime.now()) ??
            await nextPublicationIn(tx, assignment, bound().publisher()) ??
            await nextOperationIn(tx, { tasks, parent, assignment, operations }, access, runtime.now(), mayPlan);
          const observed = await parkingObservationDigest(tx, parent, assignment);
          if (key) return { status: "running", checkpoint: { phase: "act", key, observed } };
          return { status: "running", checkpoint: { phase: "park", observed } };
        }, context);
      },
      act: async (task, runtime, context) => {
        const owner = bound();
        await owner.ready(runtime.signal);
        runtime.signal.throwIfAborted();
        const read = async (tx: Tx) => {
          const tasks = owner.requireTasks();
          const assignment = await currentIn(tx, task);
          if (!assignment) return;
          const parent = await parentIn(tx, tasks, assignment, task.conversationId);
          return { tasks, parent, assignment, operations: owner.operations, observed: await parkingObservationDigest(tx, parent, assignment) };
        };
        const { checkpoint } = task.state;
        const operation = parseCoding("operation", await codingOperations.get(owner.requireTasks().session, checkpoint.key));
        const settle = operation.publication ? await actPublication(runtime, context, checkpoint, owner.publisher(), read, operation) :
          operation.slot === "answer" ? await actAnswer(runtime, context, checkpoint, owner.answers(), read) : undefined;
        const access = owner.operations(task.input.assignmentId);
        const evidence = operation.publication || operation.slot === "answer" ? undefined :
          await actOperation(runtime, context, checkpoint, access, owner.requireTasks, read);
        await runtime.commit(async tx => {
          await settle?.(tx);
          const subject = await read(tx);
          const next = evidence && await settleOperationIn(tx, evidence, subject, runtime.now());
          if (!subject) return retired;
          if (operation.slot === "place_link" && subject.assignment.quotaWaitingSince !== undefined) {
            delete subject.assignment.quotaWaitingSince;
            if (access?.writer) await wakeQueuedWriterIn(tx, subject, access.writer.offer.quota.pool, runtime.now());
          }
          if (next === "inspect") return { status: "running", checkpoint: { phase: "inspect", seeded: subject.parent.seeded } };
          const observed = await parkingObservationDigest(tx, subject.parent, subject.assignment);
          return { status: "running", checkpoint: { phase: "park", observed } };
        }, context);
      },
      park: async (task, runtime, context) => {
        await bound().ready(runtime.signal);
        runtime.signal.throwIfAborted();
        await runtime.commit(async tx => {
          const tasks = bound().requireTasks();
          const assignment = await currentIn(tx, task);
          if (!assignment || assignment.route.type !== "current") return retired;
          const parent = await parentIn(tx, tasks, assignment, task.conversationId);
          if (await parkingObservationDigest(tx, parent, assignment) !== task.state.checkpoint.observed) {
            return { status: "running", checkpoint: { phase: "inspect", seeded: parent.seeded } };
          }
          if (assignment.route.ordinal >= maxArms || Buffer.byteLength(JSON.stringify(task.memos ?? {})) + nextSignalMemoReserve > memoBytes) {
            await replace(tx, supervisor, task.conversationId, assignment);
            return { status: "running", checkpoint: { phase: "retire" } };
          }
          const writer = bound().operations(assignment.id)?.writer;
          const request = writer?.offer.assignmentId === assignment.id && assignment.desired === "inspect" && (!assignment.transfer || assignment.transfer.type === "transferred")
            ? writer.currentQuota() : undefined;
          const quotaAt = request && await quotaInspectionAtIn(tx, request, runtime.now(), assignment.quotaWaitingSince);
          return armAfterLocalInspection(assignment, parent, runtime.now(), quotaAt);
        }, context);
      },
      retire: async (task, runtime, context) => {
        await runtime.commit(async tx => {
          bound().requireTasks();
          if (await currentIn(tx, task)) throw new CodingError("Cannot retire the current coding supervisor");
          return retired;
        }, context);
      },
    },
    abort: async (task, runtime, context) => {
      await runtime.commit(async tx => {
        const tasks = bound().requireTasks();
        const assignment = await currentIn(tx, task);
        if (assignment) {
          const parent = await parentIn(tx, tasks, assignment, task.conversationId);
          assignment.route = { type: "aborted", previousTaskId: task.id };
          assignment.desired = "drain";
          reconcileDecisions(parent, assignment, runtime.now());
        }
        return { status: "terminal", outcome: { status: "aborted" } };
      }, context);
    },
  });
  Object.freeze(supervisor.definition.phases);
  Object.freeze(supervisor.definition);
  Object.freeze(supervisor);
  const extension = { name: "coding", tasks: [supervisor] };
  registry.install(extension);
  return {
    registered(): ReconcileTask {
      if (registry.snapshot().task(codingKind) !== supervisor) throw new CodingError("Missing or incompatible coding supervisor");
      return supervisor;
    },
    unregisterSupervisor() { registry.uninstall(extension); },
  };
}
