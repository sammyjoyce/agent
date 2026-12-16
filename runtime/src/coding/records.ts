import { createHash } from "node:crypto";
import { defineDoc, type Task, type TaskId, type Tx } from "@earendil-works/pi-durable";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingCheckpoint } from "../generated/CodingCheckpoint.js";
import type { CodingClaim } from "../generated/CodingClaim.js";
import type { CodingOpen } from "../generated/CodingOpen.js";
import type { CodingOperation } from "../generated/CodingOperation.js";
import type { CodingSupervisorInput } from "../generated/CodingSupervisorInput.js";
import { PartitionedRecords } from "../partitioned-records.js";
import { validCoding, type CodingInputs } from "../protocol.js";
import type { TaskStore } from "../tasks.js";

export const quotaPrefix = "quota:";
export const codingKind = "agent.coding.reconcile";
export const codingSupervisorVersion = 1;
export type ReconcileTask = Task<CodingSupervisorInput, CodingCheckpoint, null, object>;
export const codingAssignments = new PartitionedRecords<CodingAssignment>("agent.coding.assignment", 32, "none");
export const codingClaims = new PartitionedRecords<CodingClaim>("agent.coding.claim", 32, "none");
export const codingOperations = new PartitionedRecords<CodingOperation>("agent.coding.operation", 32, "none");

/** Counts reserved siblings and unsupervised debt, not just currently runnable Pi tasks. */
export const codingOpen = defineDoc<CodingOpen>({
  kind: "agent.coding.assignment.open", version: 1, scope: "session",
  initial: () => ({ assignments: [], outside: [] }), checkpointWhen: () => true,
});

export class CodingError extends Error {}

export const factBytes = 64 * 1024;
export const documentBytes = 256 * 1024;

export function parseCoding<K extends keyof CodingInputs>(kind: K, value: unknown): CodingInputs[K] {
  if (!validCoding(kind, value) || (kind !== "offer" && "version" in value && value.version !== 1)) {
    throw new CodingError(`Unsupported or malformed coding ${kind}`);
  }
  const json = JSON.stringify(value, (key, field: unknown) => {
    if (kind === "operation" && key === "owner_epoch" && field === null) return null;
    if (field === null || field === undefined || (typeof field === "number" && (!Number.isSafeInteger(field) || field < 0)) ||
        (typeof field === "string" && (!field.trim() || field.includes("\0"))) || (Array.isArray(field) && field.length > 128)) {
      throw new CodingError(`Invalid coding ${kind} field`);
    }
    return field;
  });
  const limit = kind === "offer" ? 4096 : kind === "audience" || kind === "reply" || kind === "control" ? 1024 : documentBytes;
  if (Buffer.byteLength(json) > limit) throw new CodingError(`Oversized coding ${kind}`);
  return value;
}

/** JSON arrays frame each tuple member. Object order is not part of request identity. */
export function codingDigest(value: unknown): string {
  const json = JSON.stringify(value, (_key, field: unknown) => {
    if (typeof field !== "object" || field === null || Array.isArray(field)) return field;
    return Object.fromEntries(Object.entries(field).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return createHash("sha256").update(json).digest("hex");
}

export function isReleased(route: CodingAssignment["route"] | undefined) {
  return route?.type === "retired" && route.releasedBy !== undefined;
}

export function piTaskId(id: number): TaskId<null> {
  if (!Number.isSafeInteger(id) || id < 1) throw new CodingError("Invalid coding supervisor ID");
  // SAFETY: Pi serializes its branded positive integer IDs as JSON numbers.
  return id as TaskId<null>;
}

export async function assignmentIn(tx: Tx, id: string): Promise<CodingAssignment> {
  const assignment = parseCoding("assignment", await codingAssignments.valueIn(tx, id));
  if (assignment.id !== id || assignment.processedRev > assignment.factRev || assignment.supervisorGeneration < 1) {
    throw new CodingError("Inconsistent coding assignment");
  }
  return assignment;
}

export async function reservationIn(tx: Tx, assignment: CodingAssignment, key: string) {
  const claim = parseCoding("claim", await codingClaims.valueIn(tx, key));
  const reservation = claim.reservations.find(({ holder }) => holder.type === "assignment" &&
    holder.assignmentId === assignment.id && holder.parentId === assignment.parentId && holder.writerGeneration === assignment.writerGeneration);
  if (claim.key !== key || !reservation) throw new CodingError("Missing coding reservation");
  return { claim, reservation };
}

/** Attempt, owner epoch and supervisor generation deliberately do not participate in K. */
export function operationKey(identity: Pick<CodingOperation, "coordinator" | "assignmentId" | "cause" | "slot" | "target">): string {
  return codingDigest(["agent.coding.operation", 1, identity.coordinator, identity.assignmentId, identity.cause, identity.slot, identity.target]);
}

/** Retain an operation with its exclusions. This does not issue a dispatch permit. */
export async function retainOperationIn(tx: Tx, tasks: TaskStore, record: CodingOperation): Promise<void> {
  const operation = parseCoding("operation", record);
  if (operation.key !== operationKey(operation)) throw new CodingError("Invalid coding operation key");
  const assignment = await assignmentIn(tx, operation.assignmentId);
  const owner = await tasks.codingIn(tx, assignment.parentId);
  if (!owner || owner.parent.cause.coordinator !== operation.coordinator || owner.parent.seeded !== owner.parent.assignments.length) {
    throw new CodingError("Operation requires a sealed coding owner");
  }
  if (owner.parent.resolution || assignment.route.type === "retired") throw new CodingError("Cannot add an operation to a retired assignment");
  const saved = await codingOperations.insertIn(tx, operation.key, operation);
  if (!saved.inserted) {
    if (!assignment.operationKeys.includes(operation.key) || codingDigest(saved.value) !== codingDigest(operation)) {
      throw new CodingError("Conflicting coding operation replay");
    }
    return;
  }
  if (assignment.operationKeys.length >= 128) throw new CodingError("Coding operation limit reached");
  for (const key of assignment.claimKeys) {
    const { claim, reservation } = await reservationIn(tx, assignment, key);
    reservation.operationKeys.push(operation.key);
    claim.revision++;
    parseCoding("claim", claim);
  }
  assignment.operationKeys.push(operation.key);
  parseCoding("assignment", assignment);
}
