import type { Tx } from "@earendil-works/pi-durable";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingMember } from "../generated/CodingMember.js";
import type { CodingOpen } from "../generated/CodingOpen.js";
import type { CodingOperation } from "../generated/CodingOperation.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingRoute } from "../generated/CodingRoute.js";
import type { EffectAction } from "../generated/EffectAction.js";
import type { EffectProof } from "../generated/EffectProof.js";
import type { EffectTarget } from "../generated/EffectTarget.js";
import type { ProcessEvidence } from "../generated/ProcessEvidence.js";
import { checkIntake, claimLink, leadIndex } from "./changes.js";
import type { CounterAccess, CounterGrant } from "./counter.js";
import type { QuotaObserver } from "./metering.js";
import type { QuotaRequest } from "./quota.js";
import { codingClaims, codingDigest, CodingError, operationKey, parseCoding } from "./records.js";

export type WriterAction = Exclude<EffectAction, "counter">;

declare const payloadDigest: unique symbol;
type WriterPayloadDigest = string & { readonly [payloadDigest]: true };

export function writerPayloadDigest(value: string): WriterPayloadDigest {
  if (!digest.test(value)) throw new CodingError("Invalid writer payload digest");
  return value as WriterPayloadDigest;
}

export type WriterOffer = Omit<CounterGrant, "payloadDigest"> & Readonly<{
  cause: string; destination: string; isolation: string; checkout: string; launchId: string; sessionId?: string;
  pickup?: { manifestDigest: string; bindingDigest: string };
  quota: Pick<QuotaRequest, "pool" | "grant">;
  place_link: WriterPayloadDigest; start_pi: WriterPayloadDigest; pi_prompt: WriterPayloadDigest;
}> & ({ readonly pi_steer?: WriterPayloadDigest; readonly pi_follow_up?: never } | { readonly pi_follow_up?: WriterPayloadDigest; readonly pi_steer?: never });

export type WriterAccess = CounterAccess & { readonly grant: undefined; readonly writer: WriterPolicy; readonly meter?: QuotaObserver };

export class WriterPolicy {
  readonly offer: WriterOffer;
  readonly #route: string;
  #preparationKey: string | undefined;

  constructor(route: CodingRoute, offer: WriterOffer, private readonly approved: (action: WriterAction) => EffectTarget | undefined,
    private readonly capacity: () => Pick<QuotaRequest, "observation" | "contenders"> | undefined) {
    const pool = Object.freeze({ ...offer.quota.pool }), grant = Object.freeze({ ...offer.quota.grant });
    this.offer = Object.freeze({ ...offer, ...(offer.pickup && { pickup: Object.freeze({ ...offer.pickup }) }), quota: Object.freeze({ pool, grant }) });
    this.#route = codingDigest(route);
  }

  currentQuota(): QuotaRequest | undefined {
    const { quota, assignmentId, launchId, grantRef, budgetRef, expiresAt } = this.offer;
    const { grant } = quota;
    if (grant.assignmentId !== assignmentId || grant.attempt !== launchId || grant.grantRef !== grantRef ||
        grant.budgetRef !== budgetRef || grant.expiresAt > expiresAt) return;
    const current = this.capacity();
    if (current) return { ...quota, observation: current.observation, contenders: current.contenders };
  }

  allows(target: EffectTarget): boolean {
    if (target.action === "counter" || this.#route !== codingDigest(target.route)) return false;
    const grant = this.approved(target.action);
    return !!grant && codingDigest(grant) === codingDigest(target);
  }

  armPreparation(key: string) { this.#preparationKey = key; }
  consumePreparation(key: string) {
    if (this.#preparationKey !== key) return false;
    this.#preparationKey = undefined;
    return true;
  }
}

const required = ["place_link", "start_pi", "pi_prompt"] as const;
export const uuid = /^(?!00000000-0000-0000-0000-000000000000)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
export const digest = /^[0-9a-f]{64}$/u;

export function writerActions(offer: WriterOffer): WriterAction[] {
  if (offer.pi_steer !== undefined) return [...required, "pi_steer"];
  if (offer.pi_follow_up !== undefined) return [...required, "pi_follow_up"];
  return [...required];
}

function writerSubject(checkout: string, pickup?: WriterOffer["pickup"]) {
  return pickup ? codingDigest(["agent.coding.pickup", 1, checkout, pickup.bindingDigest, pickup.manifestDigest]) : checkout;
}

export function currentWriterRecords(assignment: CodingAssignment, records: CodingOperation[]) {
  const { transfer } = assignment;
  return transfer?.type === "transferred" ? records.slice(transfer.seal.operationCount) : records;
}

export function writerTargets(route: CodingRoute, offer: WriterOffer): EffectTarget[] {
  const { host_id, profile, endpoint, coordinator_id: coordinator } = route;
  const target = writerSubject(offer.checkout, offer.pickup);
  return writerActions(offer).map(action => {
    const payload = offer[action];
    if (!payload || !digest.test(payload)) throw new CodingError("Invalid writer payload digest");
    const key = operationKey({ coordinator, assignmentId: offer.assignmentId, cause: offer.cause, slot: writerSlot(action), target });
    const grant = codingDigest(["agent.coding.writer", 1, offer, action, host_id, profile, endpoint]);
    return { route, action, assignment_id: offer.assignmentId, writer_generation: offer.writerGeneration, attempt_id: offer.launchId,
      key, ordinal: 1, grant_digest: grant, payload_digest: payload, target_digest: target,
      preconditions_digest: codingDigest([offer.fingerprint, offer.grantRef, offer.budgetRef, grant]), expected_revision: offer.revision };
  });
}

export function writerSlot(action: WriterAction) {
  return action === "pi_steer" || action === "pi_follow_up" ? "pi_correction" : action;
}

export function writerOperation(operation: CodingOperation, parent: CodingParent | undefined) {
  return operation.ordinals.some(dispatch => dispatch.effect) ||
    (!!parent?.intake && (operation.slot === "pi_correction" || required.some(slot => slot === operation.slot)));
}

export async function admittedWriterIn(tx: Tx, offer: WriterOffer, parent: CodingParent, assignment: CodingAssignment,
  member: CodingMember, open: CodingOpen) {
  const { transfer } = assignment;
  if (transfer) {
    if (transfer.type !== "transferred" || !offer.pickup || transfer.pickup.manifestDigest !== offer.pickup.manifestDigest ||
        transfer.plan.successor.attemptId !== offer.launchId || transfer.plan.successor.bindingDigest !== offer.pickup.bindingDigest ||
        assignment.changeCount !== 2 || assignment.priorAttemptRefs.length !== 1) return false;
  } else if (offer.pickup || assignment.priorAttemptRefs.length || assignment.changeCount) return false;
  const [ref] = parent.intake ?? [];
  const leads = open.leads?.filter(item => item.id === assignment.id);
  if (!ref || parent.intake?.length !== 1 || parent.mode !== "codingOnly" || parent.isolation !== offer.isolation ||
      parent.destination !== offer.destination || codingDigest(parent.cause) !== offer.cause || parent.controls?.length ||
      !leads || leads.length !== 1 || codingDigest(leads[0]) !== codingDigest(leadIndex(member, parent.fingerprint)) ||
      assignment.decisions?.length || assignment.facts.length !== 1 || assignment.factRev !== 1 + (assignment.changeCount ?? 0) || assignment.cursors.some(cursor => cursor.through !== assignment.facts.filter(fact =>
        codingDigest(fact.producer) === codingDigest(cursor.producer)).length)) return false;
  const link = claimLink(ref.key, parseCoding("claim", await codingClaims.valueIn(tx, ref.key)));
  const { root } = checkIntake(parent, assignment, [link]);
  return root.intent === "repair" && root.state === "open" && member.spec.scopes.filter(scope => scope.type === "checkout").length === 1 &&
    member.spec.scopes.some(scope => scope.type === "checkout" && codingDigest(scope) === offer.checkout);
}

function rexId(id: string, kind: string) {
  return id.startsWith(kind + ":") && uuid.test(id.slice(kind.length + 1));
}

function processBirth(process: ProcessEvidence) {
  return uuid.test(process.boot_id) && process.pid > 0 && process.start_ticks > 0;
}

function proofMatches(target: EffectTarget, proof: EffectProof, previous: EffectProof | undefined) {
  const { action, route, attempt_id } = target;
  switch (proof.type) {
    case "placed":
      return action === "place_link" && proof.launch_id === attempt_id && uuid.test(proof.incarnation) &&
        proof.host_id === route.host_id && proof.instance_id === route.endpoint.instance_id &&
        rexId(proof.session_id, "session") && rexId(proof.window_id, "window") && rexId(proof.block_id, "block") &&
        proof.revision > 0 && digest.test(proof.binding_digest) && processBirth(proof.server) && processBirth(proof.link) &&
        proof.server.boot_id === proof.link.boot_id && proof.server.pid !== proof.link.pid;
    case "started":
      return action === "start_pi" && previous?.type === "placed" && proof.launch_id === attempt_id && proof.incarnation === previous.incarnation &&
        uuid.test(proof.session_id) && digest.test(proof.session_file_digest) && digest.test(proof.containment_digest) && processBirth(proof.child) &&
        proof.child.boot_id === previous.link.boot_id && proof.child.pid !== previous.link.pid && proof.child.pid !== previous.server.pid;
    case "input":
      return proof.incarnation === previous?.incarnation && proof.session_id === previous.session_id &&
        (action === "pi_prompt" ? previous.type === "started" && proof.disposition === "started" :
          (action === "pi_steer" || action === "pi_follow_up") && previous.type === "input" && previous.disposition === "started" && proof.disposition === "queued");
    default: proof satisfies never; return false;
  }
}

export function writerHistoryMatches(history: CodingOperation[], parent: CodingParent, assignment?: CodingAssignment): boolean {
  const transfer = assignment?.transfer;
  const pickup = transfer?.type === "transferred" ? transfer.pickup : undefined;
  const first = history[0]?.ordinals[0]?.effect;
  const checkout = parent.assignments[0]?.spec.scopes.find(scope => scope.type === "checkout");
  if (!parent.intake || !checkout || history.length > 4) return false;
  const subject = writerSubject(codingDigest(checkout), pickup && { manifestDigest: pickup.manifestDigest, bindingDigest: pickup.successor.bindingDigest });
  let previous: EffectProof | undefined;
  const receipts = new Set<string>(), grants = new Set<string>(), challenges = new Set<string>();
  for (const [index, operation] of history.entries()) {
    if (operation.slot !== (required[index] ?? "pi_correction") || operation.cause !== codingDigest(parent.cause) ||
        operation.target !== subject || operation.assignmentId !== parent.assignments[0]?.id) return false;
    const dispatch = operation.ordinals[0];
    if (!dispatch) return index === history.length - 1;
    const effect = dispatch.effect;
    if (!effect || !first || dispatch.counter || operation.ordinals.length !== 1) return false;
    const { target, proof } = effect;
    if (pickup && (target.attempt_id !== pickup.successor.attemptId || target.route.host_id !== pickup.successor.hostId ||
        target.writer_generation !== assignment?.writerGeneration)) return false;
    if (target.action === "counter" || writerSlot(target.action) !== operation.slot || target.attempt_id !== first.target.attempt_id ||
        target.expected_revision > parent.revision || effect.activation > parent.activation ||
        target.expected_revision !== first.target.expected_revision || target.writer_generation !== first.target.writer_generation ||
        effect.activation !== first.activation || effect.receiverBoot !== first.receiverBoot || codingDigest(target.route) !== codingDigest(first.target.route) ||
        grants.has(target.grant_digest) || challenges.has(dispatch.challengeDigest)) return false;
    grants.add(target.grant_digest);
    challenges.add(dispatch.challengeDigest);
    if (!proof) return index === history.length - 1 && (dispatch.disposition === "unknown" || dispatch.disposition === "attempting");
    const [receipt] = dispatch.receiptRefs;
    if (!receipt || receipts.has(receipt) || !proofMatches(target, proof, previous) ||
        (dispatch.disposition !== "accepted" && !(dispatch.disposition === "observed" && index === history.length - 1))) return false;
    receipts.add(receipt);
    previous = proof;
  }
  return true;
}
