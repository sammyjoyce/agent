import type { Tx } from "@earendil-works/pi-durable";
import type { CodingClaim } from "../generated/CodingClaim.js";
import type { CodingDispatch } from "../generated/CodingDispatch.js";
import type { CodingQuota } from "../generated/CodingQuota.js";
import type { CodingQuotaCharge } from "../generated/CodingQuotaCharge.js";
import type { CodingQuotaEvidence } from "../generated/CodingQuotaEvidence.js";
import type { CodingQuotaFence } from "../generated/CodingQuotaFence.js";
import type { CodingQuotaReport } from "../generated/CodingQuotaReport.js";
import type { CodingQuotaGrant } from "../generated/CodingQuotaGrant.js";
import type { CodingQuotaObservation } from "../generated/CodingQuotaObservation.js";
import type { CodingQuotaPool } from "../generated/CodingQuotaPool.js";
import { codingClaims, codingDigest, CodingError, codingOperations, documentBytes, parseCoding, quotaPrefix } from "./records.js";
import { digest, uuid } from "./writer.js";

export type QuotaRequest = {
  pool: CodingQuotaPool;
  grant: CodingQuotaGrant;
  observation: CodingQuotaObservation;
  contenders: readonly { assignmentId: string; waitingSince: number; blocker: boolean; eligible: boolean }[];
};

type Ledger = CodingClaim & { quota: CodingQuota };
type Throttle = { type: "rate_limit"; observedAt: number; evidenceRef: string; resetAt?: number };
type Reset = { cooldownRef: string; evidenceRef: string; observedAt: number } & ({ type: "provider" } | { type: "probe"; holder: string });
const backstop = 600_000;
const configured = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const label = (value: string) => typeof value === "string" && /^[a-zA-Z0-9._@:/+-]{1,128}$/u.test(value);
const instant = (value: number) => Number.isSafeInteger(value) && value >= 0;
const units = (value: number) => instant(value) && value <= 0xffff_ffff;

function validPool(pool: CodingQuotaPool) {
  return !!pool && typeof pool.pool === "string" && configured.test(pool.pool) && typeof pool.route === "string" && configured.test(pool.route) &&
    typeof pool.hard === "boolean" && units(pool.limit) && pool.limit > 0 && units(pool.agingMs) && pool.agingMs > 0;
}

export function quotaKey(pool: CodingQuotaPool): string {
  if (!validPool(pool)) throw new CodingError("Invalid coding quota policy");
  return quotaPrefix + codingDigest([pool.pool, pool.route]);
}

export function quotaAuthorized({ pool, grant, observation }: Pick<QuotaRequest, "pool" | "grant" | "observation">, now: number) {
  return validPool(pool) && !!grant && !!observation && instant(now) &&
    typeof grant.assignmentId === "string" && digest.test(grant.assignmentId) && typeof grant.attempt === "string" && uuid.test(grant.attempt) &&
    label(grant.grantRef) && label(grant.budgetRef) && label(grant.requestedModel) && label(grant.effort) && label(grant.reviewer) &&
    instant(grant.expiresAt) && grant.expiresAt > now && units(grant.reserve) && grant.reserve > 0 && grant.reserve <= pool.limit &&
    observation.pool === pool.pool && observation.route === pool.route && observation.budgetRef === grant.budgetRef &&
    observation.attempt === grant.attempt && observation.effectiveModel === grant.requestedModel &&
    typeof observation.enforced === "boolean" && (!pool.hard || observation.enforced) &&
    units(observation.available) && observation.available >= grant.reserve && instant(observation.observedAt) &&
    observation.observedAt <= now && instant(observation.expiresAt) && observation.expiresAt > now &&
    observation.expiresAt - observation.observedAt <= backstop;
}

function wins({ pool, grant, contenders }: QuotaRequest, now: number) {
  if (!Array.isArray(contenders) || contenders.length > 64) return false;
  const ids = new Set<string>();
  for (const entry of contenders) {
    if (!entry || typeof entry.assignmentId !== "string" || !digest.test(entry.assignmentId) || ids.has(entry.assignmentId) || typeof entry.blocker !== "boolean" ||
        typeof entry.eligible !== "boolean" || !instant(entry.waitingSince) || entry.waitingSince > now) return false;
    ids.add(entry.assignmentId);
  }
  const priority = (item: QuotaRequest["contenders"][number]) => Number(item.blocker || now - item.waitingSince >= pool.agingMs);
  const [first] = contenders.filter(item => item.eligible).sort((a, b) => priority(b) - priority(a) || a.waitingSince - b.waitingSince ||
    (a.assignmentId < b.assignmentId ? -1 : 1));
  return first?.assignmentId === grant.assignmentId;
}

function checksum({ key, revision, quota: { pool, charges, cooldown } }: Ledger) {
  return codingDigest([key, revision, pool, charges, cooldown]);
}

export function checkQuotaClaim(key: string, claim: CodingClaim): asserts claim is Ledger {
  const { quota } = claim;
  if (!quota || key !== claim.key || key !== quotaKey(quota.pool) || claim.gate || claim.link || claim.reservations.length ||
      !claim.revision || (!quota.charges.length && !quota.cooldown) || quota.digest !== checksum({ ...claim, quota })) {
    throw new CodingError("Inconsistent coding quota ledger");
  }
  const attempts = new Set<string>(), assignments = new Set<string>();
  for (const charge of quota.charges) {
    const { grant, observation, createdAt, deltas, state } = charge;
    if (!quotaAuthorized({ pool: quota.pool, grant, observation }, createdAt) || attempts.has(grant.attempt) || assignments.has(grant.assignmentId) ||
        (state.type === "settled" && (state.through !== deltas.length || state.total !== spend(charge) ||
         !freshEvidence(state.billing, state.settledAt) || !freshEvidence(state.fence, state.settledAt) ||
         state.billing.digest === state.fence.digest || state.billing.observerDigest === state.fence.observerDigest ||
         state.quiescentSince < createdAt ||
         state.quiescentSince > Math.min(state.billing.observedAt, state.fence.observedAt)))) {
      throw new CodingError("Invalid coding quota charge");
    }
    attempts.add(grant.attempt);
    if (state.type !== "settled") assignments.add(grant.assignmentId);
  }
  const limit = quota.cooldown;
  if (limit && (!label(limit.evidenceRef) || (limit.type === "cooling" &&
      (limit.eligibleAt !== (limit.resetAt ?? limit.observedAt + backstop) || limit.eligibleAt <= limit.observedAt ||
       (limit.probe && !uuid.test(limit.probe.holder)))))) throw new CodingError("Invalid coding cooldown");
}

export async function ledgerIn(tx: Tx, pool: CodingQuotaPool) {
  const key = quotaKey(pool), saved = await codingClaims.valueIn(tx, key);
  if (!saved) return;
  const claim = parseCoding("claim", saved);
  checkQuotaClaim(key, claim);
  return claim;
}

function hasQuota(claim: CodingClaim): claim is Ledger {
  return claim.quota !== undefined;
}

async function createIn(tx: Tx, pool: CodingQuotaPool): Promise<Ledger> {
  const key = quotaKey(pool);
  const slot = await codingClaims.insertIn(tx, key, { version: 1, key, revision: 0, reservations: [],
    quota: { pool: { ...pool }, charges: [], digest: "" } });
  const claim = slot.value;
  if (!slot.inserted || !hasQuota(claim)) throw new CodingError("Unindexed coding quota");
  return claim;
}

function save(claim: Ledger) {
  claim.revision++;
  claim.quota.digest = checksum(claim);
  parseCoding("claim", claim);
}

const spend = (charge: CodingQuotaCharge) => charge.deltas.reduce((total, delta) => total + delta, 0);

export function freshEvidence(proof: CodingQuotaEvidence, now: number) {
  return digest.test(proof.digest) && digest.test(proof.observerDigest) && instant(now) && instant(proof.observedAt) && instant(proof.expiresAt) &&
    proof.observedAt <= now && now < proof.expiresAt && proof.expiresAt - proof.observedAt <= backstop;
}

/** A transferred writer needs a second slot. Keep room for every outstanding cursor and final proof. */
function fits(charges: CodingQuotaCharge[], { grant, observation }: QuotaRequest) {
  if (charges.length >= 128) return false;
  const outstanding = 128 * 11 + 768;
  let bytes = 1024 + Buffer.byteLength(JSON.stringify({ grant, observation })) + 256 + outstanding;
  for (const charge of charges) {
    bytes += Buffer.byteLength(JSON.stringify(charge)) + 1;
    if (charge.state.type !== "settled") bytes += outstanding - Buffer.byteLength(JSON.stringify(charge.deltas));
  }
  return bytes <= documentBytes;
}

function eligible(ledger: Ledger | undefined, request: QuotaRequest, now: number, phase: "admit" | "held" | "probe") {
  const { grant, pool, observation } = request, quota = ledger?.quota;
  if (quota && codingDigest(pool) !== codingDigest(quota.pool)) return false;
  if (phase !== "probe" && quota?.cooldown && (quota.cooldown.type === "cooling" || observation.observedAt < quota.cooldown.observedAt)) return false;
  const charges = quota?.charges ?? [];
  let committed = 0;
  for (const charge of charges) {
    const spent = spend(charge);
    if (charge.state.type === "disputed" || (charge.state.type === "unknown" && !charge.observation.enforced) ||
        (charge.observation.enforced && spent > charge.grant.reserve)) return false;
    committed += charge.state.type === "settled" ? spent : Math.max(charge.grant.reserve, spent);
  }
  const own = charges.find(item => item.grant.attempt === grant.attempt || (item.grant.assignmentId === grant.assignmentId && item.state.type !== "settled"));
  if (phase !== "held" && !wins(request, now)) return false;
  if (phase === "held" || (phase === "probe" && own)) {
    return !!own && own.state.type === "reserved" && codingDigest(own.grant) === codingDigest(grant) && committed <= pool.limit &&
      observation.observedAt >= own.observation.observedAt && spend(own) < grant.reserve;
  }
  return !own && committed + grant.reserve <= pool.limit && fits(charges, request);
}

export async function quotaInspectionAtIn(tx: Tx, request: QuotaRequest, now: number): Promise<number | undefined> {
  if (!quotaAuthorized(request, now)) return;
  const { pool, grant, observation, contenders } = request;
  const ledger = (await ledgerIn(tx, pool))?.quota;
  let until = Math.min(grant.expiresAt, observation.expiresAt);
  if (ledger?.cooldown?.type === "cooling") {
    const { eligibleAt, probe } = ledger.cooldown;
    if (!probe && eligibleAt > now) until = Math.min(until, eligibleAt);
  } else if (!ledger?.charges.some(charge => charge.grant.assignmentId === grant.assignmentId && charge.state.type !== "settled") && !wins(request, now)) {
    const self = contenders.find(item => item.assignmentId === grant.assignmentId && item.eligible && !item.blocker);
    if (self && instant(self.waitingSince) && self.waitingSince <= now) {
      const aged = self.waitingSince + pool.agingMs;
      if (aged > now) until = Math.min(until, aged);
    }
  }
  return until;
}

export async function checkQuotaIn(tx: Tx, request: QuotaRequest, now: number, phase: "admit" | "held" | "probe"): Promise<boolean> {
  return quotaAuthorized(request, now) && eligible(await ledgerIn(tx, request.pool), request, now, phase);
}

export async function reserveQuotaIn(tx: Tx, request: QuotaRequest, dispatch: CodingDispatch, now: number): Promise<boolean> {
  const target = dispatch.effect?.target;
  if (!quotaAuthorized(request, now) || !target || target.action !== "place_link" || dispatch.quotaKey !== undefined ||
      dispatch.disposition !== "attempting" || dispatch.createdAt !== now || dispatch.attempt !== request.grant.attempt ||
      target.assignment_id !== request.grant.assignmentId || target.attempt_id !== dispatch.attempt) return false;
  const operation = await codingOperations.valueIn(tx, target.key);
  if (!operation || operation.key !== target.key || operation.slot !== target.action || operation.assignmentId !== target.assignment_id ||
      operation.ordinals.length || operation.preconditionsDigest !== target.preconditions_digest || operation.payloadDigest !== target.payload_digest) return false;
  const ledger = await ledgerIn(tx, request.pool);
  if (!eligible(ledger, request, now, "admit")) return false;
  const claim = ledger ?? await createIn(tx, request.pool);
  claim.quota.charges.push({ grant: { ...request.grant }, observation: { ...request.observation }, operationKey: target.key,
    dispatchId: dispatch.dispatchId, createdAt: now, deltas: [], state: { type: "reserved" } });
  save(claim);
  dispatch.quotaKey = claim.key;
  return true;
}

export async function recordQuotaUsageIn(tx: Tx, pool: CodingQuotaPool, attempt: string, cursor: number, delta: number):
  Promise<"recorded" | "duplicate" | "disputed" | "missing"> {
  const claim = await ledgerIn(tx, pool), charge = claim?.quota.charges.find(item => item.grant.attempt === attempt);
  if (!claim || !charge || codingDigest(pool) !== codingDigest(claim.quota.pool)) return "missing";
  if (charge.state.type === "disputed") return "disputed";
  if (units(cursor) && cursor > 0 && units(delta)) {
    if (charge.deltas[cursor - 1] === delta) return "duplicate";
    if (charge.state.type !== "settled" && cursor === charge.deltas.length + 1 && cursor <= 128) {
      charge.deltas.push(delta);
      save(claim);
      return "recorded";
    }
  }
  charge.state = { type: "disputed" };
  save(claim);
  return "disputed";
}

/** Bind the final proof to the immutable placement, not the assignment's current writer. */
export function quotaSubjectDigest(pool: CodingQuotaPool, charge: CodingQuotaCharge, dispatch: CodingDispatch) {
  const proof = dispatch.effect?.proof;
  if (proof?.type !== "placed" || proof.launch_id !== charge.grant.attempt || dispatch.dispatchId !== charge.dispatchId ||
      dispatch.quotaKey !== quotaKey(pool)) throw new CodingError("Missing coding quota placement");
  return codingDigest([pool, charge.grant, charge.operationKey, charge.dispatchId, dispatch.writerGeneration, proof.binding_digest, charge.deltas]);
}

/** Only a fresh, independently fenced, complete provider bill can release unused capacity. */
export async function settleQuotaIn(tx: Tx, pool: CodingQuotaPool, report: CodingQuotaReport, fence: CodingQuotaFence | undefined, now: number) {
  const { read, result, evidence: billing } = report;
  const claim = await ledgerIn(tx, pool), charge = claim?.quota.charges.find(item => item.grant.attempt === read.attempt);
  if (!claim || !charge || charge.state.type === "disputed" || charge.state.type === "settled" ||
      codingDigest(pool) !== codingDigest(claim.quota.pool) || pool.pool !== read.pool || pool.route !== read.route ||
      charge.grant.assignmentId !== read.assignmentId || charge.grant.budgetRef !== read.budgetRef || charge.dispatchId !== read.dispatchId ||
      !freshEvidence(billing, now) || billing.observedAt < charge.createdAt || (result.type !== "unknown" && result.type !== "final")) return;
  const dispatch = (await codingOperations.valueIn(tx, charge.operationKey))?.ordinals[0];
  if (!dispatch || dispatch.writerGeneration !== read.writerGeneration || dispatch.dispatchId !== charge.dispatchId) return;
  if (result.type === "final" && (result.through !== charge.deltas.length || result.total !== spend(charge))) {
    charge.state = { type: "disputed" };
  } else if (result.type === "final" && fence && dispatch.effect?.proof?.type === "placed" &&
      dispatch.effect.proof.binding_digest === read.bindingDigest && codingDigest(fence.read) === codingDigest({ ...read, through: result.through }) &&
      fence.commandsDrained && fence.inputsSettled && fence.descendantsExited && fence.cannotResume &&
      freshEvidence(fence.evidence, now) && fence.evidence.digest !== billing.digest && fence.evidence.observerDigest !== billing.observerDigest &&
      fence.quiescentSince >= dispatch.updatedAt &&
      fence.quiescentSince <= Math.min(billing.observedAt, fence.evidence.observedAt)) {
    charge.state = { type: "settled", through: result.through, total: result.total, settledAt: now,
      subjectDigest: quotaSubjectDigest(pool, charge, dispatch), billing, fence: fence.evidence, quiescentSince: fence.quiescentSince };
  } else {
    if (charge.state.type === "unknown") return;
    charge.state = { type: "unknown" };
  }
  save(claim);
}

export async function coolQuotaIn(tx: Tx, pool: CodingQuotaPool, signal: Throttle, now: number) {
  const { observedAt, evidenceRef, resetAt } = signal;
  if (signal.type !== "rate_limit" || !instant(now) || !instant(observedAt) || observedAt > now || now - observedAt >= backstop || !label(evidenceRef) ||
      (resetAt !== undefined && (!instant(resetAt) || resetAt <= observedAt))) return false;
  const ledger = await ledgerIn(tx, pool), previous = ledger?.quota.cooldown;
  if (ledger && codingDigest(ledger.quota.pool) !== codingDigest(pool)) return false;
  if (ledger && previous && (previous.observedAt >= observedAt || previous.evidenceRef === evidenceRef)) {
    if (previous.type !== "cooling" || !resetAt || resetAt <= (previous.resetAt ?? previous.observedAt)) return false;
    previous.resetAt = previous.eligibleAt = resetAt;
    save(ledger);
    return true;
  }
  const cooling = previous?.type === "cooling" ? previous : undefined;
  const hint = Math.max(resetAt ?? 0, cooling?.resetAt ?? 0);
  const claim = ledger ?? await createIn(tx, pool);
  claim.quota.cooldown = { type: "cooling", observedAt, evidenceRef, eligibleAt: hint > observedAt ? hint : observedAt + backstop,
    ...(hint > observedAt && { resetAt: hint }), ...(cooling?.probe && { probe: { ...cooling.probe } }) };
  save(claim);
  return true;
}

export async function claimQuotaProbeIn(tx: Tx, request: QuotaRequest, now: number) {
  if (!quotaAuthorized(request, now)) return false;
  const claim = await ledgerIn(tx, request.pool), limit = claim?.quota.cooldown;
  if (!claim || limit?.type !== "cooling" || limit.probe || limit.resetAt !== undefined || now < limit.eligibleAt ||
      !eligible(claim, request, now, "probe")) return false;
  limit.probe = { holder: request.grant.attempt, claimedAt: now };
  save(claim);
  return true;
}

export async function resetQuotaIn(tx: Tx, pool: CodingQuotaPool, proof: Reset, now: number) {
  const claim = await ledgerIn(tx, pool), limit = claim?.quota.cooldown;
  if (!claim || limit?.type !== "cooling" || codingDigest(pool) !== codingDigest(claim.quota.pool) ||
      limit.evidenceRef !== proof.cooldownRef || !label(proof.evidenceRef) || proof.evidenceRef === proof.cooldownRef ||
      !instant(now) || !instant(proof.observedAt) || proof.observedAt > now || now - proof.observedAt >= backstop ||
      proof.observedAt <= limit.observedAt || proof.observedAt < (limit.resetAt ?? 0)) return false;
  if (limit.probe ? proof.type !== "probe" || limit.probe.holder !== proof.holder || proof.observedAt < limit.probe.claimedAt
    : proof.type !== "provider") return false;
  claim.quota.cooldown = { type: "reset", evidenceRef: proof.evidenceRef, observedAt: proof.observedAt };
  save(claim);
  return true;
}
