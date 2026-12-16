import type { Tx } from "@earendil-works/pi-durable";
import type { CodingChange } from "../generated/CodingChange.js";
import type { CodingClaim } from "../generated/CodingClaim.js";
import type { CodingLink } from "../generated/CodingLink.js";
import type { CodingMember } from "../generated/CodingMember.js";
import type { CodingOpen } from "../generated/CodingOpen.js";
import type { CodingRequest } from "../generated/CodingRequest.js";
import type { TaskStore } from "../tasks.js";
import { causeKey, checkIntake, claimLink, finding, holderFor, intakeFact, leadIndex, sameChange } from "./changes.js";
import { reconcileDecisions } from "./decision-state.js";
import { intakeProducer, markChanged, signalCodingChangeIn } from "./facts.js";
import { assignmentIn, codingClaims, codingDigest, CodingError, codingKind, codingSupervisorVersion, factBytes, isReleased,
  parseCoding, piTaskId } from "./records.js";
import { checkScopeClaim, claimKey, conflicts, reserve } from "./scopes.js";

export async function leadIn(tx: Tx, tasks: TaskStore, open: CodingOpen, id: string) {
  const assignment = await assignmentIn(tx, id);
  const owner = await tasks.codingIn(tx, assignment.parentId);
  const parent = owner?.parent, member = parent?.assignments[0];
  if (!owner || !parent?.intake || !member || !open.assignments.includes(id) || parent.revision !== assignment.revision ||
      codingDigest(assignment.claimKeys) !== codingDigest(member.claimKeys) ||
      codingDigest(assignment.claimKeys) !== codingDigest(member.spec.scopes.map(claimKey)) ||
      new Set(assignment.claimKeys).size !== assignment.claimKeys.length) throw new CodingError("Incomplete change lead");
  const index = open.leads?.find(item => item.id === id);
  if (!index || codingDigest(index) !== codingDigest(leadIndex(member, parent.fingerprint))) throw new CodingError("Unindexed coding lead");
  const links: CodingLink[] = [];
  for (const { key } of parent.intake) links.push(claimLink(key, parseCoding("claim", await codingClaims.valueIn(tx, key))));
  const intake = checkIntake(parent, assignment, links);
  const holder = holderFor(parent.objectiveId, member, assignment.writerGeneration, intake.root);
  const claims = new Map<string, CodingClaim>();
  for (const scope of member.spec.scopes) {
    const key = claimKey(scope), claim = checkScopeClaim(key, parseCoding("claim", await codingClaims.valueIn(tx, key)));
    const reservations = claim.reservations.filter(entry => entry.holder.type === "assignment" && entry.holder.assignmentId === id);
    const saved = reservations[0];
    if (!claim.gate || reservations.length !== 1 || !saved || codingDigest(saved.holder) !== codingDigest(holder) ||
        codingDigest(saved.scope) !== codingDigest(scope) || codingDigest(saved.operationKeys) !== codingDigest(assignment.operationKeys)) {
      throw new CodingError("Missing coding lead reservation");
    }
    claims.set(key, claim);
  }
  const route = assignment.route;
  const task = route.type === "current" ? await tx.task(piTaskId(route.taskId)) : undefined;
  const available = task && !task.abortRequested && task.state.status !== "terminal" && task.state.status !== "completing" &&
    task.kind === codingKind && task.version === codingSupervisorVersion && task.conversationId === owner.conversationId &&
    task.background && task.owner === undefined && codingDigest(task.input) === codingDigest({ assignmentId: id, supervisorGeneration: assignment.supervisorGeneration }) &&
    !parent.stopped && !assignment.incomplete && assignment.desired === "inspect" && [...claims.values()].every(claim => claim.gate?.type === "managed");
  return { parent, member, assignment, holder, claims, intake, available, index };
}

export async function replayIn(tx: Tx, tasks: TaskStore, open: CodingOpen, request: CodingRequest, fingerprint: string) {
  const key = causeKey(request.cause), saved = await codingClaims.valueIn(tx, key);
  if (!saved) return;
  const link = claimLink(key, parseCoding("claim", saved));
  if (link.fingerprint !== fingerprint) throw new CodingError("Coding request changed under the same identity");
  const { result } = link;
  if (result.type === "created" || result.type === "joined") {
    const { route } = await assignmentIn(tx, result.assignmentId);
    const saved = isReleased(route) ? await tasks.codingIn(tx, result.parentId)
      : await leadIn(tx, tasks, open, result.assignmentId);
    const parent = saved?.parent;
    if (!parent || result.parentId !== parent.objectiveId || parent.assignments[0]?.id !== result.assignmentId ||
        !parent.intake?.some(ref => ref.key === key && ref.digest === codingDigest(link))) throw new CodingError("Unlinked coding receipt");
    return { type: result.type, parentId: result.parentId, assignmentId: result.assignmentId };
  }
  return { type: result.type };
}

async function checkReservationBacklinks(tx: Tx, open: CodingOpen, claims: Map<string, CodingClaim>) {
  const ids = new Set(open.assignments);
  if (ids.size !== open.assignments.length) throw new CodingError("Duplicate open coding assignment");
  for (const [key, claim] of claims) {
    const outside = new Set(open.outside.filter(item => item.claimKeys.includes(key)).map(item => item.id));
    const members = new Set(open.leads?.filter(item => item.claimKeys.includes(key)).map(item => item.id));
    for (const { holder } of claim.reservations) {
      if (holder.type === "outside" ? !outside.delete(codingDigest(holder)) : !ids.has(holder.assignmentId) || !members.delete(holder.assignmentId)) {
        throw new CodingError("Unindexed coding reservation");
      }
    }
    if (outside.size || members.size) throw new CodingError("Missing open coding reservation");
  }
  for (const index of [...open.leads ?? [], ...open.outside]) {
    if (!index.claimKeys.some(key => claims.has(key))) continue;
    const scopes = [];
    for (const key of index.claimKeys) {
      const claim = claims.get(key) ?? checkScopeClaim(key, parseCoding("claim", await codingClaims.valueIn(tx, key)));
      const saved = claim.reservations.find(({ holder }) =>
        (holder.type === "outside" ? codingDigest(holder) : holder.assignmentId) === index.id);
      if (!saved) throw new CodingError("Missing open coding reservation");
      scopes.push(saved.scope);
    }
    if (index.scopeDigest !== codingDigest(scopes)) throw new CodingError("Inconsistent open coding aliases");
  }
}

type Lead = Awaited<ReturnType<typeof leadIn>>;

export function holdsLeadClaims({ member, claims, holder }: Lead): boolean {
  const owner = codingDigest(holder);
  return member.spec.scopes.every(scope => {
    const claim = claims.get(claimKey(scope));
    return claim?.gate?.type === "managed" && claim.reservations.every(row => codingDigest(row.holder) === owner ?
      !row.releaseEvidence.length : !conflicts(row, scope, holder));
  });
}

function withinLeadScopes(lead: Lead, member: CodingMember) {
  const canAddCheckoutAlias = lead.member.spec.scopes.length < 16;
  return member.spec.scopes.every(scope => {
    const saved = lead.member.spec.scopes.find(item => claimKey(item) === claimKey(scope));
    if (!saved) return scope.type === "checkout" && canAddCheckoutAlias;
    if (scope.type !== "repository" || saved.type !== "repository" || !saved.paths.length) return true;
    return scope.paths.length && scope.paths.every(path => saved.paths.some(root => path === root || path.startsWith(root + "/")));
  });
}

export async function matchIn(tx: Tx, tasks: TaskStore, open: CodingOpen, request: CodingRequest, change: CodingChange,
  member: CodingMember, parentId: string): Promise<Lead | "create" | "held"> {
  const holder = holderFor(parentId, member, 1, change), claims = new Map<string, CodingClaim>();
  const candidates = new Set<string>();
  for (const scope of member.spec.scopes) {
    const key = claimKey(scope), saved = await codingClaims.valueIn(tx, key);
    if (!saved) return "held";
    const claim = checkScopeClaim(key, parseCoding("claim", saved));
    if (claim.gate?.type !== "managed") return "held";
    claims.set(key, claim);
    for (const entry of claim.reservations) {
      if (conflicts(entry, scope, holder)) {
        if (entry.holder.type === "outside") return "held";
        candidates.add(entry.holder.assignmentId);
      } else if (change.intent === "review" && entry.holder.type === "assignment" && entry.holder.readOnlyRef &&
          scope.type === "repository" && entry.scope.type === "repository" && entry.scope.branch === scope.branch) {
        const lead = await leadIn(tx, tasks, open, entry.holder.assignmentId);
        if (sameChange(lead.intake.root, change) && lead.parent.cause.principal === request.cause.principal &&
            lead.parent.isolation === request.isolation) candidates.add(lead.assignment.id);
      }
    }
  }
  await checkReservationBacklinks(tx, open, claims);
  const [id] = candidates;
  if (!id) return "create";
  if (candidates.size !== 1) return "held";
  const lead = await leadIn(tx, tasks, open, id);
  const { parent, intake } = lead;
  if (!lead.available || lead.assignment.transfer || parent.cause.coordinator !== request.cause.coordinator || parent.cause.principal !== request.cause.principal ||
      parent.isolation !== request.isolation || parent.destination !== request.destination || !sameChange(intake.root, change) ||
      (intake.pull && change.pullNumber && intake.pull !== change.pullNumber) || !withinLeadScopes(lead, member)) return "held";
  return lead;
}

export async function joinIn(tx: Tx, lead: Lead, proposed: CodingMember, change: CodingChange, key: string, now: number) {
  const { assignment, member, holder, claims, intake } = lead;
  const cursor = assignment.cursors.find(item => item.producer.id === intakeProducer.id);
  if (!cursor) throw new CodingError("Missing admission cursor");
  const fact = intakeFact(assignment.id, assignment.writerGeneration, key, cursor.through + 1);
  const fresh = !intake.findings.has(finding(change));
  if (fresh && (assignment.facts.length >= 128 || Buffer.byteLength(JSON.stringify([...assignment.facts, fact])) > factBytes)) {
    throw new CodingError("Coding fact limit reached");
  }
  for (const scope of proposed.spec.scopes) {
    const claim = claims.get(claimKey(scope));
    if (!claim && scope.type === "checkout") {
      const keys = await reserve(tx, holder, [scope], "managed", assignment.operationKeys);
      member.spec.scopes.push(scope);
      member.claimKeys.push(...keys);
      assignment.claimKeys.push(...keys);
    }
    if (!claim || scope.type !== "repository" || !scope.pulls.length || intake.pull) continue;
    const alias = member.spec.scopes.find(item => claimKey(item) === claim.key);
    const saved = claim.reservations.find(item => item.holder.type === "assignment" && item.holder.assignmentId === assignment.id);
    if (alias?.type !== "repository" || saved?.scope.type !== "repository") throw new CodingError("Missing PR reservation");
    alias.pulls.push(...scope.pulls);
    saved.scope.pulls.push(...scope.pulls);
    claim.revision++;
    parseCoding("claim", claim);
  }
  const scopeDigest = codingDigest(member.spec.scopes);
  if (scopeDigest !== lead.index.scopeDigest) {
    lead.index.scopeDigest = scopeDigest;
    lead.index.claimKeys = [...member.claimKeys];
  }
  const changedHead = member.spec.subject !== change.head;
  if (changedHead) {
    member.spec.subject = change.head;
    delete assignment.lastCompleteInspection;
    reconcileDecisions(lead.parent, assignment, now);
  }
  if (fresh) {
    assignment.facts.push(fact);
    cursor.through++;
    assignment.factRev++;
  } else if (changedHead) markChanged(assignment);
  if (fresh || changedHead) await signalCodingChangeIn(tx, assignment);
  parseCoding("assignment", assignment);
}
