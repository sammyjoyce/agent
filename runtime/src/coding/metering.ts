import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { TaskRuntime, Tx } from "@earendil-works/pi-durable";
import type { CodingCheckpoint } from "../generated/CodingCheckpoint.js";
import type { CodingQuotaFence } from "../generated/CodingQuotaFence.js";
import type { CodingQuotaRead } from "../generated/CodingQuotaRead.js";
import type { CodingQuotaReport } from "../generated/CodingQuotaReport.js";
import type { CodingSupervisorInput } from "../generated/CodingSupervisorInput.js";
import { bindingMatches, canProbeIn, wakeQueuedWriterIn, type Subject } from "./operations.js";
import { claimQuotaProbeIn, coolQuotaIn, freshEvidence, ledgerIn, quotaAuthorized, recordQuotaUsageIn, resetQuotaIn, settleQuotaIn } from "./quota.js";
import { codingDigest, codingOperations, parseCoding } from "./records.js";
import { writerTargets, type WriterAccess } from "./writer.js";

/** Private trusted observations only. observe reads local provider evidence, never a live retry.
 * quiescence must come from independent containment inspection. Only probe may make a non-billable provider read. */
export type QuotaObserver = {
  readonly timeoutMs: number;
  readonly providerDigest: string;
  readonly containmentDigest: string;
  observe(read: CodingQuotaRead, signal: AbortSignal): Promise<CodingQuotaReport | undefined>;
  quiescence(read: CodingQuotaRead, signal: AbortSignal): Promise<CodingQuotaFence | undefined>;
  probe(read: CodingQuotaRead, signal: AbortSignal): Promise<CodingQuotaReport | undefined>;
};

type Runtime = TaskRuntime<CodingSupervisorInput, CodingCheckpoint, null, object>;
type Snapshot = { read: CodingQuotaRead; revision: string; lastDispatch?: number };
const immediate = { persistence: { kind: "immediate" } } as const;

async function captureIn(tx: Tx, subject: Subject, access: WriterAccess, now: number, challenge: string): Promise<Snapshot | undefined> {
  const { assignment, parent, tasks } = subject, { offer } = access.writer;
  const { grant, pool } = offer.quota;
  if (access.closed.aborted || access.tasks !== tasks || assignment.id !== offer.assignmentId || offer.launchId !== access.attemptId ||
      grant.attempt !== offer.launchId || grant.assignmentId !== assignment.id || grant.budgetRef !== parent.budgetRef ||
      grant.grantRef !== parent.grantRef || parent.cause.coordinator !== access.route.coordinator_id) return;
  const claim = await ledgerIn(tx, pool);
  const cooldown = claim?.quota.cooldown;
  const charge = claim?.quota.charges.find(item => item.grant.attempt === grant.attempt);
  const read: CodingQuotaRead = { challenge, assignmentId: assignment.id, attempt: grant.attempt, writerGeneration: offer.writerGeneration,
    budgetRef: grant.budgetRef, pool: pool.pool, route: pool.route, through: charge?.deltas.length ?? 0,
    ...(cooldown?.type === "cooling" && { cooldownRef: cooldown.evidenceRef }) };
  const history = [];
  let lastDispatch: number | undefined;
  if (charge) {
    if (charge.state.type === "settled" || charge.state.type === "disputed" || codingDigest(grant) !== codingDigest(charge.grant) ||
        codingDigest(pool) !== codingDigest(claim?.quota.pool) || !assignment.operationKeys.includes(charge.operationKey)) return;
    const placement = parseCoding("operation", await codingOperations.valueIn(tx, charge.operationKey));
    const dispatch = placement.ordinals[0], target = dispatch?.effect?.target;
    if (!dispatch || !target || !bindingMatches(placement, dispatch) || dispatch.quotaKey !== claim?.key || dispatch.dispatchId !== charge.dispatchId ||
        target.route.host_id !== access.route.host_id || codingDigest(target.route.endpoint) !== codingDigest(access.route.endpoint) ||
        codingDigest(target) !== codingDigest(writerTargets(target.route, offer)[0])) return;
    read.dispatchId = charge.dispatchId;
    const proof = dispatch.effect?.proof;
    if (proof?.type === "placed") read.bindingDigest = proof.binding_digest;
    let complete = !!read.bindingDigest, latest = dispatch.updatedAt;
    for (const key of assignment.operationKeys) {
      const operation = parseCoding("operation", await codingOperations.valueIn(tx, key));
      const ordinal = operation.ordinals[0];
      if (ordinal?.attempt !== grant.attempt) continue;
      history.push(operation);
      if (ordinal.disposition !== "accepted" && ordinal.disposition !== "observed") complete = false;
      latest = Math.max(latest, ordinal.updatedAt);
    }
    if (complete) lastDispatch = latest;
  } else if (!await canProbeIn(tx, subject, access, now)) return;
  return { read, revision: codingDigest([read, access.route, parent, assignment, history, claim?.revision]),
    ...(lastDispatch !== undefined && { lastDispatch }) };
}

async function observe<K extends "quota_report" | "quota_fence">(kind: K, read: CodingQuotaRead, signal: AbortSignal,
  call: (target: CodingQuotaRead, signal: AbortSignal) => Promise<unknown>) {
  if (signal.aborted) return;
  let cancel = () => {};
  const stopped = new Promise<undefined>(resolve => { cancel = () => resolve(undefined); });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const result = await Promise.race([call(structuredClone(read), signal), stopped]);
    if (signal.aborted || !result) return;
    const value = parseCoding(kind, structuredClone(result));
    if (codingDigest(value.read) === codingDigest(read)) return value;
  } catch {
    // A lost or incompatible observation cannot authorize a new operation.
    return;
  } finally { signal.removeEventListener("abort", cancel); }
}

/** Read outside the Pi mutation line, then compare the exact history before accounting or claiming a probe. */
export async function inspectQuota(runtime: Runtime, context: Context, access: WriterAccess, meter: QuotaObserver,
  current: (tx: Tx) => Promise<Subject | undefined>): Promise<boolean> {
  if (!Number.isSafeInteger(meter.timeoutMs) || meter.timeoutMs < 1 || meter.timeoutMs > 60_000) return false;
  const signal = AbortSignal.any([runtime.signal, access.closed, AbortSignal.timeout(meter.timeoutMs)]);
  const { pool } = access.writer.offer.quota;
  let snapshot: Snapshot | undefined;
  await runtime.commit(async tx => {
    const subject = await current(tx);
    if (subject && !signal.aborted) snapshot = await captureIn(tx, subject, access, runtime.now(), randomUUID());
  }, context);
  if (!snapshot) return false;
  const { read, revision, lastDispatch } = snapshot, since = runtime.now();
  const report = await observe("quota_report", read, signal, (target, stop) => meter.observe(target, stop));
  if (!report || report.evidence.observerDigest !== meter.providerDigest || report.evidence.observedAt < since ||
      !freshEvidence(report.evidence, runtime.now()) || (!read.dispatchId && report.deltas.length)) {
    if (!read.dispatchId) await runtime.commit(async tx => {
      const subject = await current(tx);
      if (!subject || subject.assignment.writerGeneration !== read.writerGeneration || subject.operations(read.assignmentId) !== access) return;
      delete subject.assignment.quotaWaitingSince;
      await wakeQueuedWriterIn(tx, subject, pool, runtime.now());
    }, context);
    return false;
  }
  const { result, evidence } = report;
  const proof = result.type === "final" && lastDispatch !== undefined ?
    await observe("quota_fence", { ...read, through: result.through }, signal, (target, stop) => meter.quiescence(target, stop)) : undefined;
  const fence = proof && proof.evidence.observerDigest === meter.containmentDigest && lastDispatch !== undefined &&
    proof.quiescentSince >= lastDispatch && proof.evidence.observedAt >= since ? proof : undefined;
  let probe: Snapshot | undefined, mayPlan = false;
  await runtime.commit(async tx => {
    const subject = await current(tx);
    if (!subject || (await captureIn(tx, subject, access, runtime.now(), read.challenge))?.revision !== revision) return;
    const now = runtime.now();
    if (runtime.signal.aborted || access.closed.aborted || !freshEvidence(evidence, now)) return;
    if (signal.aborted && result.type !== "final") return;
    for (const { cursor, delta } of report.deltas) {
      const status = await recordQuotaUsageIn(tx, pool, read.attempt, cursor, delta);
      if (status === "disputed" || status === "missing") return;
    }
    switch (result.type) {
      case "unknown": case "final":
        if (read.dispatchId) await settleQuotaIn(tx, pool, report, signal.aborted ? undefined : fence, now);
        else delete subject.assignment.quotaWaitingSince;
        await wakeQueuedWriterIn(tx, subject, pool, now);
        return;
      case "rateLimit":
        await coolQuotaIn(tx, pool, { type: "rate_limit", observedAt: evidence.observedAt, evidenceRef: evidence.digest,
          ...(result.resetAt !== undefined && { resetAt: result.resetAt }) }, now);
        return;
      case "reset":
        if (read.cooldownRef) mayPlan = await resetQuotaIn(tx, pool, { type: "provider", cooldownRef: read.cooldownRef,
          evidenceRef: evidence.digest, observedAt: evidence.observedAt }, now);
        return;
      case "active": break;
      default: result satisfies never; return;
    }
    mayPlan = !read.cooldownRef;
    if (!read.cooldownRef || !await canProbeIn(tx, subject, access, now)) return;
    const request = access.writer.currentQuota();
    if (request && await claimQuotaProbeIn(tx, request, now)) probe = await captureIn(tx, subject, access, now, randomUUID());
  }, context, immediate);
  if (!probe || signal.aborted || !read.cooldownRef) return mayPlan;
  const claimed = probe;
  let currentClaim = false;
  await runtime.commit(async tx => {
    const subject = await current(tx);
    if (!subject || signal.aborted) return;
    const now = runtime.now();
    currentClaim = (await captureIn(tx, subject, access, now, claimed.read.challenge))?.revision === claimed.revision &&
      await canProbeIn(tx, subject, access, now);
  }, context);
  const request = access.writer.currentQuota(), started = runtime.now();
  if (!currentClaim || !request || !quotaAuthorized(request, started)) return false;
  const reset = await observe("quota_report", claimed.read, signal, (target, stop) => meter.probe(target, stop));
  if (!reset || reset.result.type !== "reset" || reset.deltas.length || reset.evidence.observerDigest !== meter.providerDigest ||
      reset.evidence.observedAt < started) return false;
  await runtime.commit(async tx => {
    const subject = await current(tx);
    if (!subject || (await captureIn(tx, subject, access, runtime.now(), claimed.read.challenge))?.revision !== claimed.revision) return;
    const now = runtime.now();
    if (!signal.aborted && freshEvidence(reset.evidence, now) && claimed.read.cooldownRef && await canProbeIn(tx, subject, access, now)) {
      mayPlan = await resetQuotaIn(tx, pool, { type: "probe", holder: read.attempt, cooldownRef: claimed.read.cooldownRef,
        observedAt: reset.evidence.observedAt, evidenceRef: reset.evidence.digest }, now);
    }
  }, context, immediate);
  return mayPlan;
}
