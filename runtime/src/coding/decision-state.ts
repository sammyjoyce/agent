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
