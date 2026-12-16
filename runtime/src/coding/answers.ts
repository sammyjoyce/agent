import { isDeepStrictEqual } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import type { CommitOptions, ConversationId, TaskId, Tx } from "@earendil-works/pi-durable";
import type { CodingAnswer } from "../generated/CodingAnswer.js";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingCheckpoint } from "../generated/CodingCheckpoint.js";
import type { CodingDecision } from "../generated/CodingDecision.js";
import type { CodingOpen } from "../generated/CodingOpen.js";
import type { CodingParent } from "../generated/CodingParent.js";
import { validCoding } from "../protocol.js";
import type { TaskStore } from "../tasks.js";
import { codingTaskId } from "./admission.js";
import { checkIntake, claimLink, holderFor, leadIndex } from "./changes.js";
import { answerBindingMatches, answerDispatchId, answerOperation, matchesBinding, ownsParent } from "./decision-state.js";
import { liveDecisionIn } from "./decisions.js";
import { intakeProducer, markChanged } from "./facts.js";
import type { CodingNoticeAccess } from "./notices.js";
import { receiverReply } from "./receiver.js";
import { assignmentIn, codingClaims, codingDigest, codingOpen, codingOperations, parseCoding, reservationIn } from "./records.js";
import { checkScopeClaim, claimKey, conflicts } from "./scopes.js";

type Subject = Pick<CodingDecision, "audience" | "offer"> & Pick<CodingAnswer, "receiptId" | "choice"> & {
  key: string; ordinal: 1; target: string;
};
type Target = Pick<Subject, "target" | "receiptId" | "choice"> & {
  head: string; scopeDigest: string; grantRef: string; budgetRef: string; expiresAt: number; receiverBoot: string; channelId: string;
};
type Challenge = Pick<Target, "expiresAt" | "receiverBoot" | "channelId"> & { subject: Subject; grantDigest: string; nonce: string };
type Resolution = { subject: Subject; challengeDigest: string; resolutionRef: string };

export type AnswerAccess = CodingNoticeAccess & {
  readonly tasks: TaskStore;
  readonly closed: AbortSignal;
  readonly timeoutMs: number;
  answerGrant(parentId: string, fingerprint: string): string | undefined;
  currentTarget(key: string): Target | undefined;
  prepare(subject: Subject, signal: AbortSignal): Promise<Challenge | undefined>;
  apply(take: () => Challenge | undefined, signal: AbortSignal): Promise<void>;
  inspect(key: string, signal: AbortSignal): Promise<Resolution | undefined>;
};

export type NativeReceiver = Omit<AnswerAccess, "tasks" | "authority" | "current" | "answerGrant">;

export function nextAnswer(assignment: CodingAssignment, access: AnswerAccess | undefined, now: number) {
  if (!access || access.closed.aborted) return;
  const decisions = assignment.decisions ?? [];
  const due = decisions.find(item => item.answer?.delivery.type === "unknown") ??
    decisions.find(item => item.answer?.delivery.type === "pending" && !item.closed && item.offer.expiresAt > now);
  if (due?.answer) return answerOperation(due, due.answer.choice).key;
}

type Runtime = {
  readonly taskId: TaskId<null>;
  readonly conversationId: ConversationId;
  readonly signal: AbortSignal;
  now(): number;
  commit(change: (tx: Tx) => Promise<undefined>, context: Context, options?: CommitOptions): Promise<void>;
};
type Snapshot = { tasks: TaskStore; parent: CodingParent; assignment: CodingAssignment; observed: string };
type Work = { subject: Subject; action: "inspect"; challengeDigest: string } |
  { subject: Subject; action: "prepare"; target: Target; fingerprint: string; deadline: number; watched: Set<string> };
type Settlement = (tx: Tx) => Promise<void>;
const uuid = /^(?!00000000-0000-0000-0000-000000000000)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

function owner(access: AnswerAccess, subject: Subject) {
  access.authority.requireSupervisor(access.tasks);
  return isDeepStrictEqual(access.current(subject.offer.parentId), subject.audience);
}

function current(access: AnswerAccess, { subject, target, fingerprint, deadline }: Extract<Work, { action: "prepare" }>, now: number) {
  const { assignmentId, producer, turnId, nativeRequestId } = subject.offer;
  return now < deadline && owner(access, subject) && access.answerGrant(subject.offer.parentId, fingerprint) === target.grantRef &&
    isDeepStrictEqual(access.currentTarget(subject.key), target) &&
    isDeepStrictEqual(access.currentOffer({ assignmentId, producer: { ...producer }, turnId, nativeRequestId }), subject.offer);
}

function membershipDigest({ admissionsDisabled: _disabled, ...open }: CodingOpen) {
  return codingDigest(open);
}

async function managedScopeIn(tx: Tx, { parent, assignment }: Snapshot) {
  const member = parent.assignments[0];
  if (!member || !parent.intake || member.spec.prerequisites.length ||
      assignment.id !== codingDigest(["agent.coding.assignment", 1, parent.objectiveId, member.spec.slot]) ||
      codingDigest(assignment.cursors.map(cursor => cursor.producer)) !== codingDigest(member.spec.producers)) return;
  const open = parseCoding("open", await tx.doc(codingOpen));
  const index = open.leads?.find(item => item.id === assignment.id);
  if (!index || !open.assignments.includes(assignment.id) || codingDigest(index) !== codingDigest(leadIndex(member, parent.fingerprint)) ||
      codingDigest(index.claimKeys) !== codingDigest(assignment.claimKeys) || codingDigest(assignment.claimKeys) !== codingDigest(member.spec.scopes.map(claimKey))) return;
  const links = [];
  for (const ref of parent.intake) links.push(claimLink(ref.key, parseCoding("claim", await codingClaims.valueIn(tx, ref.key))));
  const holder = holderFor(parent.objectiveId, member, assignment.writerGeneration, checkIntake(parent, assignment, links).root);
  for (const scope of member.spec.scopes) {
    const id = claimKey(scope), { claim, reservation } = await reservationIn(tx, assignment, id);
    if (checkScopeClaim(id, claim).gate?.type !== "managed" || codingDigest(reservation.holder) !== codingDigest(holder) ||
        reservation.releaseEvidence.length || codingDigest(reservation.scope) !== codingDigest(scope) ||
        codingDigest(reservation.operationKeys) !== codingDigest(assignment.operationKeys) ||
        claim.reservations.some(other => other !== reservation && conflicts(other, scope, holder))) return;
  }
  return index.scopeDigest;
}

async function workIn(tx: Tx, runtime: Runtime, snapshot: Snapshot, key: string, access: AnswerAccess): Promise<Work | undefined> {
  const { tasks, parent, assignment } = snapshot;
  if (tasks !== access.tasks || assignment.route.type !== "current" || assignment.route.taskId !== runtime.taskId ||
      !assignment.operationKeys.includes(key) || !parent.intake || parent.objectiveId !== codingTaskId(parent.cause) ||
      assignment.parentId !== parent.objectiveId || !await liveDecisionIn(tx, assignment, runtime.conversationId)) return;
  const operation = parseCoding("operation", await codingOperations.valueIn(tx, key));
  const decision = assignment.decisions?.find(item => item.id === operation.cause);
  if (!decision?.answer || operation.key !== key || !answerBindingMatches(decision, operation)) return;
  const { offer, answer, audience } = decision;
  if (answer.delivery.type === "resolved" || !ownsParent(parent, audience) || offer.assignmentId !== assignment.id || offer.parentId !== assignment.parentId) return;
  const subject: Subject = { key, ordinal: 1, target: operation.target, choice: answer.choice, receiptId: answer.receiptId,
    audience: { ...audience }, offer: { ...offer, choices: [...offer.choices], producer: { ...offer.producer } } };
  if (!owner(access, subject)) return;
  const [dispatch] = operation.ordinals;
  if (dispatch) return { subject, action: "inspect", challengeDigest: dispatch.challengeDigest };

  if (decision.closed || answer.delivery.type !== "pending" || parent.stopped || assignment.desired !== "inspect" ||
      assignment.lastCompleteInspection === undefined || assignment.decisionRefs.length || assignment.activeAttemptRefs.length !== 1 ||
      assignment.drainingAttemptRefs.length || offer.producer.id === intakeProducer.id || !matchesBinding(parent, assignment, offer)) return;
  const answers = new Set<string>();
  for (const item of assignment.decisions ?? []) {
    if (item.answer?.delivery.type === "unknown") return;
    if (item.answer) answers.add(answerOperation(item, item.answer.choice).key);
  }
  if (answers.size !== assignment.operationKeys.length || !assignment.operationKeys.every(id => answers.has(id))) return;
  const scopeDigest = await managedScopeIn(tx, snapshot);
  const target = structuredClone(access.currentTarget(key));
  if (!scopeDigest || !target || target.target !== subject.target || target.head !== offer.head || target.scopeDigest !== scopeDigest ||
      target.receiptId !== answer.receiptId || target.choice !== answer.choice || target.grantRef !== parent.grantRef || target.budgetRef !== parent.budgetRef ||
      !Number.isSafeInteger(target.expiresAt) || !uuid.test(target.channelId) || !uuid.test(target.receiverBoot)) return;
  const deadline = Math.min(target.expiresAt, offer.expiresAt, parent.assignments[0]?.spec.deadline ?? Infinity);
  const watched = new Set([parent.objectiveId, assignment.id, ...assignment.operationKeys, ...assignment.claimKeys, ...parent.intake.map(ref => ref.key)]);
  return { subject, action: "prepare", target, fingerprint: parent.fingerprint, deadline, watched };
}

function settle(subject: Subject, challengeDigest: string, proof: Resolution | undefined, now: number): Settlement {
  const resolution = proof?.challengeDigest === challengeDigest && isDeepStrictEqual(proof.subject, subject) &&
    /^[0-9a-f]{64}$/u.test(proof.resolutionRef) ? proof.resolutionRef : undefined;
  return async tx => {
    const assignment = await assignmentIn(tx, subject.offer.assignmentId);
    const operation = parseCoding("operation", await codingOperations.valueIn(tx, subject.key));
    const decision = assignment.decisions?.find(item => item.id === operation.cause), dispatch = operation.ordinals[0];
    if (operation.key !== subject.key || !assignment.operationKeys.includes(subject.key) || assignment.parentId !== subject.offer.parentId ||
        !decision?.answer || decision.answer.delivery.type !== "unknown" || !dispatch || dispatch.challengeDigest !== challengeDigest ||
        decision.answer.receiptId !== subject.receiptId || !answerBindingMatches(decision, operation)) return;
    if (resolution) {
      dispatch.disposition = "observed";
      dispatch.receiptRefs.push(subject.receiptId);
      dispatch.verificationRefs.push(resolution);
      decision.answer.delivery = { type: "resolved", resolutionRef: resolution };
      markChanged(assignment);
    } else if (dispatch.disposition === "attempting") dispatch.disposition = "unknown";
    else return;
    dispatch.updatedAt = Math.max(dispatch.updatedAt, now);
    parseCoding("operation", operation);
  };
}

export async function actAnswer(runtime: Runtime, context: Context, checkpoint: Extract<CodingCheckpoint, { phase: "act" }>,
  access: AnswerAccess | undefined, read: (tx: Tx) => Promise<Snapshot | undefined>): Promise<Settlement | undefined> {
  if (!access || access.authority.held || !Number.isSafeInteger(access.timeoutMs) || access.timeoutMs < 1 || access.timeoutMs > 60_000) return;
  const signal = AbortSignal.any([runtime.signal, access.closed, AbortSignal.timeout(access.timeoutMs)]);
  const { key, observed } = checkpoint;
  let work: Work | undefined;
  await runtime.commit(async tx => {
    const snapshot = await read(tx);
    if (snapshot && !signal.aborted) work = await workIn(tx, runtime, snapshot, key, access);
    if (work?.action === "prepare" && snapshot?.observed !== observed) work = undefined;
  }, context);
  if (!work || signal.aborted) return;
  const { subject } = work;
  const inspect = async (digest: string) => {
    const proof = owner(access, subject) ? await receiverReply(signal, () => access.inspect(key, signal)) : undefined;
    return settle(subject, digest, !signal.aborted && owner(access, subject) ? proof : undefined, runtime.now());
  };
  if (work.action === "inspect") return inspect(work.challengeDigest);
  const plan = work, start = runtime.now();
  if (!current(access, plan, start)) return;
  const challenge = structuredClone(await receiverReply(signal, () => access.prepare(structuredClone(subject), signal)));
  if (!challenge || !uuid.test(challenge.nonce) || !Number.isSafeInteger(challenge.expiresAt) ||
      challenge.expiresAt > Math.min(start + access.timeoutMs, plan.deadline) || !isDeepStrictEqual(challenge.subject, subject) ||
      challenge.receiverBoot !== plan.target.receiverBoot || challenge.channelId !== plan.target.channelId || challenge.grantDigest !== codingDigest(plan.target)) return;
  const valid = (now: number) => !signal.aborted && now >= start && now < challenge.expiresAt && current(access, plan, now);
  const challengeDigest = codingDigest(challenge);
  let claimed: string | undefined;
  let membership: string | undefined;
  await runtime.commit(async tx => {
    const snapshot = await read(tx);
    if (!snapshot || snapshot.observed !== observed) return;
    const checked = await workIn(tx, runtime, snapshot, key, access);
    if (checked?.action !== "prepare" || !isDeepStrictEqual(checked.subject, subject)) return;
    const operation = parseCoding("operation", await codingOperations.valueIn(tx, key));
    const answer = snapshot.assignment.decisions?.find(item => item.id === operation.cause)?.answer;
    const now = runtime.now();
    if (!answer || operation.ordinals.length || !valid(now)) return;
    const dispatchId = answerDispatchId(key, subject.receiptId, challengeDigest);
    operation.ordinals.push({ ordinal: 1, dispatchId, epoch: subject.audience.epoch, writerGeneration: subject.offer.writerGeneration,
      challengeDigest, attempt: subject.offer.producer.attempt, disposition: "attempting", createdAt: now, updatedAt: now, receiptRefs: [], verificationRefs: [] });
    answer.delivery = { type: "unknown" };
    markChanged(snapshot.assignment);
    parseCoding("operation", operation);
    membership = membershipDigest(await tx.doc(codingOpen));
    claimed = (await read(tx))?.observed;
  }, context, { persistence: { kind: "immediate" } });
  if (!claimed) return;

  let permit: Challenge | undefined = challenge;
  const observer = access.tasks.session.observeCommits({ advance({ changes }) {
    for (const change of changes) {
      if (change.type === "task" && change.value.id === runtime.taskId) permit = undefined;
      if (change.type !== "document") continue;
      if (change.record.key && plan.watched.has(change.record.key)) permit = undefined;
      if (change.record.kind === codingOpen.definition.kind && (change.kind !== "change" || !validCoding("open", change.value) ||
          membershipDigest(change.value) !== membership)) permit = undefined;
    }
  }, end() { permit = undefined; } });
  try {
    await runtime.commit(async tx => {
      const snapshot = await read(tx);
      if (!snapshot || snapshot.observed !== claimed || !await liveDecisionIn(tx, snapshot.assignment, runtime.conversationId) ||
          await managedScopeIn(tx, snapshot) !== plan.target.scopeDigest) permit = undefined;
    }, context);
    if (permit && valid(runtime.now())) {
      const acknowledged = await receiverReply(signal, async () => {
        let spent = false;
        await access.apply(() => {
          const frame = permit;
          permit = undefined;
          if (!frame || !valid(runtime.now())) return;
          spent = true;
          return frame;
        }, signal);
        return spent;
      });
      if (acknowledged) return inspect(challengeDigest);
    }
    return settle(subject, challengeDigest, undefined, runtime.now());
  } finally { permit = undefined; observer.detach(); }
}
