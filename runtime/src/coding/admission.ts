import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Harness, Tx } from "@earendil-works/pi-durable";
import type { CodingCause } from "../generated/CodingCause.js";
import type { CodingHolder } from "../generated/CodingHolder.js";
import type { CodingMember } from "../generated/CodingMember.js";
import type { CodingOutside } from "../generated/CodingOutside.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingRequest } from "../generated/CodingRequest.js";
import type { CodingReservation } from "../generated/CodingReservation.js";
import type { CodingScope } from "../generated/CodingScope.js";
import type { CodingSpec } from "../generated/CodingSpec.js";
import type { TaskStore } from "../tasks.js";
import type { CodingAuthority } from "./authority.js";
import { CodingError, codingAssignments, codingClaims, codingDigest, codingOpen, parseCoding, type ReconcileTask } from "./records.js";

/** UUIDv8. The stored cause and full request digest must also match on replay. */
export function codingTaskId(cause: CodingCause): string {
  const hash = codingDigest(["agent.coding.task", 1, cause]);
  const variant = (8 | (Number.parseInt(hash.slice(16, 17), 16) & 3)).toString(16);
  return [hash.slice(0, 8), hash.slice(8, 12), "8" + hash.slice(13, 16), variant + hash.slice(17, 20), hash.slice(20, 32)].join("-");
}

function canonicalName(name: string): string {
  if (name !== name.trim() || /\p{Cc}/u.test(name)) throw new CodingError("Invalid coding scope");
  return name.normalize("NFKC").toLowerCase();
}

function normalizedScope(scope: CodingScope): CodingScope {
  if (scope.type !== "repository") return { type: scope.type, key: canonicalName(scope.key) };
  const paths = scope.paths.map(path => {
    const components = canonicalName(path).replaceAll("\\", "/").split("/");
    if (components.some(part => !part || part === "." || part === "..")) throw new CodingError("Expected canonical relative scope paths");
    return components.join("/");
  });
  if (scope.pulls.includes(0)) throw new CodingError("Invalid pull number");
  return { type: "repository", forge: canonicalName(scope.forge), repositoryId: canonicalName(scope.repositoryId),
    branch: canonicalName(scope.branch), paths: [...new Set(paths)].sort(), pulls: [...new Set(scope.pulls)].sort((a, b) => a - b) };
}

/** The repository partition contains all branches, PR aliases and path sets on every host. */
export function claimKey(scope: CodingScope): string {
  const key = scope.type === "repository" ? [scope.forge, scope.repositoryId] : [scope.key];
  return scope.type + ":" + codingDigest(key);
}

export function conflicts(saved: CodingReservation, scope: CodingScope, holder: CodingHolder): boolean {
  const existing = saved.scope;
  if (existing.type !== "repository" || scope.type !== "repository") return true;
  if (saved.holder.type === "assignment" && holder.type === "assignment" &&
      (saved.holder.role === "review" || holder.role === "review")) return false;
  if (existing.branch === scope.branch || existing.pulls.some(pull => scope.pulls.includes(pull))) return true;
  return !existing.paths.length || !scope.paths.length || existing.paths.some(path => scope.paths.some(other =>
    path === other || path.startsWith(other + "/") || other.startsWith(path + "/")));
}

async function reserve(tx: Tx, holder: CodingHolder, scopes: CodingScope[]): Promise<string[]> {
  const keys = new Set<string>();
  for (const scope of scopes) {
    const key = claimKey(scope);
    if (keys.has(key)) throw new CodingError("Combine aliases in one coding partition");
    keys.add(key);
    const slot = await codingClaims.insertIn(tx, key, { version: 1, key, revision: 0, reservations: [] });
    const claim = parseCoding("claim", slot.value);
    if (claim.key !== key || claim.reservations.some(entry => claimKey(entry.scope) !== key)) {
      throw new CodingError("Inconsistent coding claim");
    }
    if (claim.reservations.some(entry => conflicts(entry, scope, holder))) throw new CodingError("Coding scope is already protected");
    claim.reservations.push({ holder, scope, operationKeys: [], releaseEvidence: [] });
    claim.revision++;
    parseCoding("claim", claim);
  }
  return [...keys];
}

/** Protect an authenticated outside owner without creating any runnable work. */
export async function protectOutside(session: Harness, request: CodingOutside): Promise<void> {
  const outside = parseCoding("outside", structuredClone(request));
  const holder = { type: "outside", principal: outside.principal, provenance: outside.provenance } as const;
  const id = codingDigest(holder), fingerprint = codingDigest(outside);
  await session.commit(async tx => {
    const open = parseCoding("open", await tx.doc(codingOpen));
    const previous = open.outside.find(item => item.id === id);
    if (previous !== undefined) {
      if (previous.fingerprint !== fingerprint) throw new CodingError("Outside reservation changed under the same identity");
      return;
    }
    if (open.outside.length >= 128) throw new CodingError("Outside coding reservation limit reached");
    const claimKeys = await reserve(tx, holder, outside.scopes.map(normalizedScope));
    open.outside.push({ id, fingerprint, claimKeys });
  }, BACKGROUND_CONTEXT);
}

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
  const saved = await codingAssignments.insertIn(tx, member.id, {
    version: 1, id: member.id, parentId: parent.objectiveId, revision: parent.revision,
    writerGeneration: 1, supervisorGeneration: 1, route: { type: "current", taskId, ordinal: 0 }, desired: "inspect",
    claimKeys: [...member.claimKeys], operationKeys: [], activeAttemptRefs: [], drainingAttemptRefs: [], priorAttemptRefs: [],
    decisionRefs: [], proofRefs: [], factRev: 0, processedRev: 0, facts: [], incomplete: false,
    cursors: member.spec.producers.map(producer => ({ producer: { ...producer }, through: 0 })),
  });
  if (!saved.inserted) throw new CodingError("Coding assignment ID already exists");
  parseCoding("assignment", saved.value);
}

/** Internal admission for already-authorized, resolved plans. No model or client route. */
export async function admitCoding(tasks: TaskStore, authority: CodingAuthority, input: CodingRequest): Promise<string> {
  authority.requireSupervisor(tasks);
  const request = parseCoding("request", structuredClone(input));
  const id = codingTaskId(request.cause), fingerprint = codingDigest(request);
  const assignments = plan(id, request.assignments);
  const first = assignments[0];
  if (!first) throw new CodingError("Empty coding plan");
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
    const open = parseCoding("open", await tx.doc(codingOpen));
    if (open.assignments.length + assignments.length > 64) throw new CodingError("Coding assignment limit reached");
    for (const member of assignments) {
      if (open.assignments.includes(member.id) || await codingAssignments.valueIn(tx, member.id) !== undefined) {
        throw new CodingError("Coding assignment ID already reserved");
      }
      member.claimKeys = await reserve(tx, { type: "assignment", parentId: id, assignmentId: member.id,
        writerGeneration: 1, role: member.spec.role }, member.spec.scopes);
      open.assignments.push(member.id);
    }
    const parent = parseCoding("parent", {
      version: 1, objectiveId: id, cause: request.cause, fingerprint, mode: request.mode,
      isolation: request.isolation, destination: request.destination, grantRef: request.grantRef, budgetRef: request.budgetRef,
      revision: 1, activation: 1, stopped: false, assignments, seeded: 1, acceptedEvidence: [], continuationRefs: [], cleanupRefs: [],
    });
    const { native } = await tasks.createIn(tx, { id, title: request.title, outcome: request.outcome,
      delivery_conversation_id: request.destination }, parent);
    if (native === undefined) throw new CodingError("Coding admission did not create a conversation");
    await seedMember(tx, task, native, parent, first);
    return native;
  }, BACKGROUND_CONTEXT);
  if (created !== undefined) tasks.rememberConversation(created);
  tasks.session.resume();
  return id;
}
