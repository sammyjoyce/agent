import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingMember } from "../generated/CodingMember.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingProof } from "../generated/CodingProof.js";
import type { CodingProofRecord } from "../generated/CodingProofRecord.js";
import type { CodingVerifiedResult } from "../generated/CodingVerifiedResult.js";
import type { TaskStore } from "../tasks.js";
import type { CodingAuthority, ProofTrust } from "./authority.js";
import { markChanged, signalCodingChangeIn } from "./facts.js";
import { assignmentIn, codingDigest, CodingError, codingKind, codingSupervisorVersion, factBytes, parseCoding, piTaskId } from "./records.js";

function resultId(record: CodingProofRecord) {
  return codingDigest(["agent.coding.proof", 1, record]);
}

function findingId(proof: CodingProof) {
  const { assignmentId, revision, activation, writerGeneration, predicate, predicateVersion, subject, artifactDigest,
    git, checks, verdict, evidence } = proof;
  return codingDigest(["agent.coding.finding", 1, assignmentId, revision, activation, writerGeneration, predicate,
    predicateVersion, subject, artifactDigest, git, checks, verdict, evidence.map(item => item.digest).sort()]);
}

function checkExecution(proof: CodingProof) {
  const { checks, evidence, verdict, git } = proof;
  const failed = checks.some(check => check.verdict === "fail");
  if (!proof.predicateVersion || !proof.revision || !proof.activation || !proof.writerGeneration ||
      proof.verifier === proof.writer || proof.finishedAt < proof.startedAt ||
      (git ? git.head !== proof.subject || /^0+$/u.test(git.head) || /^0+$/u.test(git.base) : proof.subject !== proof.artifactDigest) ||
      new Set(checks.map(check => check.name)).size !== checks.length || new Set(evidence.map(item => item.ref)).size !== evidence.length ||
      (verdict === "fail") !== failed || (verdict === "pass" && (!checks.length || checks.some(check => check.verdict !== "pass")))) {
    throw new CodingError("Inconsistent coding proof execution");
  }
}

function checkLedger(parent: CodingParent, assignment: CodingAssignment) {
  const records = assignment.proofs;
  if (!records) return;
  if (records.length !== assignment.proofRefs.length || Buffer.byteLength(JSON.stringify(records)) > factBytes) {
    throw new CodingError("Missing or oversized coding proof history");
  }
  const findings = new Set<string>();
  let sequence = 0, recordedAt = 0;
  for (const [index, record] of records.entries()) {
    const { proof, intakeDigest } = record;
    checkExecution(proof);
    const id = resultId(record);
    const finding = proof.verdict === "pass" ? undefined : findingId(proof);
    if (assignment.proofRefs[index] !== id || (proof.verdict === "pass") !== parent.acceptedEvidence.includes(id) ||
        proof.parentId !== parent.objectiveId || proof.assignmentId !== assignment.id || proof.revision > parent.revision ||
        proof.activation > parent.activation || proof.writerGeneration > assignment.writerGeneration || proof.sequence <= sequence ||
        record.recordedAt < recordedAt || proof.finishedAt > record.recordedAt ||
        (parent.intake ? !parent.intake.some(item => item.digest === intakeDigest) : intakeDigest !== undefined) ||
        record.notifiedFindingId !== (finding && !findings.has(finding) ? finding : undefined)) {
      throw new CodingError("Inconsistent coding proof history");
    }
    sequence = proof.sequence;
    recordedAt = record.recordedAt;
    if (finding) findings.add(finding);
  }
}

export function checkProofHistory(parent: CodingParent, assignments: ReadonlyMap<string, CodingAssignment>) {
  const accepted = new Set(parent.acceptedEvidence);
  if (accepted.size !== parent.acceptedEvidence.length) throw new CodingError("Duplicate coding proof reference");
  for (const member of parent.assignments) {
    const assignment = assignments.get(member.id);
    if (!assignment) continue;
    if (!assignment.proofs) {
      const legacy = new Set<string>();
      for (const { condition, state } of parent.handoffs ?? []) {
        if (condition.producerId === member.id && state.type !== "armed") {
          accepted.delete(state.result.resultId);
          legacy.add(state.result.resultId);
        }
      }
      if (assignment.proofRefs.some(id => /^[0-9a-f]{64}$/u.test(id) && !legacy.has(id))) throw new CodingError("Missing coding proof ledger");
      continue;
    }
    checkLedger(parent, assignment);
    for (const record of assignment.proofs) {
      const { proof } = record;
      if (proof.verdict === "pass") accepted.delete(resultId(record));
      if (proof.revision !== parent.revision) continue;
      if (proof.predicate !== member.spec.predicate || proof.prerequisiteResultIds.length !== member.spec.prerequisites.length) {
        throw new CodingError("Inconsistent coding proof prerequisites");
      }
      for (const [index, edge] of member.spec.prerequisites.entries()) {
        const source = parent.assignments.find(item => item.spec.slot === edge.producer);
        const producer = source && assignments.get(source.id);
        const ref = proof.prerequisiteResultIds[index];
        const previous = producer && ref && producer.proofs?.[producer.proofRefs.indexOf(ref)];
        if (!previous || previous.proof.verdict !== "pass" || previous.recordedAt > record.recordedAt ||
            previous.proof.activation !== proof.activation || previous.proof.revision !== edge.revision || previous.proof.predicate !== edge.predicate) {
          throw new CodingError("Missing coding prerequisite proof");
        }
      }
    }
  }
  if (accepted.size) throw new CodingError("Missing accepted coding proof");
}

function verify(trust: ProofTrust, proof: CodingProof, now: number) {
  const { assignmentId, checks } = proof;
  const policy = trust.policy(assignmentId);
  const observed = trust.observe(assignmentId);
  if (policy.assignmentId !== assignmentId || policy.grantRef !== policy.grantRef.trim() || policy.verifier !== proof.verifier || policy.writer !== proof.writer ||
      policy.predicate !== proof.predicate || policy.predicateVersion !== proof.predicateVersion ||
      policy.environment !== proof.environment || policy.procedure !== proof.procedure ||
      codingDigest([policy.model]) !== codingDigest([proof.model]) || new Set(policy.checks).size !== policy.checks.length ||
      checks.some((check, index) => check.name !== policy.checks[index]) || (proof.verdict === "pass" && checks.length !== policy.checks.length)) {
    throw new CodingError("Coding proof does not match installed policy");
  }
  const policyDigest = codingDigest(policy);
  if (observed.policyDigest !== policyDigest || observed.assignmentId !== assignmentId ||
      observed.verifier !== policy.verifier || observed.proofDigest !== codingDigest(proof) ||
      observed.subject !== proof.subject || observed.artifactDigest !== proof.artifactDigest || codingDigest([observed.git]) !== codingDigest([proof.git]) ||
      !Number.isSafeInteger(now) || proof.finishedAt > observed.observedAt || now < observed.observedAt || now >= observed.expiresAt ||
      now - proof.finishedAt >= policy.maxAgeMs) throw new CodingError("Stale or unauthenticated coding proof");
  let bytes = 0;
  for (const { ref, digest } of proof.evidence) {
    const data = trust.evidence(ref);
    bytes += data?.byteLength ?? 0;
    if (!data?.byteLength || bytes > 1024 * 1024 || createHash("sha256").update(data).digest("hex") !== digest) {
      throw new CodingError("Missing or corrupt coding proof evidence");
    }
  }
  return { policyDigest, grantRef: policy.grantRef };
}

type Owner = { assignment: CodingAssignment; member: CodingMember; dependencies: CodingAssignment[] };

async function ownersIn(tx: Tx, tasks: TaskStore, id: string) {
  const assignment = await assignmentIn(tx, id);
  const saved = await tasks.codingIn(tx, assignment.parentId);
  if (!saved || saved.parent.stopped || saved.parent.seeded !== saved.parent.assignments.length) throw new CodingError("Inactive coding proof owner");
  const { parent, conversationId } = saved;
  if (new Set(parent.acceptedEvidence).size !== parent.acceptedEvidence.length) throw new CodingError("Duplicate coding proof reference");
  const owners = new Map<string, Owner>(), visiting = new Set<string>();
  async function visit(current: CodingAssignment): Promise<Owner> {
    const member = parent.assignments.find(item => item.id === current.id);
    const task = current.route.type === "current" ? await tx.task(piTaskId(current.route.taskId)) : undefined;
    if (!member || visiting.has(current.id) || current.parentId !== parent.objectiveId || current.revision !== parent.revision ||
        current.incomplete || current.desired !== "inspect" || !task || task.abortRequested || task.state.status === "terminal" ||
        task.state.status === "completing" || task.kind !== codingKind || task.version !== codingSupervisorVersion ||
        task.conversationId !== conversationId || !task.background || task.owner !== undefined ||
        codingDigest(task.input) !== codingDigest({ assignmentId: current.id, supervisorGeneration: current.supervisorGeneration })) {
      throw new CodingError("Invalid coding proof owner or dependency");
    }
    checkLedger(parent, current);
    visiting.add(current.id);
    const dependencies = [];
    for (const edge of member.spec.prerequisites) {
      const source = parent.assignments.find(item => item.spec.slot === edge.producer);
      if (!source || source.spec.predicate !== edge.predicate || source.spec.subject !== edge.subject || edge.revision !== parent.revision) {
        throw new CodingError("Unbound coding proof prerequisite");
      }
      const owner = owners.get(source.id) ?? await visit(await assignmentIn(tx, source.id));
      dependencies.push(owner.assignment);
    }
    visiting.delete(current.id);
    const owner = { assignment: current, member, dependencies };
    owners.set(current.id, owner);
    return owner;
  }
  await visit(assignment);
  return { parent, assignment, owners };
}

export class CodingProofs {
  constructor(private readonly tasks: TaskStore, private readonly authority: CodingAuthority, private readonly trust: ProofTrust) {}

  private async checkedIn(tx: Tx, id: string, candidate?: CodingProof) {
    this.authority.requireSupervisor(this.tasks);
    const { parent, assignment, owners } = await ownersIn(tx, this.tasks, id);
    this.authority.requireSupervisor(this.tasks);
    const now = this.authority.now();
    const intakeDigest = parent.intake?.at(-1)?.digest;
    const verified: { proof: CodingProof; policyDigest: string; grantRef: string }[] = [];
    let policyDigest: string | undefined;
    for (const owner of owners.values()) {
      const { assignment: current, member, dependencies } = owner;
      const latest = current.proofs?.at(-1);
      const incoming = current.id === id ? candidate : undefined;
      const proof = incoming ?? latest?.proof;
      if (!proof || (current.id !== id && proof.verdict !== "pass")) throw new CodingError("Missing current coding proof");
      if (proof.assignmentId !== current.id || proof.parentId !== parent.objectiveId || proof.revision !== parent.revision ||
          proof.activation !== parent.activation || proof.writerGeneration !== current.writerGeneration || proof.predicate !== member.spec.predicate ||
          proof.subject !== member.spec.subject || ((parent.intake || member.spec.role === "review") && !proof.git) ||
          proof.verifier === current.id || proof.verifier === parent.cause.principal || member.spec.producers.some(item => item.id === proof.verifier) ||
          proof.prerequisiteResultIds.length !== dependencies.length || dependencies.some((source, index) => source.proofRefs.at(-1) !== proof.prerequisiteResultIds[index])) {
        throw new CodingError("Stale or mismatched coding proof subject");
      }
      const installed = verify(this.trust, proof, now);
      if (installed.grantRef === parent.grantRef.trim()) throw new CodingError("The writer cannot grant its own verification");
      if (!candidate) verified.push({ proof: parseCoding("proof", JSON.parse(JSON.stringify(proof))), ...installed });
      if (current.id === id) policyDigest = installed.policyDigest;
      if (!latest) continue;
      if (now < latest.recordedAt || proof.finishedAt < latest.proof.finishedAt || proof.sequence < latest.proof.sequence) {
        throw new CodingError("Superseded coding proof");
      }
      if (proof.sequence === latest.proof.sequence && (codingDigest(proof) !== codingDigest(latest.proof) ||
          latest.policyDigest !== installed.policyDigest || latest.intakeDigest !== intakeDigest)) throw new CodingError("Replaced coding proof or policy");
    }
    if (!policyDigest) throw new CodingError("Missing coding proof policy");
    return { parent, assignment, policyDigest, now, intakeDigest, verified };
  }

  async record(input: CodingProof, consumePass?: (tx: Tx, result: CodingVerifiedResult) => Promise<void>) {
    const proof = parseCoding("proof", structuredClone(input));
    checkExecution(proof);
    const result = await this.tasks.session.commit(async tx => {
      const pass = await this.#recordIn(tx, proof);
      if (!pass) return;
      await consumePass?.(tx, pass);
      return pass;
    }, BACKGROUND_CONTEXT);
    if (!result) this.tasks.session.resume();
    return result;
  }

  async #recordIn(tx: Tx, proof: CodingProof) {
    const { parent, assignment, policyDigest, now, intakeDigest } = await this.checkedIn(tx, proof.assignmentId, proof);
    const history = assignment.proofs ?? [];
    const latest = history.at(-1);
    if (latest?.proof.sequence === proof.sequence) return verifiedResult(latest);
    if (history.length >= 32 || assignment.proofRefs.length !== history.length) throw new CodingError("Coding proof ledger unavailable or full");
    const finding = proof.verdict === "pass" ? undefined : findingId(proof);
    const notify = finding !== undefined && !history.some(item => item.notifiedFindingId === finding);
    const record: CodingProofRecord = { proof, policyDigest, recordedAt: now, ...(intakeDigest ? { intakeDigest } : {}),
      ...(notify ? { notifiedFindingId: finding } : {}) };
    const id = resultId(record);
    if (parent.acceptedEvidence.includes(id) || Buffer.byteLength(JSON.stringify([...history, record])) > factBytes) {
      throw new CodingError("Conflicting or oversized coding proof ledger");
    }
    if (proof.verdict === "pass") parseCoding("parent", { ...parent, acceptedEvidence: [...parent.acceptedEvidence, id] });
    parseCoding("assignment", { ...assignment, proofRefs: [...assignment.proofRefs, id], proofs: [...history, record] });
    if (assignment.proofs) assignment.proofs.push(record);
    else assignment.proofs = [record];
    assignment.proofRefs.push(id);
    if (proof.verdict === "pass") parent.acceptedEvidence.push(id);
    if (notify) {
      markChanged(assignment);
      await signalCodingChangeIn(tx, assignment);
    }
    return verifiedResult(record);
  }

  async latestPassIn(tx: Tx, assignmentId: string): Promise<CodingVerifiedResult | undefined> {
    this.authority.requireSupervisor(this.tasks);
    const assignment = await assignmentIn(tx, assignmentId);
    if (!assignment.proofs) return;
    await this.checkedIn(tx, assignmentId);
    const latest = assignment.proofs.at(-1);
    return latest && verifiedResult(latest);
  }

  async authorizationIn(tx: Tx, assignmentId: string, result: CodingVerifiedResult) {
    const { assignment, verified } = await this.checkedIn(tx, assignmentId);
    const latest = assignment.proofs?.at(-1);
    if (!latest || latest.proof.verdict !== "pass" || resultId(latest) !== result.resultId || latest.proof.artifactDigest !== result.artifactDigest) {
      throw new CodingError("Unverified coding result");
    }
    const current = () => {
      try {
        this.authority.requireSupervisor(this.tasks);
        const now = this.authority.now();
        return verified.every(item => verify(this.trust, item.proof, now).policyDigest === item.policyDigest);
      } catch (error) {
        if (error instanceof CodingError) return false;
        throw error;
      }
    };
    const verifierGrants = verified.map(item => item.grantRef);
    return { proof: parseCoding("proof", JSON.parse(JSON.stringify(latest.proof))), verifierGrants, current };
  }
}

function verifiedResult(record: CodingProofRecord): CodingVerifiedResult | undefined {
  if (record.proof.verdict === "pass") return { resultId: resultId(record), artifactDigest: record.proof.artifactDigest };
  return undefined;
}
