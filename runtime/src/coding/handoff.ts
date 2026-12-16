import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, GenerationTask, type ConversationId, type EntryId, type EntryRecord, type Tx } from "@earendil-works/pi-durable";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingCondition } from "../generated/CodingCondition.js";
import type { CodingHandoff } from "../generated/CodingHandoff.js";
import type { CodingHandoffState } from "../generated/CodingHandoffState.js";
import type { CodingNextStep } from "../generated/CodingNextStep.js";
import type { CodingVerifiedResult } from "../generated/CodingVerifiedResult.js";
import type { TaskInput } from "../generated/TaskInput.js";
import type { TaskStore } from "../tasks.js";
import type { CodingAuthority } from "./authority.js";
import type { CodingProofs } from "./proofs.js";
import { assignmentIn, codingDigest, CodingError, parseCoding } from "./records.js";

type Change = { condition: CodingCondition; state: Exclude<CodingHandoffState, { type: "admitted" }> };
const instructions = {
  draftReply: "Draft a reply in the original conversation. Do not send it.",
  summarize: "Summarize the verified result in the original conversation.",
} satisfies Record<CodingNextStep, string>;

function handoffInputId(condition: CodingCondition, result: CodingVerifiedResult): string {
  return "coding:" + codingDigest(["agent.coding.delivery", 1, condition, result.resultId]);
}

export function linkedHandoff(parent: CodingParent, producer: CodingAssignment, { condition, state }: CodingHandoff): boolean {
  if (parent.mode !== "mixed" || parent.objectiveId !== condition.parentId || producer.id !== condition.producerId ||
      producer.parentId !== parent.objectiveId || condition.revision > parent.revision || condition.activation > parent.activation ||
      condition.writerGeneration > producer.writerGeneration) return false;
  if (state.type === "armed") return true;
  return producer.proofRefs.includes(state.result.resultId) && parent.acceptedEvidence.includes(state.result.resultId) &&
    (state.type !== "admitted" || state.inputId === handoffInputId(condition, state.result));
}

function advance(handoff: CodingHandoff, change: Change["state"]): TaskInput | undefined {
  const { state, condition } = handoff;
  function admit(next: CodingNextStep, result: CodingVerifiedResult): TaskInput {
    const inputId = handoffInputId(condition, result);
    handoff.state = { type: "admitted", next, result, inputId };
    return { id: inputId, mode: "follow_up", content: "Verified artifact sha256:" + result.artifactDigest + ". " + instructions[next] };
  }
  if (change.type === "armed") {
    if (state.type === "verified") return admit(change.next, state.result);
    if (state.next !== change.next) throw new CodingError("Conflicting next step for coding result");
  } else {
    if (state.type === "armed") return admit(state.next, change.result);
    if (codingDigest(state.result) !== codingDigest(change.result)) throw new CodingError("Conflicting verified coding result");
  }
  return undefined;
}

export async function recordHandoff(tasks: TaskStore, authority: CodingAuthority, proofs: CodingProofs, event: Change): Promise<void> {
  authority.requireSupervisor(tasks);
  const change = parseCoding("handoff", structuredClone(event));
  const { condition, state } = change;
  if (state.type === "admitted") throw new CodingError("Only the native outbox can admit a coding result");
  const { parentId, producerId } = condition;
  const queued = await tasks.admitWith(parentId, async tx => {
    authority.requireSupervisor(tasks);
    const saved = await tasks.codingIn(tx, parentId);
    const recipient = await tasks.findIn(tx, parentId);
    if (!saved || !recipient || recipient.state.state === "resolved" || recipient.delivery_conversation_id !== condition.destination) {
      throw new CodingError("Coding delivery has no current recipient");
    }
    const { parent, conversationId } = saved;
    const producer = await assignmentIn(tx, producerId);
    const member = parent.assignments.find(item => item.id === producerId);
    if (!member || parent.mode !== "mixed" || parent.stopped || parent.seeded !== parent.assignments.length ||
        parent.activation !== condition.activation || parent.revision !== condition.revision || parent.grantRef !== condition.grantRef ||
        parent.cause.principal !== condition.principal || parent.destination !== condition.destination || parent.isolation !== condition.isolation ||
        producer.parentId !== parentId || producer.revision !== condition.revision || producer.writerGeneration !== condition.writerGeneration || producer.desired !== "inspect" ||
        producer.route.type !== "current" || producer.incomplete || member.spec.predicate !== condition.predicate || member.spec.subject !== condition.subject) {
      throw new CodingError("Stale or unauthorized coding handoff");
    }
    const key = codingDigest(condition);
    const prior = parent.handoffs?.find(item => codingDigest(item.condition) === key);
    if (prior && !linkedHandoff(parent, producer, prior)) throw new CodingError("Missing coding handoff evidence");
    const handoff = prior ?? change;
    let input = prior && advance(prior, state);
    if (state.type === "verified") await proofs.authorizationIn(tx, producerId, state.result);
    else if (handoff.state.type === "armed") {
      const result = await proofs.latestPassIn(tx, producerId);
      if (result) input = advance(handoff, { type: "verified", result });
    } else await proofs.authorizationIn(tx, producerId, handoff.state.result);
    const delivery = handoff.state;
    if (delivery.type !== "armed" && parent.handoffs?.some(item => codingDigest(item.condition) !== key &&
        item.state.type !== "armed" && item.state.result.resultId === delivery.result.resultId)) {
      throw new CodingError("Coding result already belongs to another condition");
    }
    if (!prior) {
      if (parent.handoffs) parent.handoffs.push(change);
      else parent.handoffs = [change];
    }
    parseCoding("parent", parent);
    if (!input) return { value: false };
    if (recipient.pending.some(item => item.id === input.id) || await tx.submissionByRequest(conversationId, input.id)) {
      throw new CodingError("Coding continuation collides with existing input");
    }
    return { value: true, input };
  });
  if (queued) await tasks.ensureActor({ task_id: parentId });
}

/** A done submission can precede native after-run work. Require the correlated terminal generation as well. */
export async function completedHandoff(reader: Pick<Tx, "submissionByRequest" | "task"> & {
  entry(id: EntryId): Promise<EntryRecord | undefined>;
}, conversationId: ConversationId, inputId: string): Promise<boolean> {
  const native = await reader.submissionByRequest(conversationId, inputId);
  if (native?.type !== "input" || native.status !== "done" || native.conversationId !== conversationId || native.requestId !== inputId) return false;
  const answer = await reader.entry(native.answer);
  if (!answer || !AssistantEntry.is(answer) || answer.conversationId !== conversationId || !answer.byTaskId ||
      !answer.model?.some(message => message.role === "assistant" && message.stopReason === "stop" &&
        message.content.some(part => part.type === "text" && part.text.trim()))) return false;
  const generation = await reader.task(answer.byTaskId);
  if (generation?.kind !== GenerationTask.definition.name || generation.conversationId !== conversationId ||
      generation.state.status !== "terminal" || generation.state.outcome.status !== "completed") return false;
  const result = generation.state.outcome.result;
  return typeof result === "object" && result !== null && !Array.isArray(result) && result.entryId === answer.id;
}

export async function handoffStatus(tasks: TaskStore, condition: CodingCondition) {
  return tasks.session.commit(async tx => {
    const saved = await tasks.codingIn(tx, condition.parentId);
    const handoff = saved?.parent.handoffs?.find(item => codingDigest(item.condition) === codingDigest(condition));
    if (!saved || !handoff) throw new CodingError("Unknown coding handoff");
    const { state } = handoff;
    if (state.type !== "admitted") return state.type;
    const record = await tx.submissionByRequest(saved.conversationId, state.inputId);
    if (!record) {
      const task = await tasks.findIn(tx, condition.parentId);
      return task?.pending.some(item => item.id === state.inputId) ? "pending" : "unknown";
    }
    if (record.type !== "input") throw new CodingError("Coding continuation is not a native input");
    if (record.status !== "done") return record.status;
    const answer = await tx.entry(AssistantEntry, record.answer);
    return answer?.model?.some(message => message.role === "assistant") ? "answered" : "unknown";
  }, BACKGROUND_CONTEXT);
}
