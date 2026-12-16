import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingOperation } from "../generated/CodingOperation.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingQuiescence } from "../generated/CodingQuiescence.js";
import type { TaskStore } from "../tasks.js";
import type { CodingAuthority } from "./authority.js";
import { markChanged, signalCodingChangeIn } from "./facts.js";
import { bindingMatches } from "./operations.js";
import { assignmentIn, codingDigest, CodingError, codingOperations, parseCoding } from "./records.js";
import { transferHistoryMatches } from "./transfer.js";
import { currentWriterRecords, writerHistoryMatches, writerOperation } from "./writer.js";

export type ExitAccess = {
  authority: CodingAuthority;
  closed: AbortSignal;
  current(challenge: string): CodingQuiescence | undefined;
  evidence(digest: string): Uint8Array | undefined;
};

function subject(parent: CodingParent, assignment: CodingAssignment, records: CodingOperation[]) {
  const history = currentWriterRecords(assignment, records).filter(op => writerOperation(op, parent));
  const first = history[0]?.ordinals[0]?.effect;
  const placement = first?.proof;
  if (!first || placement?.type !== "placed" || history.length < 3 || !writerHistoryMatches(history, parent, assignment) ||
      history.some(op => {
        const dispatch = op.ordinals[0];
        return !dispatch?.effect?.proof || dispatch.writerGeneration !== assignment.writerGeneration ||
          dispatch.effect.activation !== parent.activation || dispatch.effect.target.expected_revision !== parent.revision ||
          !bindingMatches(op, dispatch);
      })) throw new CodingError("Missing or uncertain writer receipt");
  const source = { hostId: placement.host_id, attemptId: placement.launch_id, bindingDigest: placement.binding_digest };
  const challenge = codingDigest(["agent.coding.writer-exit", 1, parent.fingerprint, parent.activation, assignment.id,
    assignment.writerGeneration, source, history]);
  const since = Math.max(...history.flatMap(item => item.ordinals.map(dispatch => dispatch.updatedAt)));
  return { source, challenge, since };
}

export function verifiedWriterKeys(parent: CodingParent, assignment: CodingAssignment, records: CodingOperation[]) {
  const transfer = assignment.transfer;
  if (transfer && (transfer.type !== "transferred" || !transferHistoryMatches(parent, assignment, records))) {
    throw new CodingError("Unfinished writer transfer");
  }
  const writers = records.filter(op => writerOperation(op, parent));
  if (!writers.length && !assignment.writerExit) return new Set<string>();
  const { source, challenge, since } = subject(parent, assignment, records);
  const exit = assignment.writerExit;
  if (!exit || assignment.activeAttemptRefs.length || assignment.drainingAttemptRefs.length) throw new CodingError("Writer still active");
  const { proof, recordedAt } = exit;
  if (proof.challenge !== challenge || codingDigest(source) !== codingDigest(proof.source) ||
      !proof.commandsDrained || !proof.descendantsExited || !proof.inputsSettled || !proof.cannotResume ||
      proof.observedAt < since || proof.observedAt > recordedAt || recordedAt >= proof.expiresAt || proof.expiresAt - proof.observedAt > 60_000) {
    throw new CodingError("Unverified writer exit");
  }
  return new Set(writers.map(operation => operation.key));
}

async function readIn(tx: Tx, tasks: TaskStore, assignmentId: string) {
  const assignment = await assignmentIn(tx, assignmentId), saved = await tasks.codingIn(tx, assignment.parentId);
  if (!saved || saved.parent.resolution || saved.parent.stopped || assignment.desired !== "inspect" || assignment.incomplete ||
      assignment.route.type !== "current") throw new CodingError("Unavailable coding writer");
  const records: CodingOperation[] = [];
  for (const key of assignment.operationKeys) records.push(parseCoding("operation", await codingOperations.valueIn(tx, key)));
  return { parent: saved.parent, assignment, records, ...subject(saved.parent, assignment, records) };
}

export async function writerExitSubject(tasks: TaskStore, authority: CodingAuthority, id: string) {
  return tasks.session.commit(async tx => {
    authority.requireSupervisor(tasks);
    const { challenge, source } = await readIn(tx, tasks, id);
    return { challenge, source };
  }, context);
}

export async function recordWriterExit(tasks: TaskStore, access: ExitAccess, id: string) {
  await tasks.session.commit(async tx => {
    access.authority.requireSupervisor(tasks);
    const { parent, assignment, records, source, challenge } = await readIn(tx, tasks, id);
    if (assignment.writerExit) {
      verifiedWriterKeys(parent, assignment, records);
      return;
    }
    if (assignment.activeAttemptRefs.length !== 1 || assignment.activeAttemptRefs[0] !== source.attemptId) {
      throw new CodingError("Wrong active writer");
    }
    const proof = parseCoding("quiescence", structuredClone(access.current(challenge)));
    const bytes = access.evidence(proof.evidenceDigest);
    if (!bytes?.length || bytes.length > 1_048_576 || createHash("sha256").update(bytes).digest("hex") !== proof.evidenceDigest) {
      throw new CodingError("Missing writer exit evidence");
    }
    assignment.writerExit = { proof, recordedAt: access.authority.now() };
    assignment.activeAttemptRefs = [];
    verifiedWriterKeys(parent, assignment, records);
    markChanged(assignment);
    await signalCodingChangeIn(tx, assignment);
    parseCoding("assignment", assignment);
    access.authority.requireSupervisor(tasks);
    if (access.closed.aborted || codingDigest(access.current(challenge) ?? null) !== codingDigest(proof) ||
        access.authority.now() >= proof.expiresAt) throw new CodingError("Writer exit observation expired");
  }, context, { persistence: { kind: "immediate" } });
  tasks.session.resume();
}
