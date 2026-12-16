import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineSignal, type Harness, type SignalResult, type Tx } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingFact } from "../generated/CodingFact.js";
import type { CodingProducer } from "../generated/CodingProducer.js";
import { assignmentIn, CodingError, codingDigest, codingKind, codingSupervisorVersion, factBytes, parseCoding, piTaskId } from "./records.js";

export const codingRevision = Type.Object({ revision: Type.Integer({ minimum: 1, maximum: 0xffff_ffff }) }, { additionalProperties: false });
export const codingChanged = defineSignal({ name: "codingChanged", version: 1, schema: codingRevision });

export const intakeProducer = { id: "agent.coding.intake", attempt: "admission", incarnation: "1" };

type Receipt = { status: "stored" | "replay" | "full"; through: number; signal?: SignalResult };

function sameProducer(a: CodingProducer, b: CodingProducer): boolean {
  return a.id === b.id && a.attempt === b.attempt && a.incarnation === b.incarnation;
}

export function markChanged(assignment: CodingAssignment): void {
  assignment.changeCount = (assignment.changeCount ?? 0) + 1;
  assignment.factRev++;
  parseCoding("assignment", assignment);
}

/** One wake per commit. Documents may already reflect a multi-assignment control. */
export async function signalCodingChangeIn(tx: Tx, assignment: CodingAssignment): Promise<SignalResult | undefined> {
  const revision = assignment.factRev;
  const route = assignment.route;
  if (route.type !== "current") return;
  const id = piTaskId(route.taskId), task = await tx.task(id);
  if (task !== undefined) {
    const input = parseCoding("input", task.input);
    if (task.kind !== codingKind || task.version !== codingSupervisorVersion || !task.background || task.owner !== undefined ||
        input.assignmentId !== assignment.id || input.supervisorGeneration !== assignment.supervisorGeneration) {
      throw new CodingError("Mismatched coding supervisor");
    }
  }
  if (!task || task.state.status === "terminal" || task.state.status === "completing") {
    assignment.route = { type: "orphaned", previousTaskId: id };
    return task === undefined ? "not_found" : "closed";
  }
  if (route.arm === undefined) return;
  const result = await tx.signal(id, codingChanged, route.arm, { revision });
  if (result === "not_found") assignment.route = { type: "orphaned", previousTaskId: id };
  if (result === "invalid") assignment.incomplete = true;
  return result;
}

/** Persist a critical fact before acknowledging the producer's contiguous prefix. */
export async function recordCodingFact(session: Harness, input: CodingFact): Promise<Receipt> {
  const fact = parseCoding("fact", structuredClone(input));
  if (fact.producer.id === intakeProducer.id) throw new CodingError("Reserved coding fact producer");
  if (fact.sequence < 1) throw new CodingError("Invalid coding fact sequence");
  const receipt = await session.commit<Receipt>(async tx => {
    const assignment = await assignmentIn(tx, fact.assignmentId);
    const cursor = assignment.cursors.find(item => sameProducer(item.producer, fact.producer));
    if (!cursor || assignment.writerGeneration !== fact.writerGeneration) throw new CodingError("Unrecognized coding fact producer");
    const known = assignment.facts.filter(item => sameProducer(item.producer, fact.producer));
    const previous = known.find(item => item.sequence === fact.sequence);
    if (previous !== undefined) {
      if (codingDigest(previous) !== codingDigest(fact)) throw new CodingError("Conflicting coding fact replay");
      return { status: "replay", through: cursor.through };
    }
    if (assignment.route.type === "retired") throw new CodingError("Cannot add a fact to a retired assignment");
    const full = assignment.facts.length >= 128 || fact.sequence - cursor.through > 128 ||
      Buffer.byteLength(JSON.stringify([...assignment.facts, fact])) > factBytes;
    if (full) {
      if (assignment.incomplete) return { status: "full", through: cursor.through };
      assignment.incomplete = true;
    } else {
      assignment.facts.push(fact);
      const received = new Set(known.map(item => item.sequence));
      received.add(fact.sequence);
      while (received.has(cursor.through + 1)) cursor.through++;
    }
    assignment.factRev++;
    const signal = await signalCodingChangeIn(tx, assignment);
    parseCoding("assignment", assignment);
    return { status: full ? "full" : "stored", through: cursor.through, ...(signal === undefined ? {} : { signal }) };
  }, BACKGROUND_CONTEXT);
  session.resume();
  return receipt;
}
