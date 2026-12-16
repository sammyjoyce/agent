import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingCause } from "../generated/CodingCause.js";
import type { CodingChange } from "../generated/CodingChange.js";
import type { CodingClaim } from "../generated/CodingClaim.js";
import type { CodingHolder } from "../generated/CodingHolder.js";
import type { CodingLink } from "../generated/CodingLink.js";
import type { CodingMember } from "../generated/CodingMember.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingProtection } from "../generated/CodingProtection.js";
import type { CodingRequest } from "../generated/CodingRequest.js";
import type { CodingScope } from "../generated/CodingScope.js";
import { intakeProducer } from "./facts.js";
import { CodingError, codingDigest, parseCoding } from "./records.js";
import { canonicalName, claimKey, normalizedScope } from "./scopes.js";

export const causeKey = (cause: CodingCause) => "cause:" + codingDigest(cause);

export function factGeneration(assignment: CodingAssignment, index: number) {
  const { transfer } = assignment;
  return transfer?.type === "transferred" && index < transfer.seal.factCount ? transfer.plan.writerGeneration : assignment.writerGeneration;
}

export function intakeFact(assignmentId: string, writerGeneration: number, key: string, sequence: number) {
  return { assignmentId, writerGeneration, producer: { ...intakeProducer }, sequence, evidenceRef: key };
}

export function finding(change: CodingChange) {
  return codingDigest([change.intent, change.head, change.evidenceId, change.evidenceVersion]);
}

export function sameChange(a: CodingChange, b: CodingChange) {
  return a.forge === b.forge && a.baseRepositoryId === b.baseRepositoryId && a.headRepositoryId === b.headRepositoryId &&
    a.branch === b.branch && a.baseRef === b.baseRef && a.partition === b.partition && a.intent === b.intent &&
    (a.intent !== "review" || a.head === b.head) && (!a.pullNumber || !b.pullNumber || a.pullNumber === b.pullNumber);
}

function checkResolution(change: CodingChange) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(change.head) || change.pullNumber === 0 ||
      (change.state !== "open" && !change.pullNumber) || (change.intent === "postMerge" && change.state !== "merged") ||
      (change.intent === "review") !== (change.readOnlyRef !== undefined) || Buffer.byteLength(JSON.stringify(change)) > 4096) {
    throw new CodingError("Invalid resolved coding change");
  }
  for (const value of [change.forge, change.baseRepositoryId, change.headRepositoryId, change.baseRef, change.branch, change.checkout]) canonicalName(value);
}

/** Translate only a complete, trusted plan. The base of a fork owns its PR alias; both sides own paths. */
export function changeScopes(input: CodingRequest, resolution: CodingChange): CodingScope[] {
  const request = parseCoding("request", input), change = parseCoding("change", resolution);
  checkResolution(change);
  const spec = request.assignments[0], review = change.intent === "review";
  if (request.assignments.length !== 1 || !spec || (spec.role === "review") !== review ||
      (review && (spec.subject !== change.head || spec.scopes.some(scope => scope.type !== "repository")))) {
    throw new CodingError("Expected one assignment for the resolved change");
  }
  const base = canonicalName(change.baseRepositoryId), head = canonicalName(change.headRepositoryId);
  const required = new Set([base, head]);
  const scopes = spec.scopes.map(normalizedScope);
  for (const scope of scopes) {
    if (scope.type === "checkout" && scope.key !== canonicalName(change.checkout)) throw new CodingError("Unbound checkout alias");
    if (scope.type !== "repository") continue;
    if (scope.forge !== canonicalName(change.forge) || !required.delete(scope.repositoryId) || scope.branch !== canonicalName(change.branch) ||
        scope.pulls.some(pull => scope.repositoryId !== base || pull !== change.pullNumber)) throw new CodingError("Unbound repository alias");
    if (scope.repositoryId === base && change.pullNumber) scope.pulls = [change.pullNumber];
  }
  if (required.size) throw new CodingError("Missing resolved repository partition");
  if (!review && !scopes.some(scope => scope.type === "checkout")) scopes.push({ type: "checkout", key: canonicalName(change.checkout) });
  if (scopes.length > 16 || new Set(scopes.map(claimKey)).size !== scopes.length) throw new CodingError("Invalid change scope set");
  return scopes;
}

export function leadIndex(member: CodingMember, fingerprint: string): CodingProtection {
  return { id: member.id, fingerprint, scopeDigest: codingDigest(member.spec.scopes), claimKeys: [...member.claimKeys] };
}

export function holderFor(parentId: string, member: CodingMember, writerGeneration: number, change?: CodingChange): CodingHolder {
  return { type: "assignment", parentId, assignmentId: member.id, writerGeneration, role: member.spec.role,
    ...(change?.readOnlyRef ? { readOnlyRef: change.readOnlyRef } : {}) };
}

export function claimLink(key: string, claim: CodingClaim): CodingLink {
  const link = claim.link;
  if (!link || claim.key !== key || causeKey(link.cause) !== key || claim.revision !== 1 || claim.gate || claim.releasedBy || claim.quota || claim.reservations.length ||
      !/^[0-9a-f]{64}$/u.test(link.fingerprint) || (link.result.type === "obsolete") !== (link.change.state === "merged" && link.change.intent !== "postMerge")) {
    throw new CodingError("Invalid coding cause receipt");
  }
  checkResolution(link.change);
  return link;
}

/** The linked roots, retained aliases and unique facts must agree, both live and during offline recovery. */
export function checkIntake(parent: CodingParent, assignment: CodingAssignment, links: CodingLink[]) {
  const root = links[0], member = parent.assignments[0];
  if (!root || !member || !parent.intake || parent.intake.length !== links.length || parent.assignments.length !== 1 ||
      member.id !== assignment.id || member.spec.subject !== links.at(-1)?.change.head ||
      parent.seeded !== 1 || root.fingerprint !== parent.fingerprint ||
      codingDigest(root.cause) !== codingDigest(parent.cause)) throw new CodingError("Missing coding intake root");
  const scopes = member.spec.scopes;
  const base = canonicalName(root.change.baseRepositoryId);
  const repos = scopes.filter(scope => scope.type === "repository"), ids = new Set([base, canonicalName(root.change.headRepositoryId)]);
  const review = root.change.intent === "review";
  if (repos.length !== ids.size || repos.some(scope => !ids.delete(scope.repositoryId) || scope.forge !== canonicalName(root.change.forge) ||
      scope.branch !== canonicalName(root.change.branch) || (scope.repositoryId !== base && scope.pulls.length)) ||
      (member.spec.role === "review") !== review || (review && (scopes.length !== repos.length || member.spec.subject !== root.change.head))) {
    throw new CodingError("Inconsistent coding identity");
  }
  const keys = new Set<string>(), findings = new Map<string, string>(), checkouts = new Set<string>(), pulls = new Set<number>();
  for (const [index, link] of links.entries()) {
    const ref = parent.intake[index], { result, cause, change } = link;
    if (!ref || ref.key !== causeKey(cause) || ref.digest !== codingDigest(link) || keys.has(ref.key) ||
        result.type !== (index === 0 ? "created" : "joined") || result.parentId !== parent.objectiveId || result.assignmentId !== assignment.id ||
        cause.coordinator !== parent.cause.coordinator || cause.principal !== parent.cause.principal || link.isolation !== parent.isolation ||
        !sameChange(change, root.change)) throw new CodingError("Inconsistent coding intake link");
    keys.add(ref.key);
    if (!findings.has(finding(change))) findings.set(finding(change), ref.key);
    if (!review) checkouts.add(canonicalName(change.checkout));
    if (change.pullNumber) pulls.add(change.pullNumber);
  }
  const expected = [...findings.values()];
  let received = 0;
  for (const [index, fact] of assignment.facts.entries()) {
    if (fact.producer.id !== intakeProducer.id) continue;
    const key = expected[received++];
    if (!key || codingDigest(fact) !== codingDigest(intakeFact(assignment.id, factGeneration(assignment, index), key, received))) {
      throw new CodingError("Inconsistent coding intake fact");
    }
  }
  const cursor = assignment.cursors.find(item => item.producer.id === intakeProducer.id);
  const savedPulls = repos.find(scope => scope.repositoryId === base)?.pulls;
  if (!cursor || cursor.through !== expected.length || codingDigest(cursor.producer) !== codingDigest(intakeProducer) ||
      received !== expected.length || pulls.size > 1 || codingDigest(savedPulls) !== codingDigest([...pulls]) ||
      scopes.some(scope => scope.type === "checkout" && !checkouts.delete(scope.key)) || checkouts.size) {
    throw new CodingError("Inconsistent coding evidence or aliases");
  }
  return { root: root.change, findings, pull: savedPulls?.[0] };
}
