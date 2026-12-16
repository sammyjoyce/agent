import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { CodingCause } from "../generated/CodingCause.js";
import type { CodingChange } from "../generated/CodingChange.js";
import type { CodingLink } from "../generated/CodingLink.js";
import type { CodingMatch } from "../generated/CodingMatch.js";
import type { CodingMember } from "../generated/CodingMember.js";
import type { CodingOpen } from "../generated/CodingOpen.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingRequest } from "../generated/CodingRequest.js";
import type { CodingSpec } from "../generated/CodingSpec.js";
import type { TaskStore } from "../tasks.js";
import type { CodingAuthority } from "./authority.js";
import { causeKey, changeScopes, holderFor, intakeFact, leadIndex } from "./changes.js";
import { intakeProducer } from "./facts.js";
import { joinIn, matchIn, replayIn } from "./matching.js";
import { normalizedScope, reserve } from "./scopes.js";
import { CodingError, codingAssignments, codingClaims, codingDigest, codingOpen, parseCoding, type ReconcileTask } from "./records.js";

/** UUIDv8. The stored cause and full request digest must also match on replay. */
export function codingTaskId(cause: CodingCause): string {
  const hash = codingDigest(["agent.coding.task", 1, cause]);
  const variant = (8 | (Number.parseInt(hash.slice(16, 17), 16) & 3)).toString(16);
  return [hash.slice(0, 8), hash.slice(8, 12), "8" + hash.slice(13, 16), variant + hash.slice(17, 20), hash.slice(20, 32)].join("-");
}

export { claimKey, protectOutside } from "./scopes.js";
export { changeScopes };

function plan(parentId: string, specs: CodingSpec[]): CodingMember[] {
  const bySlot = new Map(specs.map(spec => [spec.slot, spec]));
  if (bySlot.size !== specs.length) throw new CodingError("Duplicate coding assignment slot");
  const visiting = new Set<string>(), visited = new Set<string>();
  function visit(spec: CodingSpec): void {
    if (visited.has(spec.slot)) return;
    if (visiting.has(spec.slot)) throw new CodingError("Cyclic coding prerequisites");
    visiting.add(spec.slot);
    for (const edge of spec.prerequisites) {
      const producer = bySlot.get(edge.producer);
      if (!producer || edge.revision !== 1 || edge.subject !== producer.subject || edge.predicate !== producer.predicate) {
        throw new CodingError("Unbound coding prerequisite");
      }
      visit(producer);
    }
    visiting.delete(spec.slot);
    visited.add(spec.slot);
  }
  return specs.map(spec => {
    visit(spec);
    if (spec.producers.some(item => item.id === intakeProducer.id)) throw new CodingError("Reserved coding producer");
    if (new Set(spec.producers.map(codingDigest)).size !== spec.producers.length) throw new CodingError("Duplicate coding producer");
    if (spec.role === "review" && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(spec.subject)) throw new CodingError("Review requires an immutable subject");
    if (!spec.scopes.some(scope => scope.type === "repository")) throw new CodingError("Missing coding repository partition");
    if (spec.prerequisites.length && spec.scopes.some(scope => scope.type !== "repository" && scope.type !== "checkout")) {
      throw new CodingError("Reserve scarce resources only after prerequisites are met");
    }
    return { id: codingDigest(["agent.coding.assignment", 1, parentId, spec.slot]),
      spec: { ...spec, scopes: spec.scopes.map(normalizedScope) }, claimKeys: [] };
  });
}

/** Exactly one new conversation-owned task and assignment per seed commit. */
export async function seedMember(tx: Tx, task: ReconcileTask, conversationId: ConversationId, parent: CodingParent, member: CodingMember): Promise<void> {
  const taskId = await tx.createTask(task, { assignmentId: member.id, supervisorGeneration: 1 }, {
    ownership: { kind: "conversation" }, background: true, conversationId,
  });
  const opening = parent.intake?.[0];
  const facts = opening ? [intakeFact(member.id, 1, opening.key, 1)] : [];
  const saved = await codingAssignments.insertIn(tx, member.id, {
    version: 1, id: member.id, parentId: parent.objectiveId, revision: parent.revision,
    writerGeneration: 1, supervisorGeneration: 1, route: { type: "current", taskId, ordinal: 0 }, desired: "inspect",
    claimKeys: [...member.claimKeys], operationKeys: [], activeAttemptRefs: [], drainingAttemptRefs: [], priorAttemptRefs: [],
    decisionRefs: [], proofRefs: [], factRev: facts.length, processedRev: 0, facts, incomplete: false,
    cursors: member.spec.producers.map(producer => ({ producer: { ...producer }, through: producer.id === intakeProducer.id ? 1 : 0 })),
  });
  if (!saved.inserted) throw new CodingError("Coding assignment ID already exists");
  parseCoding("assignment", saved.value);
}

function linkRef(link: CodingLink) {
  return { key: causeKey(link.cause), digest: codingDigest(link) };
}

async function createIn(tx: Tx, tasks: TaskStore, task: ReconcileTask, open: CodingOpen, request: CodingRequest, id: string,
  fingerprint: string, assignments: CodingMember[], link?: CodingLink) {
  const first = assignments[0];
  if (!first) throw new CodingError("Empty coding plan");
  if (open.assignments.length + assignments.length > 64) throw new CodingError("Coding assignment limit reached");
  for (const member of assignments) {
    if (open.assignments.includes(member.id) || await codingAssignments.valueIn(tx, member.id) !== undefined) {
      throw new CodingError("Coding assignment ID already reserved");
    }
    member.claimKeys = await reserve(tx, holderFor(id, member, 1, link?.change), member.spec.scopes, link ? "managed" : "legacy");
    open.assignments.push(member.id);
  }
  if (link) {
    open.leads ??= [];
    open.leads.push(leadIndex(first, fingerprint));
  } else if (await codingClaims.valueIn(tx, causeKey(request.cause))) throw new CodingError("Coding cause already resolved");
  parseCoding("open", open);
  const parent = parseCoding("parent", {
    ...(link ? { intake: [linkRef(link)] } : {}),
    version: 1, objectiveId: id, cause: request.cause, fingerprint, mode: request.mode,
    isolation: request.isolation, destination: request.destination, grantRef: request.grantRef, budgetRef: request.budgetRef,
    revision: 1, activation: 1, stopped: false, assignments, seeded: 1, acceptedEvidence: [], continuationRefs: [], cleanupRefs: [],
  });
  const { native } = await tasks.createIn(tx, { id, title: request.title, outcome: request.outcome,
    delivery_conversation_id: request.destination }, parent);
  if (native === undefined) throw new CodingError("Coding admission did not create a conversation");
  await seedMember(tx, task, native, parent, first);
  return native;
}

/** Inert C03 plans have no managed resolution. Only unconverted legacy scopes accept them. */
export async function admitCoding(tasks: TaskStore, authority: CodingAuthority, input: CodingRequest): Promise<string> {
  authority.requireSupervisor(tasks);
  const request = parseCoding("request", structuredClone(input));
  const id = codingTaskId(request.cause), fingerprint = codingDigest(request);
  const assignments = plan(id, request.assignments);
  await tasks.prepare();
  const created = await tasks.session.commit(async tx => {
    const task = authority.requireSupervisor(tasks);
    const previous = await tasks.codingIn(tx, id);
    if (previous !== undefined) {
      if (codingDigest(previous.parent.cause) !== codingDigest(request.cause) || previous.parent.fingerprint !== fingerprint) {
        throw new CodingError("Coding request changed under the same identity");
      }
      return;
    }
    return createIn(tx, tasks, task, parseCoding("open", await tx.doc(codingOpen)), request, id, fingerprint, assignments);
  }, BACKGROUND_CONTEXT);
  if (created !== undefined) tasks.rememberConversation(created);
  tasks.session.resume();
  return id;
}

export type CodingAdmission = CodingMatch | { type: "replayed"; original: CodingMatch };
type AdmissionStage = { result: CodingAdmission; native?: ConversationId };

/** Share the caller's immediate Pi commit with its authenticated source receipt. No external work on this line. */
export async function admitChangeIn(tx: Tx, tasks: TaskStore, authority: CodingAuthority, input: CodingRequest,
  resolution: CodingChange): Promise<AdmissionStage> {
  const task = authority.requireSupervisor(tasks);
  const request = structuredClone(input), change = structuredClone(resolution);
  const scopes = changeScopes(request, change);
  const { cause, isolation } = request, key = causeKey(cause), id = codingTaskId(cause);
  const fingerprint = codingDigest([request, change]);
  const [member] = plan(id, request.assignments);
  if (!member) throw new CodingError("Empty coding plan");
  if (member.spec.producers.length >= 16) throw new CodingError("No room for an intake producer");
  member.spec.subject = change.head;
  member.spec.scopes = scopes;
  member.spec.producers = [...member.spec.producers, { ...intakeProducer }];
  const open = parseCoding("open", await tx.doc(codingOpen));
  const original = await replayIn(tx, tasks, open, request, fingerprint);
  if (original) return { result: { type: "replayed", original } };
  if (open.admissionsDisabled) return { result: { type: "held" } };
  if (await tasks.codingIn(tx, id)) throw new CodingError("Coding cause already in use");
  const match = change.state === "merged" && change.intent !== "postMerge" ? "obsolete"
    : await matchIn(tx, tasks, open, request, change, member, id);
  const result: CodingMatch = match === "create" ? { type: "created", parentId: id, assignmentId: member.id }
    : typeof match === "string" ? { type: match }
    : { type: "joined", parentId: match.parent.objectiveId, assignmentId: match.assignment.id };
  const link = { cause, isolation, change, fingerprint, result };
  const slot = await codingClaims.insertIn(tx, key, { version: 1, key, revision: 1, reservations: [], link });
  if (!slot.inserted) throw new CodingError("Unindexed coding receipt");
  parseCoding("claim", slot.value);
  if (match === "create") {
    const native = await createIn(tx, tasks, task, open, request, id, fingerprint, [member], link);
    return { result, native };
  }
  if (typeof match !== "string") {
    if (!match.parent.intake || match.parent.intake.length >= 128) throw new CodingError("Coding intake limit reached");
    match.parent.intake.push(linkRef(link));
    await joinIn(tx, match, member, change, key, authority.now());
    parseCoding("parent", match.parent);
    parseCoding("open", open);
  }
  return { result };
}

export function afterChangeCommit(tasks: TaskStore, stage: AdmissionStage): void {
  if (stage.native !== undefined) tasks.rememberConversation(stage.native);
  const saved = stage.result.type === "replayed" ? stage.result.original : stage.result;
  if (saved.type === "created" || saved.type === "joined") tasks.session.resume();
}

export async function admitChange(tasks: TaskStore, authority: CodingAuthority, input: CodingRequest, resolution: CodingChange): Promise<CodingAdmission> {
  authority.requireSupervisor(tasks);
  const request = structuredClone(input), change = structuredClone(resolution);
  await tasks.prepare();
  const stage = await tasks.session.commit(tx => admitChangeIn(tx, tasks, authority, request, change), BACKGROUND_CONTEXT);
  afterChangeCommit(tasks, stage);
  return stage.result;
}
