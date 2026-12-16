import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingAudience } from "../generated/CodingAudience.js";
import type { CodingDecision } from "../generated/CodingDecision.js";
import type { CodingDecisionOffer } from "../generated/CodingDecisionOffer.js";
import type { CodingDecisionReply } from "../generated/CodingDecisionReply.js";
import type { CodingOperation } from "../generated/CodingOperation.js";
import type { CodingParent } from "../generated/CodingParent.js";
import { codingDigest, operationKey } from "./records.js";

export function ownsParent(parent: CodingParent, audience: CodingAudience): boolean {
  return parent.cause.coordinator === audience.coordinator && parent.cause.principal === audience.principal &&
    parent.isolation === audience.isolation && parent.destination === audience.destination;
}

export function nativeQuestion(offer: CodingDecisionOffer): string {
  return codingDigest([offer.producer.attempt, offer.producer.incarnation, offer.turnId, offer.nativeRequestId]);
}

export function episodeId(audience: CodingAudience, offer: CodingDecisionOffer): string {
  return codingDigest(["agent.coding.decision", 1, audience, offer]);
}

export function noticeRequest(decision: CodingDecision): string {
  return "coding-notice:" + codingDigest([decision.id, decision.audience.destination]);
}

export function answerReceipt(reply: CodingDecisionReply): string {
  return codingDigest(["agent.coding.answer", 1, reply]);
}

/** An empty ordinal list reserves the slot. It confers no dispatch authority. */
export function answerOperation({ id, audience, offer }: CodingDecision, choice: CodingDecisionReply["choice"]): CodingOperation {
  const identity = { coordinator: audience.coordinator, assignmentId: offer.assignmentId, cause: id,
    slot: "answer", target: nativeQuestion(offer) };
  return { ...identity, version: 1, key: operationKey(identity), payloadDigest: codingDigest([offer.digest, choice]),
    preconditionsDigest: codingDigest([audience, offer]), ordinals: [] };
}

export function answerDispatchId(key: string, receiptId: string, challengeDigest: string): string {
  return codingDigest(["agent.coding.answer.dispatch", 1, key, receiptId, challengeDigest]);
}

export function answerBindingMatches(decision: CodingDecision, operation: CodingOperation): boolean {
  const { answer, offer, audience } = decision;
  if (!answer || !offer.choices.includes(answer.choice) || decision.id !== episodeId(audience, offer)) return false;
  const { coordinator, lane, epoch } = audience;
  const receipt = answerReceipt({ coordinator, lane, epoch, parentId: offer.parentId, assignmentId: offer.assignmentId,
    decisionId: decision.id, requestId: answer.requestId, expectedRevision: offer.revision, expectedVersion: offer.version,
    digest: offer.digest, choice: answer.choice });
  if (receipt !== answer.receiptId || codingDigest({ ...operation, ordinals: [] }) !== codingDigest(answerOperation(decision, answer.choice))) return false;
  const [dispatch] = operation.ordinals;
  if (!dispatch) return true;
  if (operation.ordinals.length !== 1 || dispatch.ordinal !== 1 || dispatch.counter || dispatch.epoch !== epoch ||
      dispatch.writerGeneration !== offer.writerGeneration || dispatch.attempt !== offer.producer.attempt ||
      dispatch.createdAt >= offer.expiresAt || dispatch.updatedAt < dispatch.createdAt || !/^[0-9a-f]{64}$/u.test(dispatch.challengeDigest) ||
      dispatch.dispatchId !== answerDispatchId(operation.key, receipt, dispatch.challengeDigest)) return false;
  const { delivery } = answer;
  if (delivery.type === "resolved") return dispatch.disposition === "observed" && /^[0-9a-f]{64}$/u.test(delivery.resolutionRef) && dispatch.receiptRefs.length === 1 &&
    dispatch.receiptRefs[0] === receipt && dispatch.verificationRefs.length === 1 && dispatch.verificationRefs[0] === delivery.resolutionRef;
  return delivery.type === "unknown" && (dispatch.disposition === "attempting" || dispatch.disposition === "unknown") &&
    !dispatch.receiptRefs.length && !dispatch.verificationRefs.length;
}

export function matchesBinding(parent: CodingParent, assignment: CodingAssignment, offer: CodingDecisionOffer): boolean {
  const member = parent.assignments.find(item => item.id === assignment.id);
  const { producer } = offer;
  return member?.spec.subject === offer.head && offer.parentId === parent.objectiveId && offer.assignmentId === assignment.id &&
    offer.revision === parent.revision && offer.revision === assignment.revision && offer.activation === parent.activation &&
    offer.writerGeneration === assignment.writerGeneration && assignment.activeAttemptRefs.includes(producer.attempt) &&
    !assignment.drainingAttemptRefs.includes(producer.attempt) && !assignment.priorAttemptRefs.includes(producer.attempt) &&
    member.spec.producers.some(item => codingDigest(item) === codingDigest(producer)) &&
    assignment.cursors.some(cursor => codingDigest(cursor.producer) === codingDigest(producer));
}

export function actionable(parent: CodingParent, assignment: CodingAssignment, decision: CodingDecision, now: number): boolean {
  if (decision.closed || decision.answer || now >= decision.offer.expiresAt || !matchesBinding(parent, assignment, decision.offer)) return false;
  return !assignment.decisions?.some(other => other.answer && other.answer.delivery.type !== "resolved" &&
    nativeQuestion(other.offer) === nativeQuestion(decision.offer));
}

/** A closed question and an outstanding answer can coexist. */
export function reconcileDecisions(parent: CodingParent, assignment: CodingAssignment, now: number): void {
  for (const decision of assignment.decisions ?? []) {
    if (decision.closed) continue;
    if (parent.stopped || assignment.desired !== "inspect") decision.closed = "cancelled";
    else if (!matchesBinding(parent, assignment, decision.offer)) decision.closed = "superseded";
    else if (decision.offer.expiresAt <= now) decision.closed = "expired";
  }
}
