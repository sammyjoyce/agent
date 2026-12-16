import type { Tx } from "@earendil-works/pi-durable";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingOpen } from "../generated/CodingOpen.js";
import type { CodingParent } from "../generated/CodingParent.js";
import { ownedResourcesIn } from "../resource-records.js";
import type { TaskStore } from "../tasks.js";
import type { CodingAuthority } from "./authority.js";
import { holdsLeadClaims, leadIn } from "./matching.js";
import { checkProofHistory } from "./proofs.js";
import { checkQuotaClaim } from "./quota.js";
import { codingClaims, codingDigest, CodingError, codingOpen, codingOperations, parseCoding, piTaskId } from "./records.js";
import { checkResolution } from "./resolution.js";
import { sealRetirementInventory } from "./retirement.js";
import { checkScopeClaim, type Drain, type Inventory, withFreshInventory } from "./scopes.js";

async function requireSettledOperations(tx: Tx, assignment: CodingAssignment) {
  const operations = [];
  for (const key of assignment.operationKeys) {
    const operation = parseCoding("operation", await codingOperations.valueIn(tx, key));
    if (operation.publication && operation.ordinals.some(d => d.disposition === "attempting" || d.disposition === "unknown")) {
      throw new CodingError("Cannot release an uncertain publication");
    }
    for (const { quotaKey } of operation.ordinals) {
      if (!quotaKey) continue;
      const claim = parseCoding("claim", await codingClaims.valueIn(tx, quotaKey));
      checkQuotaClaim(quotaKey, claim);
      if (!claim.quota.charges.some(charge => charge.operationKey === key && charge.state.type === "settled")) {
        throw new CodingError("Cannot release an unsettled quota charge");
      }
    }
    operations.push(operation);
  }
  return operations;
}

async function requireProvenRetirements(tx: Tx, parent: CodingParent) {
  if (!parent.retirements) throw new CodingError("Missing coding retirement inventory");
  const resources = await ownedResourcesIn(tx, parent.objectiveId);
  sealRetirementInventory(parent, resources, parent.retirements.map(item => item.disposition));
  for (const { disposition, attempt } of parent.retirements) {
    if (attempt?.state.type === "possiblySent") throw new CodingError("Cannot release an uncertain removal");
    if (disposition.type === "cleanupPending" && (attempt?.state.type !== "proven" ||
        !resources.some(record => record.id === disposition.resourceId && !record.consumers.length && record.state.state === "removed"))) {
      throw new CodingError("Cannot release a pending retirement");
    }
  }
}

async function requireCompletedSupervisor(tx: Tx, previousTaskId: number) {
  const supervisor = await tx.task(piTaskId(previousTaskId));
  if (supervisor?.state.status !== "terminal" || supervisor.state.outcome.status !== "completed") {
    throw new CodingError("Coding supervisor has not completed retirement");
  }
}

async function releaseLeadIn(tx: Tx, tasks: TaskStore, open: CodingOpen, id: string, receipt: string) {
  const lead = await leadIn(tx, tasks, open, id);
  const { parent, assignment, claims } = lead;
  const operations = await requireSettledOperations(tx, assignment);
  const { route } = assignment;
  if (route.type !== "retired" || !parent.resolution || parent.stopped) throw new CodingError("Cannot release a live coding lead");
  await requireProvenRetirements(tx, parent);
  const task = await tasks.findIn(tx, parent.objectiveId);
  if (!holdsLeadClaims(lead) || task?.state.state !== "resolved" || task.state.evidence !== codingDigest(parent.resolution) ||
      !await tasks.canReleaseIn(tx, parent.objectiveId)) throw new CodingError("Unsettled coding parent or claims");
  checkProofHistory(parent, new Map([[id, assignment]]));
  checkResolution(task, parent, assignment, operations);
  await requireCompletedSupervisor(tx, route.previousTaskId);
  route.releasedBy = receipt;
  parseCoding("assignment", assignment);
  for (const claim of claims.values()) {
    claim.reservations = claim.reservations.filter(({ holder }) => holder.type !== "assignment" || holder.assignmentId !== id);
  }
}

export function releaseCodingScope(tasks: TaskStore, authority: CodingAuthority, source: Drain, inventory: Inventory) {
  return withFreshInventory(tasks, authority, source, inventory, async (tx, drain, proof) => {
    const batch = codingDigest(drain.keys), receipt = codingDigest([drain, proof]);
    const claims = [];
    for (const key of drain.keys) {
      const claim = checkScopeClaim(key, parseCoding("claim", await codingClaims.valueIn(tx, key)));
      if (claim.releasedBy === receipt) continue;
      const gate = claim.gate;
      if (gate?.type !== "managed") throw new CodingError("Coding scope is not managed");
      if (gate.batch !== batch || gate.token !== drain.token || gate.since !== drain.since) throw new CodingError("Stale coding drain");
      if (gate.inventoryRef === proof.inventoryRef || proof.observedAt < gate.observedAt) throw new CodingError("Missing fresh scope inventory");
      claims.push(claim);
    }
    if (!claims.length) return;
    if (claims.length !== drain.keys.length) throw new CodingError("Incomplete coding release");
    const open = parseCoding("open", await tx.doc(codingOpen));
    const covered = (key: string) => drain.keys.includes(key);
    if (open.outside.some(item => item.claimKeys.some(covered))) throw new CodingError("Coding scope has an outside reservation");
    const released = new Set<string>();
    for (const lead of open.leads ?? []) {
      if (!lead.claimKeys.some(covered)) continue;
      if (!lead.claimKeys.every(covered)) throw new CodingError("Inventory omits coding lead aliases");
      await releaseLeadIn(tx, tasks, open, lead.id, receipt);
      released.add(lead.id);
    }
    open.assignments = open.assignments.filter(id => !released.has(id));
    if (open.leads) open.leads = open.leads.filter(lead => !released.has(lead.id));
    for (const claim of claims) {
      if (claim.reservations.length) throw new CodingError("Coding scope has outstanding reservations");
      delete claim.gate;
      claim.releasedBy = receipt;
      claim.revision++;
      parseCoding("claim", claim);
    }
  });
}
