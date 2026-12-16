import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { TaskRuntime, Tx } from "@earendil-works/pi-durable";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingCheckpoint } from "../generated/CodingCheckpoint.js";
import type { CodingDispatch } from "../generated/CodingDispatch.js";
import type { CodingOperation } from "../generated/CodingOperation.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingRoute } from "../generated/CodingRoute.js";
import type { CodingSupervisorInput } from "../generated/CodingSupervisorInput.js";
import type { EffectReceipt } from "../generated/EffectReceipt.js";
import type { EffectTarget } from "../generated/EffectTarget.js";
import type { HostCommand } from "../generated/HostCommand.js";
import type { HostResult } from "../generated/HostResult.js";
import type { TaskStore } from "../tasks.js";
import { codingTaskId } from "./admission.js";
import { claimKey, conflicts } from "./scopes.js";
import { codingDigest, CodingError, codingOpen, codingOperations, operationKey, parseCoding, reservationIn, retainOperationIn } from "./records.js";

/** One increment against one exclusive target and one non-renewing capacity reservation. */
export type CounterGrant = Readonly<{
  assignmentId: string; specDigest: string; fingerprint: string; grantRef: string; principal: string;
  revision: number; activation: number;
  writerGeneration: number; factRev: number; payloadDigest: string; budgetRef: string; expiresAt: number;
}>;

export type CounterAccess = {
  readonly tasks: TaskStore;
  readonly route: CodingRoute;
  readonly attemptId: string;
  readonly grant: CounterGrant | undefined;
  readonly closed: AbortSignal;
  /** Run handoff synchronously at emission, after HostRequests has confirmed the owner. */
  call(command: Extract<HostCommand, { type: "on_node" }>, signal: AbortSignal, handoff: () => void): Promise<HostResult>;
};

type Subject = { tasks: TaskStore; assignment: CodingAssignment; parent: CodingParent };
type Snapshot = Subject & { observed: string };
type Runtime = TaskRuntime<CodingSupervisorInput, CodingCheckpoint, null, object>;
type Checkpoint = Extract<CodingCheckpoint, { phase: "act" }>;
type CounterCommand = Extract<HostCommand, { type: "prepare" | "apply" | "inspect_effect" }>;
const uuid = /^(?!00000000-0000-0000-0000-000000000000)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const digest = /^[0-9a-f]{64}$/u;

function validRoute(route: CodingRoute, coordinator: string) {
  return route.coordinator_id === coordinator && route.version === 1 &&
    route.profile === "portable" && !!route.host_id.trim() && uuid.test(coordinator) && uuid.test(route.connection_id) &&
    uuid.test(route.endpoint.instance_id) && digest.test(route.endpoint.socket_sha256) &&
    (route.owner_epoch === null || (Number.isSafeInteger(route.owner_epoch) && route.owner_epoch > 0));
}

function live(access: CounterAccess, tasks: TaskStore, coordinator: string) {
  return access.tasks === tasks && !access.closed.aborted && validRoute(access.route, coordinator);
}

async function eligibleIn(tx: Tx, { tasks, assignment, parent }: Subject, access: CounterAccess, now: number) {
  const { grant } = access;
  const member = parent.assignments.find(item => item.id === assignment.id);
  if (!grant || !uuid.test(access.attemptId) || !member || !live(access, tasks, parent.cause.coordinator) || parent.stopped || assignment.desired !== "inspect" ||
      parent.objectiveId !== codingTaskId(parent.cause) || parent.seeded !== parent.assignments.length ||
      assignment.id !== grant.assignmentId || assignment.id !== codingDigest(["agent.coding.assignment", 1, parent.objectiveId, member.spec.slot]) ||
      !grant.revision || parent.revision !== grant.revision || assignment.revision !== grant.revision ||
      !grant.activation || parent.activation !== grant.activation || !grant.writerGeneration || assignment.writerGeneration !== grant.writerGeneration ||
      parent.fingerprint !== grant.fingerprint || parent.grantRef !== grant.grantRef ||
      parent.cause.principal !== grant.principal || parent.budgetRef !== grant.budgetRef ||
      !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now || !digest.test(grant.payloadDigest) ||
      member.spec.role !== "writer" || member.spec.prerequisites.length || codingDigest(member.spec) !== grant.specDigest ||
      (member.spec.deadline !== undefined && member.spec.deadline <= now) || assignment.factRev !== grant.factRev || assignment.incomplete ||
      assignment.activeAttemptRefs.length || assignment.drainingAttemptRefs.length || assignment.decisionRefs.length) return;

  const open = parseCoding("open", await tx.doc(codingOpen));
  const members = parent.assignments.map(item => item.id);
  if (new Set(members).size !== members.length || !members.every(id => open.assignments.includes(id)) ||
      new Set(open.assignments).size !== open.assignments.length) return;
  const scopes = member.spec.scopes;
  const targets = scopes.filter(scope => scope.type === "release");
  if (targets.length !== 1 || !scopes.some(scope => scope.type === "pool" && scope.key === parent.budgetRef) ||
      codingDigest(scopes.map(claimKey)) !== codingDigest(assignment.claimKeys) || codingDigest(member.claimKeys) !== codingDigest(assignment.claimKeys)) return;
  for (const scope of scopes) {
    const { claim, reservation } = await reservationIn(tx, assignment, claimKey(scope));
    if ((claim.gate?.type ?? "legacy") !== (parent.intake ? "managed" : "legacy") ||
        reservation.holder.type !== "assignment" || reservation.holder.role !== "writer" || reservation.releaseEvidence.length ||
        codingDigest(reservation.scope) !== codingDigest(scope) || codingDigest(reservation.operationKeys) !== codingDigest(assignment.operationKeys) ||
        claim.reservations.some(other => other !== reservation && conflicts(other, scope, reservation.holder))) return;
  }
  const identity = { coordinator: parent.cause.coordinator, assignmentId: assignment.id, cause: codingDigest(parent.cause),
    slot: "counter", target: codingDigest(targets[0]) };
  const key = operationKey(identity);
  if (assignment.operationKeys.length && (assignment.operationKeys.length !== 1 || assignment.operationKeys[0] !== key)) return;
  return { version: 1, ...identity, key, payloadDigest: grant.payloadDigest,
    preconditionsDigest: codingDigest([parent.fingerprint, parent.grantRef, parent.budgetRef, codingDigest(grant)]), ordinals: [] } satisfies CodingOperation;
}

/** Only inspect can prepare a slot. A retained ordinal always takes precedence over a new grant. */
export async function nextCounterIn(tx: Tx, subject: Subject, access: CounterAccess | undefined, now: number): Promise<string | undefined> {
  if (!access || !live(access, subject.tasks, subject.parent.cause.coordinator)) return;
  for (const key of subject.assignment.operationKeys) {
    const operation = parseCoding("operation", await codingOperations.valueIn(tx, key));
    if (pendingCounter(operation, access.route)) return key;
    if (operation.ordinals.length) return;
  }
  const plan = await eligibleIn(tx, subject, access, now);
  if (!plan) return;
  await retainOperationIn(tx, subject.tasks, plan);
  return plan.key;
}

export function counterBindingMatches(operation: CodingOperation, dispatch: CodingDispatch): boolean {
  const binding = dispatch.counter;
  if (!binding) return false;
  const { target } = binding;
  const positive = dispatch.disposition === "accepted" || dispatch.disposition === "observed";
  return operation.slot === "counter" && operation.ordinals.length === 1 && target.action === "counter" &&
    (positive ? dispatch.receiptRefs.length === 1 && uuid.test(dispatch.receiptRefs[0] ?? "") : dispatch.receiptRefs.length === 0) &&
    binding.activation > 0 && binding.expiresAt > dispatch.createdAt && target.expected_revision > 0 && uuid.test(target.attempt_id) &&
    target.key === operation.key && target.assignment_id === operation.assignmentId && validRoute(target.route, operation.coordinator) &&
    target.payload_digest === operation.payloadDigest && target.preconditions_digest === operation.preconditionsDigest && target.target_digest === operation.target &&
    target.writer_generation === dispatch.writerGeneration && target.attempt_id === dispatch.attempt && target.ordinal === dispatch.ordinal &&
    dispatch.epoch === String(target.route.owner_epoch ?? "local") && digest.test(dispatch.challengeDigest) && uuid.test(binding.receiverBoot) &&
    dispatch.dispatchId === codingDigest([binding, dispatch.challengeDigest]);
}

function pendingCounter(operation: CodingOperation, route: CodingRoute) {
  const first = operation.ordinals[0];
  if (!first?.counter || (first.disposition !== "attempting" && first.disposition !== "unknown") ||
      first.counter.target.route.host_id !== route.host_id || !counterBindingMatches(operation, first)) return;
  return { dispatchId: first.dispatchId, target: { ...first.counter.target, route } };
}

type Evidence = { key: string; dispatchId: string; receipt: EffectReceipt | undefined; observed: string | undefined };
type CounterPermit = { dispatchId: string; observed: string; deadline: number; watched: ReadonlySet<string> };

function handoffGuard(access: CounterAccess, claim: CounterPermit, assignmentId: string) {
  let revoked = false;
  const observer = access.tasks.session.observeCommits({ advance({ changes }) {
    for (const change of changes) {
      if (change.type !== "document") continue;
      if (change.record.key && claim.watched.has(change.record.key)) revoked = true;
      if (change.record.kind === codingOpen.definition.kind && (change.kind !== "change" ||
          !Array.isArray(change.value.assignments) || !change.value.assignments.includes(assignmentId))) revoked = true;
    }
  }, end() { revoked = true; } });
  return {
    async eligible(tx: Tx, subject: Snapshot | undefined, now: number) {
      return subject?.observed === claim.observed && !!await eligibleIn(tx, subject, access, now) && !revoked;
    },
    current: (now: number) => !revoked && claim.deadline > now,
    detach: () => observer.detach(),
  };
}

/** The permission is lexical to this invocation. Nothing in the returned evidence can authorize a send. */
export async function actCounter(runtime: Runtime, context: Context, checkpoint: Checkpoint, access: CounterAccess | undefined,
  requireTasks: () => TaskStore, read: (tx: Tx) => Promise<Snapshot | undefined>): Promise<Evidence | undefined> {
  if (!access) return;
  const { key } = checkpoint;
  const route = structuredClone(access.route);
  const attempt = access.attemptId;
  const signal = AbortSignal.any([runtime.signal, access.closed]);
  const active = () => !signal.aborted && access.attemptId === attempt && live(access, requireTasks(), route.coordinator_id) && codingDigest(access.route) === codingDigest(route);
  const call = async (command: CounterCommand, allowed: () => boolean) => {
    if (!allowed()) return;
    const frame = { type: "on_node", host_id: route.host_id, command: structuredClone(command) } as const;
    let handedOff = false;
    return access.call(frame, signal, () => {
      if (handedOff || !allowed()) throw new CodingError("Counter handoff expired");
      handedOff = true;
    }).catch(() => undefined);
  };
  let work: { type: "prepare"; target: EffectTarget } | { type: "inspect"; target: EffectTarget; dispatchId: string } | undefined;
  await runtime.commit(async tx => {
    const subject = await read(tx);
    if (!subject || subject.parent.cause.coordinator !== route.coordinator_id ||
        !subject.assignment.operationKeys.includes(key) || !active()) return;
    const operation = parseCoding("operation", await codingOperations.valueIn(tx, key));
    if (operation.ordinals.length) {
      const pending = pendingCounter(operation, route);
      if (pending) work = { type: "inspect", ...pending };
      return;
    }
    const plan = await eligibleIn(tx, subject, access, runtime.now());
    if (!plan || !access.grant || subject.observed !== checkpoint.observed || codingDigest(plan) !== codingDigest(operation)) return;
    work = { type: "prepare", target: { route, action: "counter", assignment_id: plan.assignmentId,
      writer_generation: subject.assignment.writerGeneration, attempt_id: attempt, key, ordinal: 1, grant_digest: codingDigest(access.grant),
      payload_digest: plan.payloadDigest, preconditions_digest: plan.preconditionsDigest, target_digest: plan.target,
      expected_revision: subject.parent.revision } };
  }, context);
  if (!work) return;
  const expected = work.target;
  if (work.type === "inspect") {
    const result = await call({ type: "inspect_effect", target: expected }, active);
    const receipt = result?.type === "inspected" && codingDigest(result.target) === codingDigest(expected) ? result.receipt ?? undefined : undefined;
    return { key, dispatchId: work.dispatchId, receipt, observed: undefined };
  }

  const consent = () => active() && !!access.grant && access.grant.expiresAt > runtime.now() && codingDigest(access.grant) === expected.grant_digest;
  const prepared = await call(work, consent);
  if (prepared?.type !== "prepared") return;
  const challenge = prepared.challenge;
  if (!uuid.test(challenge.nonce) || !uuid.test(challenge.receiver_boot) || !Number.isSafeInteger(challenge.expires_at_ms) ||
      codingDigest(challenge.target) !== codingDigest(expected)) return;
  const valid = () => consent() && challenge.expires_at_ms > runtime.now();
  const challengeDigest = createHash("sha256").update(challenge.nonce).digest("hex");
  let permit: CounterPermit | undefined;
  await runtime.commit(async tx => {
    const subject = await read(tx);
    if (!subject || subject.observed !== checkpoint.observed) return;
    const plan = await eligibleIn(tx, subject, access, runtime.now());
    const operation = parseCoding("operation", await codingOperations.valueIn(tx, key));
    if (!plan || codingDigest(plan) !== codingDigest(operation) || operation.ordinals.length || !valid()) return;
    const now = runtime.now();
    const counter = { target: expected, activation: subject.parent.activation, receiverBoot: challenge.receiver_boot, expiresAt: challenge.expires_at_ms };
    const dispatchId = codingDigest([counter, challengeDigest]);
    operation.ordinals.push({ ordinal: 1, dispatchId, epoch: String(route.owner_epoch ?? "local"), writerGeneration: expected.writer_generation,
      challengeDigest, attempt: expected.attempt_id, disposition: "attempting", createdAt: now, updatedAt: now, receiptRefs: [], verificationRefs: [], counter });
    parseCoding("operation", operation);
    const claimed = await read(tx);
    if (claimed) {
      const member = claimed.parent.assignments.find(item => item.id === expected.assignment_id);
      const watched = new Set([key, expected.assignment_id, claimed.parent.objectiveId, ...claimed.assignment.claimKeys]);
      permit = { dispatchId, observed: claimed.observed, deadline: member?.spec.deadline ?? challenge.expires_at_ms, watched };
    }
  }, context, { persistence: { kind: "immediate" } });
  if (!permit) return;
  const claim = permit;
  permit = undefined;

  const guard = handoffGuard(access, claim, expected.assignment_id);
  try {
    let eligible = false;
    await runtime.commit(async tx => {
      eligible = await guard.eligible(tx, await read(tx), runtime.now());
    }, context);
    const current = () => eligible && guard.current(runtime.now());
    const result = await call({ type: "apply", challenge }, () => current() && valid());
    return { key, dispatchId: claim.dispatchId, observed: current() && consent() ? claim.observed : undefined,
      receipt: result?.type === "applied" ? result.receipt : undefined };
  } finally { guard.detach(); }
}

export async function settleCounterIn(tx: Tx, evidence: Evidence, current: Snapshot | undefined, now: number): Promise<void> {
  const operation = parseCoding("operation", await codingOperations.valueIn(tx, evidence.key));
  const dispatch = operation.ordinals[0];
  if (!dispatch?.counter || !counterBindingMatches(operation, dispatch) || dispatch.dispatchId !== evidence.dispatchId ||
      (dispatch.disposition !== "attempting" && dispatch.disposition !== "unknown")) return;
  const { receipt } = evidence;
  if (receipt && uuid.test(receipt.receipt_id) && receipt.challenge_digest === dispatch.challengeDigest &&
      receipt.receiver_boot === dispatch.counter.receiverBoot && codingDigest(receipt.target) === codingDigest(dispatch.counter.target)) {
    dispatch.receiptRefs.push(receipt.receipt_id);
    dispatch.disposition = current && current.observed === evidence.observed ? "accepted" : "observed";
  } else dispatch.disposition = "unknown";
  dispatch.updatedAt = Math.max(now, dispatch.updatedAt);
  parseCoding("operation", operation);
}
