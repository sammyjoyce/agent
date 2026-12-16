import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, JsonObject, Tx } from "@earendil-works/pi-durable";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingDecision } from "../generated/CodingDecision.js";
import type { CodingOperation } from "../generated/CodingOperation.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingResourceDisposition } from "../generated/CodingResourceDisposition.js";
import type { CodingSettlement } from "../generated/CodingSettlement.js";
import { ownedResourcesIn } from "../resource-records.js";
import type { TaskStore } from "../tasks.js";
import { codingTaskId } from "./admission.js";
import type { CodingAuthority, ResolutionAccess } from "./authority.js";
import { answerBindingMatches, answerOperation, episodeId, ownsParent } from "./decision-state.js";
import { linkedHandoff } from "./handoff.js";
import { holdsLeadClaims, leadIn } from "./matching.js";
import { publicationBound } from "./publication.js";
import { codingDigest, CodingError, codingOpen, codingOperations, parseCoding } from "./records.js";
import { sealRetirementInventory } from "./retirement.js";
import { verifiedWriterKeys } from "./writer-exit.js";

export function codingDeliveryStatus(parent: CodingParent) {
  if (!parent.resolution || !parent.retirements) return "open";
  return parent.retirements.some(({ disposition, attempt }) => disposition.type === "cleanupPending" &&
    disposition.finalRemovalRef && attempt?.state.type !== "proven") ? "removalPending" : "delivered";
}

function subjectDigest(task: JsonObject, parent: CodingParent, assignment: CodingAssignment, operations: CodingOperation[]) {
  const { resolution: _resolution, retirements, stopped: _stop, ...objective } = parent;
  const { route, ...work } = assignment;
  if (!retirements || (route.type !== "current" && route.type !== "retired")) throw new CodingError("Missing resolution subject");
  const id = route.type === "current" ? route.taskId : route.previousTaskId;
  const inventory = retirements.map(({ disposition, targetDigest }) => ({ disposition, targetDigest }));
  return codingDigest(["agent.coding.resolution", 1, objective, work, id, route.ordinal, route.arm, operations, inventory,
    task.conversation_id, task.delivery_conversation_id, task.outcome, task.summary, task.worker, task.agents, task.pending]);
}

function checkEffects(parent: CodingParent, assignment: CodingAssignment, operations: CodingOperation[], settlement: CodingSettlement) {
  const writers = verifiedWriterKeys(parent, assignment, operations);
  const answers = new Map<string, CodingDecision>();
  for (const decision of assignment.decisions ?? []) {
    const { answer, offer, audience } = decision;
    if (offer.parentId !== parent.objectiveId || offer.assignmentId !== assignment.id || !ownsParent(parent, audience) ||
        decision.id !== episodeId(audience, offer) || (answer ? answer.delivery.type !== "resolved" : !decision.closed)) {
      throw new CodingError("Outstanding coding decision");
    }
    if (answer) {
      const key = answerOperation(decision, answer.choice).key;
      if (answers.has(key)) throw new CodingError("Duplicate coding answer");
      answers.set(key, decision);
    }
  }
  const latest = assignment.proofs?.at(-1)?.proof;
  let publication: CodingSettlement["publication"] = "none";
  for (const operation of operations) {
    if (writers.has(operation.key)) continue;
    const dispatch = operation.ordinals[0];
    if (operation.assignmentId !== assignment.id || operation.coordinator !== parent.cause.coordinator || !dispatch ||
        operation.ordinals.length !== 1 || dispatch.disposition !== "observed" || dispatch.updatedAt > settlement.observedAt ||
        dispatch.updatedAt < dispatch.createdAt || !dispatch.verificationRefs.length || !dispatch.receiptRefs.length) {
      throw new CodingError("Unsettled coding operation");
    }
    const decision = answers.get(operation.key);
    if (decision && !dispatch.publisher && answerBindingMatches(decision, operation)) {
      answers.delete(operation.key);
      continue;
    }
    const subject = operation.publication;
    if (!subject || !latest?.git || !publicationBound(operation, parent) || !dispatch.publisher?.receipt || subject.revision !== parent.revision ||
        subject.activation !== parent.activation || subject.writerGeneration !== assignment.writerGeneration ||
        codingDigest(subject.result) !== codingDigest(settlement.result) || subject.head !== latest.git.head || subject.base !== latest.git.base ||
        dispatch.publisher.grant.publisher === latest.writer || dispatch.publisher.grant.publisher === latest.verifier ||
        (publication !== "none" && (publication !== "push" || subject.action.type === "push"))) {
      throw new CodingError("Unverified coding effect or stale publication");
    }
    publication = subject.action.type;
  }
  if (answers.size || publication !== settlement.publication) throw new CodingError("Missing answer or publication receipt");
}

export function checkResolution(task: JsonObject, parent: CodingParent, assignment: CodingAssignment, operations: CodingOperation[]) {
  const resolution = parent.resolution;
  if (!resolution || !parent.intake || parent.seeded !== 1 || parent.assignments.length !== 1 || !parent.retirements ||
      parent.continuationRefs.length || parent.cleanupRefs.length || assignment.incomplete || assignment.desired !== "inspect" ||
      assignment.activeAttemptRefs.length || assignment.drainingAttemptRefs.length || assignment.decisionRefs.length ||
      assignment.processedRev !== assignment.factRev || assignment.lastCompleteInspection === undefined ||
      assignment.cursors.reduce((count, cursor) => count + cursor.through, 0) !== assignment.facts.length ||
      new Set(assignment.operationKeys).size !== operations.length || codingDigest(assignment.operationKeys) !== codingDigest(operations.map(op => op.key))) {
    throw new CodingError("Unresolved coding obligations");
  }
  const { resolvedAt, settlement } = resolution;
  const { observer, observedAt, expiresAt, result } = settlement;
  const latest = assignment.proofs?.at(-1), member = parent.assignments[0];
  if (!latest || !member || member.id !== assignment.id || latest.proof.verdict !== "pass" ||
      latest.proof.subject !== member.spec.subject || latest.proof.activation !== parent.activation || latest.proof.revision !== parent.revision ||
      latest.proof.writerGeneration !== assignment.writerGeneration || latest.intakeDigest !== parent.intake.at(-1)?.digest ||
      latest.proof.artifactDigest !== result.artifactDigest || assignment.proofRefs.at(-1) !== result.resultId ||
      settlement.destination !== parent.destination || task.delivery_conversation_id !== parent.destination ||
      settlement.subjectDigest !== subjectDigest(task, parent, assignment, operations)) throw new CodingError("Stale coding resolution subject");
  if (observer !== observer.trim() || observer === latest.proof.writer || observer === parent.cause.principal || observer === assignment.id ||
      member.spec.producers.some(item => item.id === observer) || !settlement.writersQuiescent || !settlement.descendantsQuiescent ||
      !settlement.inputsSettled || observedAt < latest.recordedAt || observedAt < assignment.lastCompleteInspection ||
      observedAt > resolvedAt || resolvedAt >= expiresAt || expiresAt - observedAt > 60_000) throw new CodingError("Missing independent writer quiescence");
  const handoffs = parent.handoffs ?? [];
  if (handoffs.length !== (parent.mode === "mixed" ? 1 : 0)) throw new CodingError("Incomplete coding delivery");
  for (const handoff of handoffs) {
    const { condition, state } = handoff;
    if (!linkedHandoff(parent, assignment, handoff) || state.type !== "admitted" || codingDigest(state.result) !== codingDigest(result) ||
        condition.revision !== parent.revision || condition.activation !== parent.activation || condition.writerGeneration !== assignment.writerGeneration ||
        condition.destination !== parent.destination || condition.principal !== parent.cause.principal || condition.grantRef !== parent.grantRef ||
        condition.isolation !== parent.isolation || condition.predicate !== member.spec.predicate || condition.subject !== member.spec.subject) {
      throw new CodingError("Stale coding delivery");
    }
  }
  checkEffects(parent, assignment, operations, settlement);
}

export async function codingResolutionSubjectIn(tx: Tx, tasks: TaskStore, parentId: string, decisions: readonly CodingResourceDisposition[]) {
  const saved = await tasks.codingIn(tx, parentId), member = saved?.parent.assignments[0];
  const task = await tasks.findIn(tx, parentId);
  if (!task || !saved || !member || codingTaskId(saved.parent.cause) !== parentId) throw new CodingError("Missing coding parent");
  const open = parseCoding("open", await tx.doc(codingOpen));
  const lead = await leadIn(tx, tasks, open, member.id);
  const { parent, assignment, available } = lead;
  if (assignment.parentId !== parentId || new Set(open.assignments).size !== open.assignments.length) throw new CodingError("Invalid coding membership");
  if (!holdsLeadClaims(lead)) throw new CodingError("Unprotected coding resource");
  const operations = [];
  for (const key of assignment.operationKeys) operations.push(parseCoding("operation", await codingOperations.valueIn(tx, key)));
  const inventory = await ownedResourcesIn(tx, parentId);
  const retirements = sealRetirementInventory(parent, inventory, decisions);
  const proposal = parseCoding("parent", { ...parent, retirements });
  if (!parent.resolution && (!available || retirements.some(item => item.attempt) ||
      inventory.some(item => item.state.state !== "ready" || item.consumers.length !== 1 || item.consumers[0] !== parentId))) {
    throw new CodingError("Unavailable coding lead or resource");
  }
  return { parent, assignment, task, operations, conversationId: saved.conversationId, retirements,
    digest: subjectDigest(task, proposal, assignment, operations) };
}

export async function readCodingResolutionSubjectDigest(tasks: TaskStore, authority: CodingAuthority, parentId: string, decisions: readonly CodingResourceDisposition[]) {
  const plan = structuredClone(decisions);
  return tasks.session.commit(async tx => {
    authority.requireSupervisor(tasks);
    return (await codingResolutionSubjectIn(tx, tasks, parentId, plan)).digest;
  }, BACKGROUND_CONTEXT);
}

export function checkSettlementReadback(access: ResolutionAccess, settlement: CodingSettlement) {
  for (const digest of [settlement.quiescenceDigest, settlement.deliveryDigest]) {
    const data = access.evidence(digest);
    if (!data?.length || data.length > 1024 * 1024 || createHash("sha256").update(data).digest("hex") !== digest) {
      throw new CodingError("Missing coding settlement evidence");
    }
  }
}

export async function requirePiQuiescenceIn(tx: Tx, conversationId: ConversationId, parkedSupervisorId?: number) {
  for (const status of ["pending", "running", "waiting", "sleeping", "completing"] as const) {
    const page = await tx.scanTasks({ conversationId, status }, 2);
    if (page.next || page.items.some(item => item.id !== parkedSupervisorId)) throw new CodingError("Coding parent has unfinished Pi work");
  }
}
