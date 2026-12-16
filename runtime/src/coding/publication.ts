import type { CodingDispatch } from "../generated/CodingDispatch.js";
import type { CodingOperation } from "../generated/CodingOperation.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingPublication } from "../generated/CodingPublication.js";
import type { CodingPublicationGrant } from "../generated/CodingPublicationGrant.js";
import type { CodingPublicationReceipt } from "../generated/CodingPublicationReceipt.js";
import { codingDigest, operationKey } from "./records.js";

const gitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const bootId = /^(?!00000000-0000-0000-0000-000000000000)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

export function publicationOperation(parent: CodingParent, subject: CodingPublication): CodingOperation {
  const { forge, headRepositoryId, branch, baseRepositoryId, baseRef, action, assignmentId } = subject;
  const identity = { coordinator: parent.cause.coordinator, assignmentId, cause: codingDigest(parent.cause),
    slot: action.type, target: codingDigest([forge, headRepositoryId, branch, baseRepositoryId, baseRef]) };
  return { ...identity, key: operationKey(identity), version: 1, payloadDigest: codingDigest(subject), publication: subject,
    preconditionsDigest: codingDigest([subject.fingerprint, subject.result, subject.head, subject.base]), ordinals: [] };
}

export function validPublication(subject: CodingPublication) {
  const { head, base, action } = subject;
  if (!(subject.revision && subject.activation && subject.writerGeneration && gitId.test(head) && gitId.test(base)) ||
      head.length !== base.length || (subject.headRepositoryId === subject.baseRepositoryId && subject.branch === subject.baseRef)) return false;
  switch (action.type) {
    case "push": return gitId.test(action.expectedHead) && action.expectedHead.length === head.length && action.expectedHead !== head;
    case "openPull": return true;
    case "mergePull": return action.pullNumber > 0;
    default: action satisfies never; return false;
  }
}

export function validPublisher(grant: CodingPublicationGrant, subject: CodingPublication, parent: CodingParent, now: number) {
  return grant.subjectDigest === codingDigest(subject) && grant.publisher === grant.publisher.trim() && grant.publisher !== parent.cause.principal &&
    grant.grantRef === grant.grantRef.trim() && grant.grantRef !== parent.grantRef.trim() &&
    grant.budgetRef === parent.budgetRef && bootId.test(grant.receiverBoot) && bootId.test(grant.channelId) &&
    grant.observedAt <= now && now < grant.expiresAt && grant.expiresAt - grant.observedAt <= 60_000;
}

export function confirmsPublication(subject: CodingPublication, dispatch: CodingDispatch, receipt: CodingPublicationReceipt, now: number) {
  const { action } = subject, { outcome } = receipt;
  if (receipt.challengeDigest !== dispatch.challengeDigest || receipt.subjectDigest !== codingDigest(subject) ||
      receipt.observedAt < dispatch.createdAt || receipt.observedAt > now || receipt.head !== subject.head || receipt.base !== subject.base) return false;
  switch (action.type) {
    case "push": return outcome.type === "pushed";
    case "openPull": return outcome.type === "opened" && outcome.pullNumber > 0 && outcome.bodyDigest === action.bodyDigest;
    case "mergePull": return outcome.type === "merged" && outcome.pullNumber === action.pullNumber && gitId.test(outcome.integratedRevision) &&
      outcome.integratedRevision.length === subject.base.length && outcome.integratedRevision !== subject.base &&
      outcome.artifactDigest === subject.result.artifactDigest;
    default: action satisfies never; return false;
  }
}

export function publicationBound(operation: CodingOperation, parent: CodingParent): boolean {
  const { publication, ordinals, key } = operation;
  if (!publication || !validPublication(publication) || publication.parentId !== parent.objectiveId || publication.fingerprint !== parent.fingerprint ||
      publication.revision > parent.revision || publication.activation > parent.activation ||
      codingDigest({ ...operation, ordinals: [] }) !== codingDigest(publicationOperation(parent, publication))) return false;
  const [dispatch] = ordinals;
  if (!dispatch) return true;
  const { publisher, createdAt, updatedAt, disposition, challengeDigest, dispatchId } = dispatch;
  if (!publisher || ordinals.length !== 1 || dispatch.counter || dispatch.ordinal !== 1 || !/^[a-f0-9]{64}$/u.test(challengeDigest) ||
      !validPublisher(publisher.grant, publication, parent, createdAt) || dispatch.writerGeneration !== publication.writerGeneration ||
      publisher.expiresAt <= createdAt || publisher.expiresAt > publisher.grant.expiresAt || dispatch.epoch !== publisher.grant.epoch ||
      dispatch.attempt !== publisher.grant.channelId || dispatchId !== codingDigest([key, publisher.grant, publisher.expiresAt, challengeDigest])) return false;
  const { receipt } = publisher;
  if (!receipt) return (disposition === "attempting" || disposition === "unknown") && !dispatch.receiptRefs.length && !dispatch.verificationRefs.length;
  return disposition === "observed" && confirmsPublication(publication, dispatch, receipt, updatedAt) &&
    codingDigest(dispatch.receiptRefs) === codingDigest([codingDigest(receipt)]) &&
    codingDigest(dispatch.verificationRefs) === codingDigest([receipt.evidenceDigest]);
}
