import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { CommitOptions, TaskId, Tx } from "@earendil-works/pi-durable";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingCheckpoint } from "../generated/CodingCheckpoint.js";
import type { CodingOperation } from "../generated/CodingOperation.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingPublication } from "../generated/CodingPublication.js";
import type { CodingPublicationGrant } from "../generated/CodingPublicationGrant.js";
import type { CodingPublicationReceipt } from "../generated/CodingPublicationReceipt.js";
import type { TaskStore } from "../tasks.js";
import type { CodingAuthority } from "./authority.js";
import { markChanged, signalCodingChangeIn } from "./facts.js";
import { holdsLeadClaims, leadIn } from "./matching.js";
import type { CodingProofs } from "./proofs.js";
import { confirmsPublication, publicationBound, publicationOperation, validPublication, validPublisher } from "./publication.js";
import { codingDigest, CodingError, codingOpen, codingOperations, parseCoding, retainOperationIn } from "./records.js";
import { receiverReply } from "./receiver.js";
import { verifiedWriterKeys } from "./writer-exit.js";

export type PublicationReview = {
  pullNumber: number; head: string; base: string; approvalDigest: string;
  checks: readonly { name: string; steps: number; passed: boolean; runDigest: string }[];
};
export type PublisherView = {
  grant: CodingPublicationGrant; head: string; base: string; branchWritable: boolean;
  pull: { type: "absent" } | { type: "open"; review: PublicationReview };
};
export type PublicationChallenge = {
  key: string; nonce: string; grantDigest: string; subjectDigest: string; expiresAt: number;
};
export type PublisherAccess = {
  tasks: TaskStore; authority: CodingAuthority; closed: AbortSignal;
  proofs: CodingProofs;
  current(key: string): PublisherView | undefined;
  prepare(key: string, grant: CodingPublicationGrant, signal: AbortSignal): Promise<PublicationChallenge | undefined>;
  apply(take: () => PublicationChallenge | undefined, signal: AbortSignal): Promise<void>;
  inspect(key: string, challengeDigest: string, signal: AbortSignal): Promise<CodingPublicationReceipt | undefined>;
};

type Runtime = {
  readonly taskId: TaskId<null>; readonly signal: AbortSignal;
  now(): number;
  commit(change: (tx: Tx) => Promise<undefined>, context: Context, options?: CommitOptions): Promise<void>;
};
type Snapshot = { tasks: TaskStore; parent: CodingParent; assignment: CodingAssignment; observed: string };
type Read = (tx: Tx) => Promise<Snapshot | undefined>;
type Settlement = (tx: Tx) => Promise<void>;
const maxWait = 15_000;
const digest = /^[0-9a-f]{64}$/u;

function matches(view: PublisherView, subject: CodingPublication) {
  const { action, base, head } = subject;
  if (view.base !== base) return false;
  switch (action.type) {
    case "push": return view.branchWritable && view.head === action.expectedHead;
    case "openPull": return view.head === head && view.pull.type === "absent";
    case "mergePull": {
      if (view.head !== head || view.pull.type !== "open") return false;
      const review = view.pull.review;
      return review.pullNumber === action.pullNumber && review.head === head && review.base === base &&
        review.approvalDigest === action.approvalDigest && codingDigest(review.checks) === action.checksDigest &&
        review.checks.length > 0 && review.checks.length <= 128 && review.checks.every(check => check.passed &&
          check.name.trim() && Number.isSafeInteger(check.steps) && check.steps > 0 && digest.test(check.runDigest));
    }
    default: action satisfies never; return false;
  }
}

async function allowedIn(tx: Tx, access: PublisherAccess, subject: CodingPublication) {
  const { tasks, authority, proofs } = access;
  authority.requireSupervisor(tasks);
  const open = parseCoding("open", await tx.doc(codingOpen));
  if (open.admissionsDisabled) throw new CodingError("Coding publication grants are disabled");
  const lead = await leadIn(tx, tasks, open, subject.assignmentId);
  const { parent, assignment, member, intake } = lead;
  const { root, pull } = intake;
  if (!lead.available || !holdsLeadClaims(lead) || !validPublication(subject) || root.intent !== "repair" || root.state !== "open" ||
      parent.objectiveId !== subject.parentId || parent.activation !== subject.activation || parent.revision !== subject.revision ||
      parent.fingerprint !== subject.fingerprint || assignment.writerGeneration !== subject.writerGeneration ||
      assignment.activeAttemptRefs.length || assignment.drainingAttemptRefs.length || assignment.decisionRefs.length ||
      assignment.decisions?.some(d => d.answer && d.answer.delivery.type !== "resolved") || member.spec.subject !== subject.head ||
      root.forge !== subject.forge || root.branch !== subject.branch || root.baseRef !== subject.baseRef ||
      root.headRepositoryId !== subject.headRepositoryId || root.baseRepositoryId !== subject.baseRepositoryId ||
      (subject.action.type === "mergePull" && subject.action.pullNumber !== pull) || (subject.action.type === "openPull" && pull !== undefined)) return;
  const operation = publicationOperation(parent, subject);
  const records = [];
  for (const key of assignment.operationKeys) records.push(parseCoding("operation", await codingOperations.valueIn(tx, key)));
  const writers = verifiedWriterKeys(parent, assignment, records);
  for (const sibling of records) {
    if (sibling.key === operation.key || writers.has(sibling.key)) continue;
    if (!sibling.ordinals.length || sibling.ordinals.some(d => d.disposition !== "observed" || !d.verificationRefs.length)) return;
  }
  const { proof, current, verifierGrants } = await proofs.authorizationIn(tx, subject.assignmentId, subject.result);
  const view = access.current(operation.key);
  if (!view || !matches(view, subject) || proof.git?.base !== subject.base || proof.git.head !== subject.head ||
      view.grant.publisher === proof.writer || view.grant.publisher === proof.verifier) return;
  const grant = parseCoding("publication_grant", structuredClone(view.grant));
  const now = authority.now(), deadline = Math.min(grant.expiresAt, member.spec.deadline ?? grant.expiresAt);
  if (access.closed.aborted || deadline <= now || verifierGrants.includes(grant.grantRef) || !validPublisher(grant, subject, parent, now)) return;
  const watched = new Set([parent.objectiveId, ...parent.assignments.map(item => item.id), ...assignment.claimKeys,
    ...assignment.operationKeys, ...(parent.intake ?? []).map(item => item.key)]);
  return { operation, assignment, grant, deadline, watched, proofCurrent: current };
}

export async function stagePublication(access: PublisherAccess, input: CodingPublication) {
  const subject = parseCoding("publication", structuredClone(input));
  const key = await access.tasks.session.commit(async tx => {
    const allowed = await allowedIn(tx, access, subject);
    if (!allowed) throw new CodingError("Publication requires a current proof and a separate grant");
    const { operation, assignment } = allowed;
    const saved = await codingOperations.valueIn(tx, operation.key);
    if (saved) {
      if (!assignment.operationKeys.includes(operation.key) || codingDigest({ ...saved, ordinals: [] }) !== codingDigest(operation)) {
        throw new CodingError("Conflicting publication");
      }
      if (saved.ordinals.length) return operation.key;
    } else await retainOperationIn(tx, access.tasks, operation);
    markChanged(assignment);
    await signalCodingChangeIn(tx, assignment);
    return operation.key;
  }, BACKGROUND_CONTEXT, { persistence: { kind: "immediate" } });
  access.tasks.session.resume();
  return key;
}

export async function nextPublicationIn(tx: Tx, assignment: CodingAssignment, access: PublisherAccess | undefined) {
  if (!access || access.closed.aborted) return;
  for (const key of assignment.operationKeys) {
    const operation = await codingOperations.valueIn(tx, key);
    if (operation?.publication && !operation.ordinals[0]?.publisher?.receipt) return key;
  }
}

async function approvedIn(tx: Tx, access: PublisherAccess, operation: CodingOperation) {
  const { publication } = operation;
  if (!publication) return;
  try {
    const plan = await allowedIn(tx, access, publication);
    if (plan && codingDigest(plan.operation) === codingDigest({ ...operation, ordinals: [] })) return plan;
  } catch (error) {
    if (!(error instanceof CodingError)) throw error;
  }
}

async function dispatch(runtime: Runtime, context: Context, access: PublisherAccess, operation: CodingOperation,
  read: Read, observed: string, signal: AbortSignal) {
  const { key, publication } = operation;
  if (!publication || operation.ordinals.length) return;
  let plan: Awaited<ReturnType<typeof approvedIn>>;
  await runtime.commit(async tx => {
    if ((await read(tx))?.observed === observed) plan = await approvedIn(tx, access, operation);
  }, context);
  if (!plan || signal.aborted) return;
  const { grant, deadline, watched, proofCurrent } = plan, start = runtime.now();
  const challenge = structuredClone(await receiverReply(signal, () => access.prepare(key, structuredClone(grant), signal)));
  if (!challenge || challenge.key !== key || challenge.subjectDigest !== operation.payloadDigest ||
      challenge.grantDigest !== codingDigest(grant) || !digest.test(challenge.nonce) || !Number.isSafeInteger(challenge.expiresAt) ||
      challenge.expiresAt > Math.min(start + maxWait, deadline)) return;
  const { expiresAt } = challenge, challengeDigest = codingDigest(challenge);
  const valid = () => {
    const current = access.current(key), now = runtime.now();
    return !signal.aborted && start <= now && now < expiresAt && current && proofCurrent() && isDeepStrictEqual(current.grant, grant) && matches(current, publication);
  };
  let claimed: string | undefined;
  await runtime.commit(async tx => {
    if ((await read(tx))?.observed !== observed) return;
    const saved = parseCoding("operation", await codingOperations.valueIn(tx, key));
    const confirmed = await approvedIn(tx, access, saved);
    if (!confirmed || !isDeepStrictEqual(confirmed.grant, grant) || saved.ordinals.length || !valid()) return;
    const now = runtime.now();
    saved.ordinals.push({ ordinal: 1, dispatchId: codingDigest([key, grant, expiresAt, challengeDigest]),
      epoch: grant.epoch, writerGeneration: publication.writerGeneration, challengeDigest, attempt: grant.channelId,
      disposition: "attempting", createdAt: now, updatedAt: now, receiptRefs: [], verificationRefs: [], publisher: { grant, expiresAt } });
    parseCoding("operation", saved);
    markChanged(confirmed.assignment);
    claimed = (await read(tx))?.observed;
  }, context, { persistence: { kind: "immediate" } });
  if (!claimed) return;
  let live = true;
  const observer = access.tasks.session.observeCommits({ advance({ changes }) {
    for (const change of changes) {
      if (change.type === "task" && change.value.id === runtime.taskId) live = false;
      if (change.type === "document" && (change.record.kind === codingOpen.definition.kind ||
          (change.record.key && watched.has(change.record.key)))) live = false;
    }
  }, end() { live = false; } });
  try {
    await runtime.commit(async tx => {
      const snapshot = await read(tx);
      if (!snapshot || snapshot.observed !== claimed || !(await approvedIn(tx, access, operation))) live = false;
    }, context);
    if (live && valid()) await receiverReply(signal, () => access.apply(() => {
      if (!live || !valid()) return;
      live = false;
      return challenge;
    }, signal));
  } finally {
    live = false;
    observer.detach();
  }
  return challengeDigest;
}

export async function actPublication(runtime: Runtime, context: Context, checkpoint: Extract<CodingCheckpoint, { phase: "act" }>,
  access: PublisherAccess | undefined, read: Read, operation: CodingOperation): Promise<Settlement | undefined> {
  if (!access || access.closed.aborted) return;
  access.authority.requireSupervisor(access.tasks);
  const signal = AbortSignal.any([access.closed, runtime.signal, AbortSignal.timeout(maxWait)]);
  const { key, observed } = checkpoint;
  if (operation.key !== key || operation.ordinals[0]?.publisher?.receipt) return;
  let bound = false;
  await runtime.commit(async tx => {
    const snapshot = await read(tx);
    if (!snapshot || snapshot.tasks !== access.tasks || !snapshot.assignment.operationKeys.includes(key)) return;
    const saved = parseCoding("operation", await codingOperations.valueIn(tx, key));
    bound = codingDigest(operation) === codingDigest(saved) && publicationBound(operation, snapshot.parent);
  }, context);
  if (!bound || signal.aborted) return;
  const challengeDigest = operation.ordinals[0]?.challengeDigest ?? await dispatch(runtime, context, access, operation, read, observed, signal);
  if (!challengeDigest) return;
  const receipt = await receiverReply(signal, async () => {
    const evidence = await access.inspect(key, challengeDigest, signal);
    return evidence && parseCoding("publication_receipt", structuredClone(evidence));
  });
  const now = runtime.now();
  return async tx => {
    const saved = parseCoding("operation", await codingOperations.valueIn(tx, key));
    const { publication, ordinals } = saved, claim = ordinals[0];
    if (!publication || !claim?.publisher || claim.publisher.receipt || claim.challengeDigest !== challengeDigest) return;
    claim.updatedAt = Math.max(now, claim.updatedAt);
    claim.disposition = "unknown";
    if (!receipt || signal.aborted || !confirmsPublication(publication, claim, receipt, now)) return;
    claim.publisher.receipt = receipt;
    claim.disposition = "observed";
    claim.receiptRefs = [codingDigest(receipt)];
    claim.verificationRefs = [receipt.evidenceDigest];
    parseCoding("operation", saved);
  };
}
