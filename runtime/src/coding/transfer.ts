import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingDecision } from "../generated/CodingDecision.js";
import type { CodingOperation } from "../generated/CodingOperation.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingPickup } from "../generated/CodingPickup.js";
import type { CodingQuiescence } from "../generated/CodingQuiescence.js";
import type { CodingTransferManifest } from "../generated/CodingTransferManifest.js";
import type { CodingTransferPlan } from "../generated/CodingTransferPlan.js";
import type { TaskStore } from "../tasks.js";
import type { CodingAuthority } from "./authority.js";
import { answerBindingMatches, answerOperation } from "./decision-state.js";
import { markChanged, signalCodingChangeIn } from "./facts.js";
import { leadIn } from "./matching.js";
import { bindingMatches } from "./operations.js";
import { assignmentIn, codingDigest, CodingError, codingOpen, codingOperations, parseCoding } from "./records.js";
import { conflicts } from "./scopes.js";
import { uuid, writerHistoryMatches, writerOperation } from "./writer.js";

export type TransferProbe = { plan: CodingTransferPlan; challenge: string; historyDigest: string; operationKeys: string[] };

export type TransferAccess = {
  readonly authority: CodingAuthority;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  allows(plan: CodingTransferPlan): boolean;
  quiescence(probe: TransferProbe, signal: AbortSignal): Promise<CodingQuiescence | undefined>;
  pickup(probe: TransferProbe, manifest: CodingTransferManifest, signal: AbortSignal): Promise<CodingPickup | undefined>;
};

const immediate = { persistence: { kind: "immediate" } } as const;

function same(a: unknown, b: unknown) {
  return codingDigest(a) === codingDigest(b);
}

function exactPlan(plan: CodingTransferPlan, parent: CodingParent, assignment: CodingAssignment) {
  const { source, successor } = plan;
  return parent.mode === "codingOnly" && parent.intake && parent.assignments[0]?.spec.role === "writer" &&
    plan.assignmentId === assignment.id && plan.revision === assignment.revision && plan.activation === parent.activation &&
    plan.writerGeneration > 0 && plan.writerGeneration < 0xffff_ffff && uuid.test(source.attemptId) && uuid.test(successor.attemptId) &&
    source.attemptId !== successor.attemptId && source.hostId.trim() === source.hostId && successor.hostId.trim() === successor.hostId &&
    source.hostId !== successor.hostId && source.bindingDigest !== successor.bindingDigest &&
    new Set(assignment.priorAttemptRefs).size === assignment.priorAttemptRefs.length && !assignment.priorAttemptRefs.includes(successor.attemptId);
}

function oldWriter(parent: CodingParent, plan: CodingTransferPlan, records: CodingOperation[]) {
  const history = records.filter(operation => writerOperation(operation, parent));
  if (!history.length) return true;
  const placed = history[0]?.ordinals[0]?.effect?.proof;
  return placed?.type === "placed" && placed.launch_id === plan.source.attemptId && placed.host_id === plan.source.hostId &&
    placed.binding_digest === plan.source.bindingDigest && writerHistoryMatches(history, parent) && history.every(operation =>
      operation.ordinals.every(dispatch => dispatch.writerGeneration === plan.writerGeneration && bindingMatches(operation, dispatch)));
}

function accountedFor(assignment: CodingAssignment, records: CodingOperation[]) {
  if (assignment.decisionRefs.length) return false;
  const answers = new Map<string, CodingDecision>();
  for (const decision of assignment.decisions ?? []) {
    if (!decision.answer) {
      if (!decision.closed) return false;
      continue;
    }
    if (decision.answer.delivery.type !== "resolved") return false;
    answers.set(answerOperation(decision, decision.answer.choice).key, decision);
  }
  for (const operation of records) {
    const answer = answers.get(operation.key);
    if (answer) {
      if (operation.ordinals.length !== 1 || !answerBindingMatches(answer, operation)) return false;
      answers.delete(operation.key);
      continue;
    }
    const dispatch = operation.ordinals[0];
    if (!dispatch?.effect?.proof || (dispatch.disposition !== "accepted" && dispatch.disposition !== "observed")) return false;
  }
  return !answers.size;
}

function historyDigest(parent: CodingParent, assignment: CodingAssignment, records: CodingOperation[], count: number) {
  const prior = assignment.transfer?.type === "transferred" ? assignment.priorAttemptRefs.slice(0, -1) : assignment.priorAttemptRefs;
  const answers = assignment.decisions?.flatMap(decision => decision.answer ? [[decision.id, decision.answer]] : []);
  return codingDigest([assignment.transfer?.plan, parent.fingerprint, assignment.claimKeys, prior, assignment.facts.slice(0, count), answers, records]);
}

function fresh(proof: CodingQuiescence | CodingPickup, since: number, now: number) {
  return since <= proof.observedAt && proof.observedAt <= now && now < proof.expiresAt;
}

function quiescent(proof: CodingQuiescence, plan: CodingTransferPlan, since: number, now: number) {
  return same(proof.source, plan.source) && fresh(proof, since, now) && proof.commandsDrained && proof.descendantsExited &&
    proof.inputsSettled && proof.cannotResume;
}

export function transferHistoryMatches(parent: CodingParent, assignment: CodingAssignment, records: CodingOperation[]): boolean {
  const transfer = assignment.transfer;
  if (!transfer) return false;
  const { plan, frozenAt } = transfer;
  const completed = transfer.type === "transferred", old = plan.source.attemptId;
  const source = completed ? records.slice(0, transfer.seal.operationCount) : records;
  if (!exactPlan(plan, parent, assignment) || !oldWriter(parent, plan, source) ||
      (assignment.activeAttemptRefs.length && !(completed && same(assignment.activeAttemptRefs, [plan.successor.attemptId]))) ||
      assignment.writerGeneration !== plan.writerGeneration + (completed ? 1 : 0) ||
      !same(assignment.drainingAttemptRefs, completed ? [] : [old]) ||
      (completed ? assignment.priorAttemptRefs.at(-1) !== old : assignment.priorAttemptRefs.includes(old))) return false;
  if (transfer.type === "frozen") return true;
  const { seal } = transfer, { quiescence, sealedAt, factCount } = seal;
  if (seal.operationCount !== source.length || !accountedFor(assignment, source) || !quiescent(quiescence, plan, frozenAt, sealedAt) || factCount > assignment.facts.length ||
      seal.historyDigest !== historyDigest(parent, assignment, source, factCount)) return false;
  if (transfer.type === "sealed") return true;
  const { pickup, transferredAt } = transfer;
  return fresh(pickup, sealedAt, transferredAt) && transferredAt < quiescence.expiresAt && pickup.readOnly &&
    pickup.challenge !== quiescence.challenge && pickup.evidenceDigest !== quiescence.evidenceDigest &&
    same(pickup.successor, plan.successor) && pickup.manifestDigest === codingDigest(quiescence.manifest);
}

function authorized(tasks: TaskStore, access: TransferAccess, plan: CodingTransferPlan) {
  access.authority.requireSupervisor(tasks);
  if (access.allows(structuredClone(plan)) !== true || access.signal.aborted) throw new CodingError("Writer transfer not authorized");
  return access.authority.now();
}

async function inventoryIn(tx: Tx, tasks: TaskStore, access: TransferAccess, plan: CodingTransferPlan) {
  authorized(tasks, access, plan);
  const open = parseCoding("open", await tx.doc(codingOpen));
  const { assignment, parent, member, claims, available, intake } = await leadIn(tx, tasks, open, plan.assignmentId);
  const { transfer } = assignment;
  if (!exactPlan(plan, parent, assignment) || (transfer && !same(transfer.plan, plan)) || intake.root.intent !== "repair" ||
      intake.root.state !== "open" || !available || member.spec.prerequisites.length ||
      new Set(assignment.operationKeys).size !== assignment.operationKeys.length) throw new CodingError("Stale writer transfer");
  const reservations = [];
  for (const claim of claims.values()) {
    const entry = claim.reservations.find(row => row.holder.type === "assignment" && row.holder.assignmentId === assignment.id);
    if (!entry || entry.holder.type !== "assignment" || entry.releaseEvidence.length ||
        claim.reservations.some(other => other !== entry && conflicts(other, entry.scope, entry.holder))) throw new CodingError("Writer claim changed");
    reservations.push({ claim, holder: entry.holder });
  }
  const records = [];
  for (const key of assignment.operationKeys) {
    const operation = parseCoding("operation", await codingOperations.valueIn(tx, key));
    if (operation.key !== key || operation.assignmentId !== assignment.id || operation.coordinator !== parent.cause.coordinator) {
      throw new CodingError("Unrelated writer operation");
    }
    records.push(operation);
  }
  const now = authorized(tasks, access, plan);
  if (member.spec.deadline !== undefined && member.spec.deadline <= now) throw new CodingError("Writer transfer expired");
  if (transfer ? !transferHistoryMatches(parent, assignment, records) :
    (assignment.writerGeneration !== plan.writerGeneration || !same(assignment.activeAttemptRefs, [plan.source.attemptId]) ||
      assignment.drainingAttemptRefs.length || assignment.priorAttemptRefs.includes(plan.source.attemptId) || !oldWriter(parent, plan, records))) {
    throw new CodingError("Wrong writer inventory");
  }
  return { assignment, parent, records, reservations, now };
}

async function publishIn(tx: Tx, assignment: CodingAssignment) {
  delete assignment.lastCompleteInspection;
  markChanged(assignment);
  await signalCodingChangeIn(tx, assignment);
  if (assignment.incomplete || assignment.route.type !== "current") throw new CodingError("Writer supervisor unavailable");
}

export async function freezeWriter(tasks: TaskStore, access: TransferAccess, input: CodingTransferPlan): Promise<void> {
  const plan = parseCoding("transfer_plan", structuredClone(input));
  await tasks.session.commit(async tx => {
    const { assignment, now } = await inventoryIn(tx, tasks, access, plan);
    if (assignment.transfer) return;
    assignment.transfer = { type: "frozen", plan, frozenAt: now };
    assignment.activeAttemptRefs = [];
    assignment.drainingAttemptRefs = [plan.source.attemptId];
    await publishIn(tx, assignment);
    authorized(tasks, access, plan);
  }, context, immediate);
  tasks.session.resume();
}

type Inventory = Awaited<ReturnType<typeof inventoryIn>>;

function snapshot({ assignment, parent, records, reservations }: Inventory) {
  if (!assignment.transfer || !accountedFor(assignment, records) || assignment.facts.some(fact => fact.writerGeneration !== assignment.writerGeneration) ||
      assignment.cursors.some(cursor => cursor.through !== assignment.facts.filter(fact => same(cursor.producer, fact.producer)).length)) {
    throw new CodingError("Unsettled writer inventory");
  }
  const history = historyDigest(parent, assignment, records, assignment.facts.length);
  const observed = codingDigest([history, parent, assignment.supervisorGeneration, assignment.factRev, assignment.decisions,
    assignment.transfer, reservations.map(item => item.claim)]);
  return { observed, history };
}

function probe(plan: CodingTransferPlan, inventory: Inventory) {
  const { observed, history } = snapshot(inventory);
  const challenge = codingDigest(["agent.coding.transfer", 1, observed, randomUUID()]);
  const request: TransferProbe = { plan, challenge, historyDigest: history, operationKeys: [...inventory.assignment.operationKeys] };
  return { request, observed, since: inventory.now, pending: codingDigest(inventory.assignment.transfer) };
}

async function transferRead<K extends "quiescence" | "pickup">(tasks: TaskStore, access: TransferAccess,
  stage: K, snapshot: ReturnType<typeof probe>, call: (signal: AbortSignal) => Promise<unknown>) {
  const { timeoutMs } = access;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new CodingError("Invalid transfer read bound");
  const deadline = performance.now() + timeoutMs;
  const timeout = new AbortController();
  const signal = AbortSignal.any([access.signal, timeout.signal]);
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  let cancel = () => {};
  const stopped = new Promise<undefined>(resolve => { cancel = () => resolve(undefined); });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const result = await Promise.race([call(signal).catch(() => undefined), stopped]);
    if (performance.now() >= deadline) timeout.abort();
    if (!signal.aborted) return parseCoding(stage, structuredClone(result));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
  const reason = access.signal.aborted ? "Cancelled" : "Timeout";
  await tasks.session.commit(async tx => {
    access.authority.requireSupervisor(tasks);
    const assignment = await assignmentIn(tx, snapshot.request.plan.assignmentId);
    const { transfer } = assignment;
    if (!transfer || transfer.type === "transferred" || codingDigest(transfer) !== snapshot.pending) return;
    transfer.interruption = `${stage}${reason}`;
    parseCoding("assignment", assignment);
  }, context, immediate);
  throw new CodingError("Writer transfer read interrupted");
}

export async function transferWriter(tasks: TaskStore, access: TransferAccess, input: CodingTransferPlan): Promise<void> {
  const plan = parseCoding("transfer_plan", structuredClone(input));
  const read = async (tx: Tx) => {
    const current = await inventoryIn(tx, tasks, access, plan);
    if (current.assignment.transfer?.type !== "transferred" && (await tx.doc(codingOpen)).admissionsDisabled) {
      throw new CodingError("Writer transfers are disabled");
    }
    return current;
  };
  const source = await tasks.session.commit(async tx => {
    const current = await read(tx);
    if (current.assignment.transfer?.type === "transferred") return;
    return probe(plan, current);
  }, context);
  if (!source) return;
  authorized(tasks, access, plan);
  const proof = await transferRead(tasks, access, "quiescence", source, signal => access.quiescence(structuredClone(source.request), signal));
  const successor = await tasks.session.commit(async tx => {
    const current = await read(tx), { assignment, now } = current;
    const { transfer } = assignment;
    if (!transfer || transfer.type === "transferred" || snapshot(current).observed !== source.observed || now < transfer.frozenAt ||
        proof.challenge !== source.request.challenge || !quiescent(proof, plan, Math.max(source.since, transfer.frozenAt), now) ||
        (transfer.type === "sealed" && !same(proof.manifest, transfer.seal.quiescence.manifest))) throw new CodingError("Unverified writer quiescence");
    const seal = { historyDigest: source.request.historyDigest, factCount: assignment.facts.length, operationCount: current.records.length, quiescence: proof, sealedAt: now };
    assignment.transfer = { type: "sealed", plan, frozenAt: transfer.frozenAt, seal };
    parseCoding("assignment", assignment);
    return probe(plan, current);
  }, context, immediate);
  if (authorized(tasks, access, plan) >= proof.expiresAt) throw new CodingError("Writer quiescence expired");
  const pickup = await transferRead(tasks, access, "pickup", successor,
    signal => access.pickup(structuredClone(successor.request), structuredClone(proof.manifest), signal));
  await tasks.session.commit(async tx => {
    const current = await read(tx), { assignment, reservations, now } = current;
    const { transfer } = assignment;
    if (transfer?.type !== "sealed" || snapshot(current).observed !== successor.observed || pickup.challenge !== successor.request.challenge) {
      throw new CodingError("Stale writer pickup");
    }
    assignment.writerGeneration++;
    assignment.drainingAttemptRefs = [];
    assignment.priorAttemptRefs.push(plan.source.attemptId);
    assignment.transfer = { ...transfer, type: "transferred", pickup, transferredAt: now };
    if (!transferHistoryMatches(current.parent, assignment, current.records)) throw new CodingError("Unverified writer pickup");
    for (const { claim, holder } of reservations) {
      holder.writerGeneration = assignment.writerGeneration;
      claim.revision++;
      parseCoding("claim", claim);
    }
    await publishIn(tx, assignment);
    const end = authorized(tasks, access, plan);
    if (end < now || end >= proof.expiresAt || end >= pickup.expiresAt) throw new CodingError("Writer observation expired");
  }, context, immediate);
  tasks.session.resume();
}
