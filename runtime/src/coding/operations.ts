import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { TaskRuntime, Tx } from "@earendil-works/pi-durable";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingCheckpoint } from "../generated/CodingCheckpoint.js";
import type { CodingDispatch } from "../generated/CodingDispatch.js";
import type { CodingOperation } from "../generated/CodingOperation.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingQuotaPool } from "../generated/CodingQuotaPool.js";
import type { CodingRoute } from "../generated/CodingRoute.js";
import type { CodingSupervisorInput } from "../generated/CodingSupervisorInput.js";
import type { EffectReceipt } from "../generated/EffectReceipt.js";
import type { EffectTarget } from "../generated/EffectTarget.js";
import type { HostCommand } from "../generated/HostCommand.js";
import { validCoding } from "../protocol.js";
import type { TaskStore } from "../tasks.js";
import { codingTaskId } from "./admission.js";
import { counterTarget, type CounterAccess } from "./counter.js";
import { admittedWriterIn, currentWriterRecords, digest, uuid, writerHistoryMatches, writerOperation, writerSlot, writerTargets, type WriterAccess } from "./writer.js";
import { checkQuotaIn, quotaAuthorized, quotaKey, reserveQuotaIn } from "./quota.js";
import { checkScopeClaim, claimKey, conflicts } from "./scopes.js";
import { signalCodingChangeIn } from "./facts.js";
import { assignmentIn, codingDigest, CodingError, codingOpen, codingOperations, operationKey, parseCoding, piTaskId, reservationIn, retainOperationIn } from "./records.js";

export type OperationAccess = (CounterAccess & { readonly writer?: never }) | WriterAccess;
export type Subject = { tasks: TaskStore; assignment: CodingAssignment; parent: CodingParent; operations(id: string): OperationAccess | undefined };
type Snapshot = Subject & { observed: string };
type Runtime = TaskRuntime<CodingSupervisorInput, CodingCheckpoint, null, object>;
type Checkpoint = Extract<CodingCheckpoint, { phase: "act" }>;
type OperationCommand = Extract<HostCommand, { type: "prepare" | "apply" | "inspect_effect" }>;

function validRoute(route: CodingRoute, coordinator: string) {
  return route.coordinator_id === coordinator && route.version === 1 &&
    route.profile === "portable" && !!route.host_id.trim() && uuid.test(coordinator) && uuid.test(route.connection_id) &&
    uuid.test(route.endpoint.instance_id) && digest.test(route.endpoint.socket_sha256) &&
    (route.owner_epoch === null || (Number.isSafeInteger(route.owner_epoch) && route.owner_epoch > 0));
}

function live(access: OperationAccess, tasks: TaskStore, coordinator: string) {
  return access.tasks === tasks && !access.closed.aborted && validRoute(access.route, coordinator);
}

function authorized(access: OperationAccess, target: EffectTarget, now: number) {
  if (access.writer) {
    const request = access.writer.currentQuota();
    return !!request && quotaAuthorized(request, now) && access.writer.allows(target);
  }
  return !!access.grant && access.grant.expiresAt > now && codingDigest(access.grant) === target.grant_digest;
}

function planned(target: EffectTarget, parent: CodingParent): CodingOperation {
  return { version: 1, coordinator: target.route.coordinator_id, assignmentId: target.assignment_id, cause: codingDigest(parent.cause),
    slot: target.action === "counter" ? "counter" : writerSlot(target.action), target: target.target_digest, key: target.key,
    payloadDigest: target.payload_digest, preconditionsDigest: target.preconditions_digest, ordinals: [] };
}

async function historyIn(tx: Tx, assignment: CodingAssignment) {
  const history = [];
  for (const key of assignment.operationKeys) history.push(parseCoding("operation", await codingOperations.valueIn(tx, key)));
  return history;
}

async function targetIn(tx: Tx, { tasks, assignment, parent }: Subject, access: OperationAccess, now: number, key?: string, mode: "dispatch" | "probe" = "dispatch") {
  const { writer } = access;
  const grant = writer?.offer ?? access.grant;
  const member = parent.assignments.find(item => item.id === assignment.id);
  if (!grant || (assignment.transfer && (!writer || assignment.transfer.type !== "transferred")) || !uuid.test(access.attemptId) || !member || !live(access, tasks, parent.cause.coordinator) || parent.stopped || assignment.desired !== "inspect" ||
      parent.objectiveId !== codingTaskId(parent.cause) || parent.seeded !== parent.assignments.length ||
      assignment.id !== grant.assignmentId || assignment.id !== codingDigest(["agent.coding.assignment", 1, parent.objectiveId, member.spec.slot]) ||
      !grant.revision || parent.revision !== grant.revision || assignment.revision !== grant.revision ||
      !grant.activation || parent.activation !== grant.activation || !grant.writerGeneration || assignment.writerGeneration !== grant.writerGeneration ||
      parent.fingerprint !== grant.fingerprint || parent.grantRef !== grant.grantRef ||
      parent.cause.principal !== grant.principal || parent.budgetRef !== grant.budgetRef ||
      !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now || assignment.parentId !== parent.objectiveId ||
      member.spec.role !== "writer" || member.spec.prerequisites.length || codingDigest(member.spec) !== grant.specDigest ||
      (member.spec.deadline !== undefined && member.spec.deadline <= now) || assignment.factRev !== grant.factRev || assignment.incomplete ||
      (!writer && assignment.activeAttemptRefs.length) || assignment.drainingAttemptRefs.length || assignment.decisionRefs.length) return;

  const open = parseCoding("open", await tx.doc(codingOpen));
  if (open.admissionsDisabled) return;
  const members = parent.assignments.map(item => item.id);
  if (new Set(members).size !== members.length || !members.every(id => open.assignments.includes(id)) ||
      new Set(open.assignments).size !== open.assignments.length) return;
  const scopes = member.spec.scopes;
  if (!scopes.some(scope => scope.type === "pool" && scope.key === parent.budgetRef) ||
      codingDigest(scopes.map(claimKey)) !== codingDigest(assignment.claimKeys) || codingDigest(member.claimKeys) !== codingDigest(assignment.claimKeys)) return;
  for (const scope of scopes) {
    const { claim, reservation } = await reservationIn(tx, assignment, claimKey(scope));
    checkScopeClaim(claim.key, claim);
    if ((claim.gate?.type ?? "legacy") !== (parent.intake ? "managed" : "legacy") ||
        reservation.holder.type !== "assignment" || reservation.holder.role !== "writer" || reservation.releaseEvidence.length ||
        codingDigest(reservation.scope) !== codingDigest(scope) || codingDigest(reservation.operationKeys) !== codingDigest(assignment.operationKeys) ||
        claim.reservations.some(other => other !== reservation && conflicts(other, scope, reservation.holder))) return;
  }
  if (writer) {
    const { offer } = writer;
    if (access.attemptId !== offer.launchId || (offer.sessionId !== undefined && !uuid.test(offer.sessionId)) ||
        !await admittedWriterIn(tx, offer, parent, assignment, member, open)) return;
    const records = await historyIn(tx, assignment);
    if (assignment.transfer?.type === "transferred") {
      const { plan, seal } = assignment.transfer;
      if (access.route.host_id !== plan.successor.hostId || seal.operationCount > records.length) return;
      const inputs = new Set<string | undefined>([offer.pi_prompt, offer.pi_steer, offer.pi_follow_up]);
      if (records[0]?.ordinals[0]?.quotaKey !== quotaKey(offer.quota.pool)) return;
      if (records.slice(0, seal.operationCount).some(record =>
        (record.slot === "pi_prompt" || record.slot === "pi_correction") && inputs.has(record.payloadDigest))) return;
    }
    const history = currentWriterRecords(assignment, records);
    const placement = history[0]?.ordinals[0];
    const request = writer.currentQuota();
    if (!request || (placement && placement.quotaKey !== quotaKey(request.pool))) return;
    const index = history.length - (key ? 1 : 0);
    const targets = writerTargets(access.route, offer), target = targets[mode === "probe" ? 0 : index];
    if (!target || !writerHistoryMatches(history, parent, assignment) ||
        (key && target.key !== key) || codingDigest(assignment.activeAttemptRefs) !== codingDigest(index ? [offer.launchId] : [])) return;
    for (const [i, operation] of history.entries()) {
      const expected = targets[i], dispatch = operation.ordinals[0];
      if (!expected || codingDigest({ ...operation, ordinals: [] }) !== codingDigest(planned(expected, parent)) ||
          (i < index && dispatch?.disposition !== "accepted") ||
          (dispatch && (!bindingMatches(operation, dispatch) || codingDigest(dispatch.effect?.target) !== codingDigest(expected)))) return;
    }
    if (!authorized(access, target, now)) return;
    if (!placement && !key && !history.length) assignment.quotaWaitingSince ??= now;
    if (assignment.quotaWaitingSince !== undefined && assignment.quotaWaitingSince > now) return;
    if (await checkQuotaIn(tx, request, now, mode === "probe" ? "probe" : placement ? "held" : "admit")) return target;
    return;
  }
  return counterTarget(access, parent, assignment, scopes);
}

async function queueHeadIn(tx: Tx, { tasks, operations }: Subject, pool: CodingQuotaPool, now: number, mode: "dispatch" | "probe") {
  const open = parseCoding("open", await tx.doc(codingOpen));
  const poolDigest = codingDigest(pool);
  const waiting = [];
  for (const id of open.assignments) {
    const access = operations(id);
    if (!access?.writer || access.closed.aborted || codingDigest(access.writer.offer.quota.pool) !== poolDigest) continue;
    const assignment = await assignmentIn(tx, id), { quotaWaitingSince: since, route } = assignment;
    if (since === undefined || since > now || route.type !== "current") continue;
    const task = await tx.task(piTaskId(route.taskId));
    if (!task || task.state.status === "terminal" || task.state.status === "completing") continue;
    const checkpoint = parseCoding("checkpoint", task.state.checkpoint);
    const key = checkpoint.phase === "act" ? checkpoint.key : undefined;
    const priority = key ? 2 : Number(access.writer.offer.quota.blocker || now - since >= pool.agingMs);
    waiting.push({ assignment, access, since, priority, key });
  }
  waiting.sort((a, b) => b.priority - a.priority || a.since - b.since || (a.assignment.id < b.assignment.id ? -1 : 1));
  for (const { assignment, access, key } of waiting) {
    const owner = await tasks.codingIn(tx, assignment.parentId);
    if (!owner) throw new CodingError("Missing queued writer parent");
    const subject = { assignment, tasks, parent: owner.parent, operations };
    if ((await targetIn(tx, subject, access, now, key, mode))?.action === "place_link") return assignment;
  }
}

export async function wakeQueuedWriterIn(tx: Tx, subject: Subject, pool: CodingQuotaPool, now: number) {
  const next = await queueHeadIn(tx, subject, pool, now, "dispatch");
  if (next) await signalCodingChangeIn(tx, next);
}

async function eligibleIn(tx: Tx, subject: Subject, access: OperationAccess, now: number, key?: string, mode: "dispatch" | "probe" = "dispatch") {
  const target = await targetIn(tx, subject, access, now, key, mode);
  if (target?.action !== "place_link" || !access.writer || key || subject.assignment.quotaWaitingSince === undefined) return target;
  const winner = await queueHeadIn(tx, subject, access.writer.offer.quota.pool, now, mode);
  if (winner?.id === subject.assignment.id) return target;
}

/** A non-billable probe still requires a live, approved writer and all current exclusions. */
export async function canProbeIn(tx: Tx, subject: Subject, access: WriterAccess, now: number) {
  return !!await eligibleIn(tx, subject, access, now, undefined, "probe");
}

export async function nextOperationIn(tx: Tx, subject: Subject, access: OperationAccess | undefined, now: number, mayPlan = true): Promise<string | undefined> {
  if (!access || !live(access, subject.tasks, subject.parent.cause.coordinator)) return;
  for (const operation of await historyIn(tx, subject.assignment)) {
    if (pendingOperation(operation, access.route, access.writer)) return operation.key;
    if (operation.ordinals.length && !access.writer) return;
  }
  if (!mayPlan) return;
  const target = await eligibleIn(tx, subject, access, now);
  if (!target) return;
  await retainOperationIn(tx, subject.tasks, planned(target, subject.parent));
  access.writer?.armPreparation(target.key);
  return target.key;
}

export function bindingMatches(operation: CodingOperation, dispatch: CodingDispatch): boolean {
  const binding = dispatch.effect ?? dispatch.counter;
  if (!binding || (dispatch.effect && dispatch.counter)) return false;
  const { target, activation, expiresAt, receiverBoot } = binding;
  const positive = dispatch.disposition === "accepted" || dispatch.disposition === "observed";
  const counter = target.action === "counter";
  return counter === !!dispatch.counter && (counter ? operation.slot === "counter" : !!dispatch.effect?.proof === positive) &&
    operation.ordinals.length === 1 && (positive ? dispatch.receiptRefs.length === 1 && uuid.test(dispatch.receiptRefs[0] ?? "") : dispatch.receiptRefs.length === 0) &&
    operation.key === operationKey(operation) && activation > 0 && expiresAt > dispatch.createdAt && target.expected_revision > 0 && uuid.test(target.attempt_id) &&
    target.key === operation.key && target.assignment_id === operation.assignmentId && validRoute(target.route, operation.coordinator) &&
    target.payload_digest === operation.payloadDigest && target.preconditions_digest === operation.preconditionsDigest && target.target_digest === operation.target &&
    target.writer_generation === dispatch.writerGeneration && target.attempt_id === dispatch.attempt && target.ordinal === dispatch.ordinal &&
    dispatch.epoch === String(target.route.owner_epoch ?? "local") && digest.test(dispatch.challengeDigest) && uuid.test(receiverBoot) &&
    dispatch.dispatchId === codingDigest([{ target, activation, expiresAt, receiverBoot }, dispatch.challengeDigest]);
}

function pendingOperation(operation: CodingOperation, route: CodingRoute, writer: OperationAccess["writer"]) {
  const first = operation.ordinals[0];
  if (!first || (first.disposition !== "attempting" && first.disposition !== "unknown") || !bindingMatches(operation, first)) return;
  const binding = writer ? first.effect : first.counter;
  if (!binding || binding.target.route.host_id !== route.host_id) return;
  const target = { ...binding.target, route };
  if (writer && !writerTargets(route, writer.offer).some(step => codingDigest(step) === codingDigest(target))) return;
  return { dispatchId: first.dispatchId, target };
}

type Evidence = Readonly<{ key: string; dispatchId: string; receipt: EffectReceipt | undefined; sessionId: string | undefined }> &
  ({ readonly via: "inspect" } | { readonly via: "apply"; readonly observed: string | undefined });
type Permit = { dispatchId: string; observed: string; deadline: number; watched: ReadonlySet<string>; lead: string | undefined };

function handoffGuard(access: OperationAccess, claim: Permit, key: string, assignmentId: string) {
  let revoked = false;
  const observer = access.tasks.session.observeCommits({ advance({ changes }) {
    for (const change of changes) {
      if (change.type !== "document") continue;
      if (change.record.key && claim.watched.has(change.record.key)) revoked = true;
      if (change.record.kind === codingOpen.definition.kind) {
        if (change.kind !== "change" || !validCoding("open", change.value) || change.value.admissionsDisabled ||
            !change.value.assignments.includes(assignmentId)) revoked = true;
        else if (access.writer && codingDigest(change.value.leads?.filter(lead => lead.id === assignmentId) ?? []) !== claim.lead) revoked = true;
      }
    }
  }, end() { revoked = true; } });
  return {
    async eligible(tx: Tx, subject: Snapshot | undefined, now: number) {
      return subject?.observed === claim.observed && !!await eligibleIn(tx, subject, access, now, key) && !revoked;
    },
    current: (now: number) => !revoked && claim.deadline > now,
    detach: () => observer.detach(),
  };
}

export async function actOperation(runtime: Runtime, context: Context, checkpoint: Checkpoint, access: OperationAccess | undefined,
  requireTasks: () => TaskStore, read: (tx: Tx) => Promise<Snapshot | undefined>): Promise<Evidence | undefined> {
  if (!access) return;
  const { key } = checkpoint;
  const route = structuredClone(access.route);
  const attempt = access.attemptId;
  const sessionId = access.writer?.offer.sessionId;
  const signal = AbortSignal.any([runtime.signal, access.closed]);
  const active = () => !signal.aborted && access.attemptId === attempt && live(access, requireTasks(), route.coordinator_id) && codingDigest(access.route) === codingDigest(route);
  const call = async (command: OperationCommand, allowed: () => boolean) => {
    if (!allowed()) return;
    const frame = { type: "on_node", host_id: route.host_id, command: structuredClone(command) } as const;
    let handedOff = false;
    return access.call(frame, signal, () => {
      if (handedOff || !allowed()) throw new CodingError("Coding handoff expired");
      handedOff = true;
    }).catch(() => ({ type: "failed", delivery: "outcome_uncertain", message: "Coding host outcome is unknown" } as const));
  };
  let work: { type: "prepare"; target: EffectTarget } | { type: "inspect"; target: EffectTarget; dispatchId: string } | undefined;
  await runtime.commit(async tx => {
    const subject = await read(tx);
    if (!subject || subject.parent.cause.coordinator !== route.coordinator_id ||
        !subject.assignment.operationKeys.includes(key) || !active()) return;
    const operation = parseCoding("operation", await codingOperations.valueIn(tx, key));
    if (operation.ordinals.length) {
      const pending = pendingOperation(operation, route, access.writer);
      if (pending) work = { type: "inspect", ...pending };
      return;
    }
    if (access.writer && !access.writer.consumePreparation(key)) return;
    const target = await eligibleIn(tx, subject, access, runtime.now(), key);
    if (!target || subject.observed !== checkpoint.observed || codingDigest(planned(target, subject.parent)) !== codingDigest(operation)) return;
    work = { type: "prepare", target: { ...target, route } };
  }, context);
  if (!work) return;
  const expected = work.target;
  if (work.type === "inspect") {
    const result = await call({ type: "inspect_effect", target: expected }, active);
    const receipt = result?.type === "inspected" && codingDigest(result.target) === codingDigest(expected) ? result.receipt ?? undefined : undefined;
    return { via: "inspect", key, dispatchId: work.dispatchId, receipt, sessionId };
  }

  const consent = () => active() && authorized(access, expected, runtime.now());
  const prepared = await call(work, consent);
  if (prepared?.type !== "prepared") return;
  const challenge = structuredClone(prepared.challenge);
  if (!uuid.test(challenge.nonce) || !uuid.test(challenge.receiver_boot) || !Number.isSafeInteger(challenge.expires_at_ms) ||
      codingDigest(challenge.target) !== codingDigest(expected)) return;
  const valid = () => consent() && challenge.expires_at_ms > runtime.now();
  const challengeDigest = createHash("sha256").update(challenge.nonce).digest("hex");
  let permit: Permit | undefined;
  await runtime.commit(async tx => {
    const subject = await read(tx);
    if (!subject || subject.observed !== checkpoint.observed) return;
    const target = await eligibleIn(tx, subject, access, runtime.now(), key);
    const operation = parseCoding("operation", await codingOperations.valueIn(tx, key));
    if (!target || codingDigest(target) !== codingDigest(expected) || operation.ordinals.length || !valid()) return;
    const now = runtime.now();
    const binding = { target: expected, activation: subject.parent.activation, receiverBoot: challenge.receiver_boot, expiresAt: challenge.expires_at_ms };
    const dispatchId = codingDigest([binding, challengeDigest]);
    const dispatch: CodingDispatch = { ordinal: 1, dispatchId, epoch: String(route.owner_epoch ?? "local"), writerGeneration: expected.writer_generation,
      challengeDigest, attempt: expected.attempt_id, disposition: "attempting", createdAt: now, updatedAt: now, receiptRefs: [], verificationRefs: [],
      ...(expected.action === "counter" ? { counter: binding } : { effect: binding }) };
    if (dispatch.effect && !await matchesHistoryIn(tx, subject, operation, dispatch)) return;
    const quota = access.writer?.currentQuota();
    if (access.writer && !quota) return;
    if (quota && expected.action === "place_link") {
      if (!await reserveQuotaIn(tx, quota, dispatch, now)) return;
      delete subject.assignment.quotaWaitingSince;
      await wakeQueuedWriterIn(tx, subject, quota.pool, now);
    }
    operation.ordinals.push(dispatch);
    parseCoding("operation", operation);
    const claimed = await read(tx);
    if (claimed) {
      const member = claimed.parent.assignments.find(item => item.id === expected.assignment_id);
      const watched = new Set([expected.assignment_id, claimed.parent.objectiveId, ...claimed.assignment.claimKeys,
        ...claimed.assignment.operationKeys, ...(claimed.parent.intake?.map(item => item.key) ?? [])]);
      const lead = access.writer && codingDigest((await tx.doc(codingOpen)).leads?.filter(item => item.id === expected.assignment_id) ?? []);
      const deadline = Math.min(member?.spec.deadline ?? challenge.expires_at_ms, challenge.expires_at_ms);
      if (quota) watched.add(quotaKey(quota.pool));
      permit = { dispatchId, observed: claimed.observed, watched, lead,
        deadline: quota ? Math.min(deadline, quota.grant.expiresAt, quota.observation.expiresAt) : deadline };
    }
  }, context, { persistence: { kind: "immediate" } });
  if (!permit) return;
  const claim = permit;
  permit = undefined;

  const guard = handoffGuard(access, claim, key, expected.assignment_id);
  try {
    let eligible = false;
    await runtime.commit(async tx => {
      eligible = await guard.eligible(tx, await read(tx), runtime.now());
    }, context);
    const current = () => eligible && guard.current(runtime.now());
    const result = await call({ type: "apply", challenge }, () => current() && valid());
    return { via: "apply", key, sessionId, dispatchId: claim.dispatchId, observed: current() && consent() ? claim.observed : undefined,
      receipt: result?.type === "applied" ? result.receipt : undefined };
  } finally { guard.detach(); }
}

async function matchesHistoryIn(tx: Tx, subject: Subject, operation: CodingOperation, dispatch: CodingDispatch) {
  const candidate = { ...operation, ordinals: [dispatch] };
  if (!validCoding("operation", candidate) || !bindingMatches(candidate, dispatch)) return false;
  const history = currentWriterRecords(subject.assignment, await historyIn(tx, subject.assignment)).filter(item => writerOperation(item, subject.parent));
  if (history.at(-1)?.key !== operation.key) return false;
  return writerHistoryMatches([...history.slice(0, -1), candidate], subject.parent, subject.assignment);
}

export async function settleOperationIn(tx: Tx, evidence: Evidence, current: Snapshot | undefined, now: number): Promise<"inspect" | "park"> {
  const operation = parseCoding("operation", await codingOperations.valueIn(tx, evidence.key));
  const dispatch = operation.ordinals[0];
  const binding = dispatch?.effect ?? dispatch?.counter;
  if (!dispatch || !binding || !bindingMatches(operation, dispatch) || dispatch.dispatchId !== evidence.dispatchId ||
      (dispatch.disposition !== "attempting" && dispatch.disposition !== "unknown")) return "park";
  const { receipt } = evidence;
  dispatch.disposition = "unknown";
  dispatch.updatedAt = Math.max(now, dispatch.updatedAt);
  if (!receipt || !uuid.test(receipt.receipt_id) || receipt.challenge_digest !== dispatch.challengeDigest ||
      receipt.receiver_boot !== binding.receiverBoot || codingDigest(receipt.target) !== codingDigest(binding.target)) return "park";
  const disposition = evidence.via === "apply" && current && current.observed === evidence.observed ? "accepted" : "observed";
  const settled = { ...dispatch, disposition, receiptRefs: [receipt.receipt_id] } satisfies CodingDispatch;
  if (dispatch.effect) {
    const { proof } = receipt;
    if (!current || !proof || (proof.type === "started" && evidence.sessionId && proof.session_id !== evidence.sessionId)) return "park";
    settled.effect = { ...dispatch.effect, proof };
    if (!await matchesHistoryIn(tx, current, operation, settled)) return "park";
    if (proof.type === "placed") {
      const { assignment } = current;
      const attempts = assignment.desired === "drain" ? assignment.drainingAttemptRefs : assignment.activeAttemptRefs;
      if (!attempts.includes(proof.launch_id)) attempts.push(proof.launch_id);
      parseCoding("assignment", assignment);
    }
  } else if (receipt.proof !== undefined) return "park";
  operation.ordinals[0] = settled;
  parseCoding("operation", operation);
  return settled.effect && disposition === "accepted" ? "inspect" : "park";
}
