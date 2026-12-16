import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, Tx } from "@earendil-works/pi-durable";
import type { CodingAnswerDelivery } from "../generated/CodingAnswerDelivery.js";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingAudience } from "../generated/CodingAudience.js";
import type { CodingControlAction } from "../generated/CodingControlAction.js";
import type { CodingControlCommand } from "../generated/CodingControlCommand.js";
import type { CodingDecision } from "../generated/CodingDecision.js";
import type { CodingDecisionOffer } from "../generated/CodingDecisionOffer.js";
import type { CodingDecisionReply } from "../generated/CodingDecisionReply.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingWork } from "../generated/CodingWork.js";
import type { TaskStore } from "../tasks.js";
import { UserNoticeEntry } from "../transcript.js";
import { codingTaskId } from "./admission.js";
import type { CodingAuthority } from "./authority.js";
import { actionable, answerOperation, answerReceipt, episodeId, matchesBinding, nativeQuestion, noticeRequest, ownsParent, reconcileDecisions } from "./decision-state.js";
import { markChanged, signalCodingChangeIn } from "./facts.js";
import { assignmentIn, codingAssignments, codingDigest, CodingError, codingKind, codingOpen, codingOperations, codingSupervisorVersion,
  parseCoding, piTaskId, reservationIn, retainOperationIn } from "./records.js";

/** Server-owned callbacks, sampled inside the Session commit. Never deserialize these from a request. */
export type CodingAccess = {
  authority: CodingAuthority;
  current(parentId: string): CodingAudience | undefined;
  admissionGrant?(parentId: string, fingerprint: string): string | undefined;
  currentQuestion?(parent: CodingParent, offer: CodingDecisionOffer): boolean;
};

type Member = { assignment: CodingAssignment; live: boolean };
type Owner = { parent: CodingParent; conversationId: ConversationId; members: Member[]; audience: CodingAudience; canResume: boolean };
type Address = Pick<CodingDecisionOffer, "parentId" | "assignmentId">;
type Lane = Pick<CodingAudience, "coordinator" | "lane" | "epoch">;

function current(tasks: TaskStore, access: CodingAccess, parent: CodingParent, expected?: Lane): CodingAudience {
  access.authority.requireSupervisor(tasks);
  const audience = parseCoding("audience", structuredClone(access.current(parent.objectiveId)));
  if (!ownsParent(parent, audience) || (expected && (expected.coordinator !== audience.coordinator ||
      expected.lane !== audience.lane || expected.epoch !== audience.epoch))) throw new CodingError("Coding authority changed");
  return audience;
}

export async function liveDecisionIn(tx: Tx, assignment: CodingAssignment, conversationId: ConversationId): Promise<boolean> {
  const { route } = assignment;
  if (route.type !== "current" || assignment.incomplete ||
      assignment.cursors.reduce((count, cursor) => count + cursor.through, 0) !== assignment.facts.length) return false;
  const task = await tx.task(piTaskId(route.taskId));
  if (!task || task.abortRequested || task.state.status === "terminal" || task.state.status === "completing" ||
      task.kind !== codingKind || task.version !== codingSupervisorVersion || task.conversationId !== conversationId ||
      !task.background || task.owner !== undefined) return false;
  const input = parseCoding("input", task.input);
  return input.assignmentId === assignment.id && input.supervisorGeneration === assignment.supervisorGeneration;
}

async function ownerIn(tx: Tx, tasks: TaskStore, access: CodingAccess, parentId: string, expected?: Lane): Promise<Owner> {
  access.authority.requireSupervisor(tasks);
  const saved = await tasks.codingIn(tx, parentId);
  if (!saved || codingTaskId(saved.parent.cause) !== parentId) throw new CodingError("Unknown coding owner");
  const { parent, conversationId } = saved;
  const audience = current(tasks, access, parent, expected);
  const open = parseCoding("open", await tx.doc(codingOpen));
  const members: Member[] = [];
  for (const member of parent.assignments.slice(0, parent.seeded)) {
    const assignment = await assignmentIn(tx, member.id);
    if (assignment.parentId !== parentId || assignment.revision !== parent.revision || !open.assignments.includes(member.id) ||
        assignment.claimKeys.length !== member.spec.scopes.length || codingDigest(member.claimKeys) !== codingDigest(assignment.claimKeys)) {
      throw new CodingError("Missing coding membership");
    }
    for (const [index, key] of assignment.claimKeys.entries()) {
      const { reservation } = await reservationIn(tx, assignment, key);
      if (reservation.holder.type !== "assignment" || reservation.holder.role !== member.spec.role || reservation.releaseEvidence.length ||
          codingDigest(reservation.scope) !== codingDigest(member.spec.scopes[index])) throw new CodingError("Coding reservation changed");
    }
    members.push({ assignment, live: await liveDecisionIn(tx, assignment, conversationId) });
  }
  current(tasks, access, parent, audience);
  return { parent, conversationId, audience, members, canResume: !open.admissionsDisabled };
}

function available(owner: Owner, member: Member): boolean {
  const { parent } = owner, { assignment, live } = member;
  return live && !assignment.transfer && !parent.stopped && parent.seeded === parent.assignments.length && assignment.desired === "inspect" &&
    assignment.lastCompleteInspection !== undefined;
}

function memberFor(owner: Owner, id: string): Member {
  const member = owner.members.find(item => item.assignment.id === id);
  if (!member) throw new CodingError("Unknown coding assignment");
  return member;
}

function episodeFor(owner: Owner, assignment: CodingAssignment, id: string): CodingDecision {
  const decision = assignment.decisions?.find(item => item.id === id);
  if (!decision || codingDigest(decision.audience) !== codingDigest(owner.audience) || id !== episodeId(owner.audience, decision.offer)) {
    throw new CodingError("Unavailable coding decision");
  }
  return decision;
}

function checkRequest(owner: Owner, requestId: string): void {
  if (owner.parent.controls?.some(command => command.requestId === requestId) ||
      owner.members.some(({ assignment }) => assignment.decisions?.some(episode => episode.answer?.requestId === requestId))) {
    throw new CodingError("Coding request ID already used");
  }
}

/** Only a trusted adapter observing a live, typed native question may open an episode. */
export async function offerCodingDecision(tasks: TaskStore, access: CodingAccess, input: CodingDecisionOffer): Promise<string> {
  const offer = parseCoding("offer", structuredClone(input));
  if (new Set(offer.choices).size !== offer.choices.length) throw new CodingError("Duplicate coding choice");
  const id = await tasks.session.commit(async tx => {
    const owner = await ownerIn(tx, tasks, access, offer.parentId);
    const member = memberFor(owner, offer.assignmentId), { assignment } = member;
    const now = access.authority.now();
    if (!available(owner, member) || !matchesBinding(owner.parent, assignment, offer) || offer.expiresAt <= now) {
      throw new CodingError("Stale coding question");
    }
    const id = episodeId(owner.audience, offer);
    assignment.decisions ??= [];
    const episodes = assignment.decisions;
    const slot = nativeQuestion(offer);
    for (const previous of episodes) {
      if (previous.id === id) return id;
      if (nativeQuestion(previous.offer) !== slot) continue;
      if (previous.offer.version >= offer.version) throw new CodingError("Stale coding decision version");
      previous.closed ??= "superseded";
    }
    if (episodes.length >= 32) throw new CodingError("Coding decision limit reached");
    episodes.push({ id, offer, audience: owner.audience });
    markChanged(assignment);
    await signalCodingChangeIn(tx, assignment);
    current(tasks, access, owner.parent, owner.audience);
    if (offer.expiresAt <= access.authority.now()) throw new CodingError("Coding decision expired");
    return id;
  }, context);
  tasks.session.resume();
  return id;
}

/** Reserve the answer and all its exclusions atomically. This never sends a command. */
export async function respondCodingDecision(tasks: TaskStore, access: CodingAccess, input: CodingDecisionReply) {
  const reply = parseCoding("reply", structuredClone(input));
  const receipt = await tasks.session.commit(async tx => {
    const owner = await ownerIn(tx, tasks, access, reply.parentId, reply);
    const member = memberFor(owner, reply.assignmentId), { assignment } = member;
    const decision = episodeFor(owner, assignment, reply.decisionId), { offer } = decision;
    if (!matchesBinding(owner.parent, assignment, offer) || reply.expectedRevision !== owner.parent.revision || offer.version !== reply.expectedVersion ||
        offer.digest !== reply.digest || !offer.choices.includes(reply.choice)) throw new CodingError("Invalid coding reply");
    const receiptId = answerReceipt(reply);
    if (decision.answer?.receiptId === receiptId) return { receiptId, status: decision.answer.delivery.type };
    checkRequest(owner, reply.requestId);
    if (!available(owner, member) || !actionable(owner.parent, assignment, decision, access.authority.now()) ||
        access.currentQuestion?.(owner.parent, offer) === false) {
      throw new CodingError("Coding decision is not actionable");
    }
    await retainOperationIn(tx, tasks, answerOperation(decision, reply.choice));
    decision.answer = { requestId: reply.requestId, receiptId, choice: reply.choice, delivery: { type: "pending" } };
    markChanged(assignment);
    await signalCodingChangeIn(tx, assignment);
    current(tasks, access, owner.parent, reply);
    if (offer.expiresAt <= access.authority.now()) throw new CodingError("Coding decision expired");
    return { receiptId, status: decision.answer.delivery.type };
  }, context);
  tasks.session.resume();
  return receipt;
}

/** The native request disappeared. A withdrawal is not proof that a reserved answer was never delivered. */
export async function withdrawCodingDecision(tasks: TaskStore, authority: CodingAuthority, assignmentId: string, decisionId: string) {
  await tasks.session.commit(async tx => {
    authority.requireSupervisor(tasks);
    const assignment = await assignmentIn(tx, assignmentId);
    const decision = assignment.decisions?.find(item => item.id === decisionId);
    if (!decision) throw new CodingError("Unknown coding decision");
    if (decision.closed || assignment.route.type === "retired") return;
    decision.closed = "withdrawn";
    markChanged(assignment);
    await signalCodingChangeIn(tx, assignment);
  }, context);
  tasks.session.resume();
}

export async function recordLegacyResolution(tasks: TaskStore, authority: CodingAuthority,
  input: Address & { decisionId: string; receiptId: string }, delivery: Exclude<CodingAnswerDelivery, { type: "pending" }>) {
  const address = structuredClone(input), evidence = structuredClone(delivery);
  await tasks.session.commit(async tx => {
    authority.requireSupervisor(tasks);
    const assignment = await assignmentIn(tx, address.assignmentId);
    const decision = assignment.decisions?.find(item => item.id === address.decisionId), answer = decision?.answer;
    if (assignment.parentId !== address.parentId || !answer || answer.receiptId !== address.receiptId ||
        (evidence.type !== "unknown" && evidence.type !== "resolved")) throw new CodingError("Unmatched coding receipt");
    if (codingDigest(answer.delivery) === codingDigest(evidence)) return;
    if (answer.delivery.type === "resolved") throw new CodingError("Coding receipt already resolved");
    const owner = await tasks.codingIn(tx, address.parentId);
    const key = answerOperation(decision, answer.choice).key;
    const operation = parseCoding("operation", await codingOperations.valueIn(tx, key));
    if (!owner || owner.parent.intake || operation.ordinals.length) throw new CodingError("Missing native answer evidence");
    answer.delivery = evidence;
    markChanged(assignment);
    await signalCodingChangeIn(tx, assignment);
  }, context);
  tasks.session.resume();
}

/** Admit exactly one display-only notice, not a model input or an assertion of device delivery. */
export async function publishCodingNotice(tasks: TaskStore, access: CodingAccess, target: Conversation, assignmentId: string, decisionId: string) {
  return tasks.session.commit(async tx => {
    access.authority.requireSupervisor(tasks);
    const assignment = await assignmentIn(tx, assignmentId);
    const owner = await ownerIn(tx, tasks, access, assignment.parentId);
    const decision = episodeFor(owner, assignment, decisionId);
    if (target.id.toString() !== owner.audience.destination) throw new CodingError("Wrong coding notice destination");
    const requestId = noticeRequest(decision);
    const saved = await tx.submissionByRequest(target.id, requestId);
    if (saved || decision.noticeSubmissionId) {
      if (saved?.type !== "write" || saved.id.toString() !== decision.noticeSubmissionId) throw new CodingError("Conflicting coding notice");
      return decision.noticeSubmissionId;
    }
    const recipient = await tasks.findIn(tx, assignment.parentId);
    if (recipient?.delivery_conversation_id !== owner.audience.destination || !available(owner, memberFor(owner, assignmentId)) ||
        !actionable(owner.parent, assignment, decision, access.authority.now())) return;
    const data = { task_id: assignment.parentId, text: "A coding decision was requested. Check Active Work for its current status." };
    decision.noticeSubmissionId = (await target.admit(tx, { type: "write", requestId, entry: { kind: UserNoticeEntry.kind, data } })).toString();
    current(tasks, access, owner.parent, owner.audience);
    if (decision.offer.expiresAt <= access.authority.now()) throw new CodingError("Coding decision expired");
    parseCoding("assignment", assignment);
    return decision.noticeSubmissionId;
  }, context);
}

function controls(owner: Owner, access: CodingAccess): CodingControlAction[] {
  const { parent, members } = owner;
  if (parent.stopped || parent.resolution) return [];
  const choices: CodingControlAction[] = ["stop"];
  if ((parent.controls?.length ?? 0) >= 127 || !members.length || members.some(item => item.assignment.transfer)) return choices;
  if (members.every(item => item.assignment.desired === "inspect")) choices.unshift("pause");
  if (owner.canResume && members.every(({ live, assignment }) => live && assignment.desired === "pause" && assignment.processedRev === assignment.factRev) &&
      access.admissionGrant?.(parent.objectiveId, parent.fingerprint) === parent.grantRef) choices.unshift("resume");
  return choices;
}

/** Commit the fence for every sibling first. A wake is only a hint and Pi permits one signal per commit. */
export async function controlCoding(tasks: TaskStore, access: CodingAccess, input: CodingControlCommand): Promise<number> {
  const command = parseCoding("control", structuredClone(input));
  const saved = await tasks.session.commit(async tx => {
    const owner = await ownerIn(tx, tasks, access, command.parentId, command), { parent } = owner;
    parent.controls ??= [];
    const history = parent.controls;
    if (command.expectedRevision !== parent.revision || command.expectedActivation !== parent.activation) throw new CodingError("Stale coding control");
    const previous = history[command.expectedControlVersion];
    if (previous && codingDigest(previous) === codingDigest(command)) return { version: command.expectedControlVersion + 1, wake: [] };
    checkRequest(owner, command.requestId);
    if (command.expectedControlVersion !== history.length || !controls(owner, access).includes(command.action)) {
      throw new CodingError("Unavailable coding control");
    }
    history.push(command);
    if (command.action === "stop") parent.stopped = true;
    parseCoding("parent", parent);
    const wake = [];
    for (const { assignment } of owner.members) {
      assignment.desired = command.action === "stop" ? "drain" : command.action === "pause" ? "pause" : "inspect";
      delete assignment.lastCompleteInspection;
      reconcileDecisions(parent, assignment, access.authority.now());
      markChanged(assignment);
      wake.push(assignment.id);
    }
    return { version: history.length, wake };
  }, context);
  for (const id of saved.wake) {
    await tasks.session.commit(async tx => {
      access.authority.requireSupervisor(tasks);
      const assignment = await assignmentIn(tx, id);
      if (assignment.processedRev < assignment.factRev) await signalCodingChangeIn(tx, assignment);
    }, context);
  }
  tasks.session.resume();
  return saved.version;
}

function project(owner: Owner, member: Member, access: CodingAccess): CodingWork {
  const { parent, audience } = owner, { assignment } = member;
  const episodes = assignment.decisions ?? [];
  const now = access.authority.now();
  const questions = !available(owner, member) ? [] : episodes.filter(item =>
    item.id === episodeId(audience, item.offer) && actionable(parent, assignment, item, now) && access.currentQuestion?.(parent, item.offer) !== false)
    .map(({ id: decisionId, offer: { version, action, choices, digest, expiresAt } }) => ({ decisionId, version, action, choices: [...choices], digest, expiresAt }));
  const pendingAnswers = episodes.filter(item => item.answer?.delivery.type === "pending").length;
  const unknownAnswers = episodes.filter(item => item.answer?.delivery.type === "unknown").length;
  let state: CodingWork["state"];
  if (questions.length) state = "decision";
  else if (!member.live) state = "unavailable";
  else if (parent.stopped || assignment.desired === "drain") state = "stopping";
  else if (assignment.desired === "pause") state = "paused";
  else if (unknownAnswers) state = "answerUnknown";
  else if (pendingAnswers) state = "answerPending";
  else if (assignment.processedRev !== assignment.factRev || assignment.lastCompleteInspection === undefined) state = "inspecting";
  else state = "waiting";
  return { parentId: parent.objectiveId, assignmentId: assignment.id, conversationId: owner.conversationId.toString(),
    revision: parent.revision, activation: parent.activation, controlVersion: parent.controls?.length ?? 0,
    controls: controls(owner, access), state, questions, pendingAnswers, unknownAnswers };
}

/** Only the authenticated audience can see a question. No raw bindings, proofs or operation keys escape. */
export async function readCodingWork(tasks: TaskStore, access: CodingAccess): Promise<CodingWork[]> {
  access.authority.requireSupervisor(tasks);
  if (!await tasks.session.snapshot(codingOpen, context)) return [];
  return tasks.session.commit(async tx => {
    access.authority.requireSupervisor(tasks);
    const open = parseCoding("open", await tx.doc(codingOpen));
    const work: CodingWork[] = [], visited = new Set<string>();
    for (const id of open.assignments) {
      const assignment = await codingAssignments.valueIn(tx, id);
      if (!assignment || visited.has(assignment.parentId)) continue;
      const { parentId } = assignment;
      visited.add(parentId);
      const audience = access.current(parentId);
      if (!audience) continue;
      const saved = await tasks.codingIn(tx, parentId);
      if (!saved || saved.parent.resolution || !ownsParent(saved.parent, audience)) continue;
      const owner = await ownerIn(tx, tasks, access, parentId, audience);
      for (const member of owner.members) work.push(project(owner, member, access));
    }
    return work.sort((a, b) => Number(b.state === "decision") - Number(a.state === "decision"));
  }, context);
}
