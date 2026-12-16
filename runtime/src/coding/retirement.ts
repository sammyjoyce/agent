import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { JsonObject, Tx } from "@earendil-works/pi-durable";
import type { CleanupPlan } from "../generated/CleanupPlan.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingRemovalProof } from "../generated/CodingRemovalProof.js";
import type { CodingResourceDisposition } from "../generated/CodingResourceDisposition.js";
import type { CodingRetirementPermissionInput } from "../generated/CodingRetirementPermissionInput.js";
import type { HostCommand } from "../generated/HostCommand.js";
import type { ResourceRecord } from "../generated/ResourceRecord.js";
import type { ResourceReport } from "../generated/ResourceReport.js";
import { PartitionedRecords } from "../partitioned-records.js";
import { validCoding } from "../protocol.js";
import { resourceEntryIn, type OwnedResource } from "../resource-records.js";
import type { TaskStore } from "../tasks.js";
import type { CodingAuthority } from "./authority.js";
import { holdsLeadClaims, leadIn } from "./matching.js";
import { codingDigest, CodingError, codingOpen, parseCoding } from "./records.js";

type Review = Extract<HostCommand, { type: "resource_inspect" | "resource_plan_cleanup" }>;
type Remove = Extract<HostCommand, { type: "resource_collect" }>;
const taskRecords = new PartitionedRecords<JsonObject>("agent.task");
const digest = /^[a-f0-9]{64}$/u;

export type RetirementHost = {
  review(command: Review, signal: AbortSignal): Promise<ResourceReport | undefined>;
  apply(command: Remove, signal: AbortSignal): Promise<CodingRemovalProof | undefined>;
};

export type RetirementRoute = {
  readonly resourceId: string;
  readonly closed: AbortSignal;
  current(): CodingRetirementPermissionInput | undefined;
  authorizedIn(tx: Tx, permissionDigest: string): Promise<boolean>;
  confirmOwner(action: Review["type"] | Remove["type"], signal: AbortSignal): Promise<RetirementHost | undefined>;
};

export async function protectedWorktreeIn(tx: Tx, record: ResourceRecord, checkPins: boolean): Promise<boolean> {
  const owner = await taskRecords.valueIn(tx, record.task_id);
  if (!owner || owner.coding !== undefined) return true;
  if (!checkPins) return false;
  const pin = codingDigest(["legacy", "worktree", record.task_id, record.id]);
  return (await tx.doc(codingOpen)).nativeDispatchExclusions?.includes(pin) ?? false;
}

function targetDigest(parent: CodingParent, record: ResourceRecord, disposition: CodingResourceDisposition) {
  const { state, consumers: _consumers, ...allocation } = record;
  if (state.state === "allocating" || !state.identity || state.identity.branch !== record.branch ||
      state.identity.top === state.identity.primary || state.identity.common_dir === state.identity.git_dir) {
    throw new CodingError("Retirement requires a verified worktree identity");
  }
  return codingDigest(["agent.coding.retirement", 1, parent.cause, parent.fingerprint, parent.isolation, parent.destination,
    parent.revision, parent.activation, parent.grantRef, allocation, state.identity, disposition]);
}

export function sealRetirementInventory(parent: CodingParent, records: readonly ResourceRecord[], decisions: readonly CodingResourceDisposition[]) {
  const requested = new Map(decisions.map(item => [item.resourceId, item]));
  if (decisions.length !== records.length || requested.size !== records.length || new Set(records.map(item => item.id)).size !== records.length) {
    throw new CodingError("Retirement requires exactly one disposition per resource");
  }
  const obligations = new Set<string>();
  const entries = records.map(record => {
    const disposition = requested.get(record.id);
    if (!disposition || record.task_id !== parent.objectiveId) throw new CodingError("Missing owned resource disposition");
    if (disposition.type === "cleanupPending" && disposition.finalRemovalRef !== undefined) {
      if (obligations.has(disposition.finalRemovalRef)) throw new CodingError("Duplicate final removal obligation");
      obligations.add(disposition.finalRemovalRef);
    }
    return parseCoding("retirement", { disposition, targetDigest: targetDigest(parent, record, disposition) });
  });
  if (parent.retirements) {
    const existing = parent.retirements.map(({ disposition, targetDigest }) => ({ disposition, targetDigest }));
    if (codingDigest(entries) !== codingDigest(existing)) throw new CodingError("Conflicting retirement replay");
    return parent.retirements;
  }
  return entries;
}

function live(access: RetirementAccess, permission: CodingRetirementPermission, now: number) {
  return !access.closed.aborted && !access.authority.held && Number.isSafeInteger(now) &&
    now >= permission.observedAt && now - permission.observedAt <= 60_000 && now < permission.expiresAt &&
    codingDigest(access.current() ?? null) === codingDigest(permission);
}

async function retirementIn(tx: Tx, tasks: TaskStore, record: ResourceRecord) {
  const owner = await tasks.codingIn(tx, record.task_id);
  const entries = owner?.parent.retirements?.filter(entry => entry.disposition.resourceId === record.id);
  const entry = entries?.[0];
  if (!owner || !entry || entries?.length !== 1 || entry.disposition.type !== "cleanupPending" ||
      entry.targetDigest !== targetDigest(owner.parent, record, entry.disposition)) return;
  return { parent: owner.parent, entry };
}

export async function retirementPermissionIn(tx: Tx, tasks: TaskStore, access: RetirementAccess, record: ResourceRecord) {
  if (access.resourceId !== record.id || access.closed.aborted || access.authority.held || !await tasks.canReleaseIn(tx, record.task_id)) return;
  access.authority.requireSupervisor(tasks);
  const subject = await retirementIn(tx, tasks, record);
  const member = subject?.parent.assignments[0];
  if (!member || !subject?.parent.resolution || !subject.parent.intake || subject.parent.stopped) return;
  const lead = await leadIn(tx, tasks, parseCoding("open", await tx.doc(codingOpen)), member.id);
  if (lead.assignment.route.type !== "retired" || lead.assignment.activeAttemptRefs.length || lead.assignment.drainingAttemptRefs.length ||
      !holdsLeadClaims(lead)) return;
  const permission = access.current();
  if (!permission) return;
  if (permission.targetDigest !== subject.entry.targetDigest || permission.grantRef !== permission.grantRef.trim() ||
      permission.grantRef === subject.parent.grantRef.trim() ||
      !await access.authorizedIn(tx, codingDigest(permission)) || !live(access, permission, access.authority.now())) return;
  return { ...subject, permission };
}

function exactPlan(record: ResourceRecord, plan: CleanupPlan) {
  return record.state.state === "retiring" && record.state.plan_id === plan.id && plan.resource_id === record.id &&
    codingDigest(record.state.identity) === codingDigest(plan.identity) && digest.test(plan.fingerprint) &&
    plan.path.startsWith("/") && !plan.path.includes("\0");
}

function checkedReview(command: Review, report: ResourceReport) {
  const { record } = report;
  parseCoding("resource", record);
  if (record.state.state === "allocating" || !record.state.identity || command.record.state.state === "allocating" ||
      codingDigest({ ...record, state: record.state.identity }) !== codingDigest({ ...command.record, state: command.record.state.identity })) return;
  if (report.type === "observed" && (record.state.state === "held" ||
      (command.type === "resource_inspect" && record.state.state === "ready"))) return report;
  if (command.type === "resource_plan_cleanup" && report.type === "planned" && exactPlan(record, report.plan)) return report;
}

function checkedProof(command: Remove, permissionDigest: string, proof: CodingRemovalProof) {
  if (!validCoding("removal", proof) || proof.permissionDigest !== permissionDigest) return;
  const { report } = proof;
  if (report.type !== "collected" || report.record.state.state !== "removed") return;
  const { identity } = command.plan, { receipt } = report;
  if (codingDigest(report.record) !== codingDigest({ ...command.record, state: { state: "removed", identity } }) ||
      receipt?.status !== "completed" || !receipt.worktree_removed || receipt.branch_deleted !== identity.branch ||
      receipt.primary_worktree !== identity.primary) return;
  return proof;
}

const installed = Symbol("coding.retirement");
type CodingRetirementPermission = CodingRetirementPermissionInput & { readonly [installed]: true };

export class RetirementAccess {
  readonly #route: RetirementRoute;

  private constructor(readonly authority: CodingAuthority, route: RetirementRoute) { this.#route = route; }

  static install(tasks: TaskStore, authority: CodingAuthority, route: RetirementRoute) {
    authority.requireSupervisor(tasks);
    return new RetirementAccess(authority, route);
  }

  get resourceId() { return this.#route.resourceId; }
  get closed() { return this.#route.closed; }

  authorizedIn(tx: Tx, permissionDigest: string) { return this.#route.authorizedIn(tx, permissionDigest); }

  current(): CodingRetirementPermission | undefined {
    const permission = this.#route.current();
    if (permission) return { ...parseCoding("permission", structuredClone(permission)), [installed]: true };
  }

  async dispatch(tasks: TaskStore, input: Review | Remove, signal?: AbortSignal) {
    const command = structuredClone(input);
    const { record } = command;
    const check = async (tx: Tx) => {
      const item = await resourceEntryIn(tx, record.id);
      if (!item || record.consumers.length || codingDigest(item.record) !== codingDigest(record)) return;
      const subject = await retirementPermissionIn(tx, tasks, this, record);
      if (!subject) return;
      if (command.type === "resource_collect") {
        const approval = subject.permission.removal;
        if (!approval || !exactPlan(record, command.plan) ||
            approval.planDigest !== codingDigest(command.plan) || approval.planDigest !== codingDigest(item.plan)) return;
      } else if (item.plan || (record.state.state !== "ready" && record.state.state !== "held")) return;
      return subject;
    };
    const permission = await tasks.session.commit(async tx => {
      const subject = await check(tx);
      if (!subject || subject.entry.attempt || signal?.aborted) return;
      if (command.type === "resource_collect") {
        subject.entry.attempt = { planDigest: codingDigest(command.plan), permissionDigest: codingDigest(subject.permission),
          claimedAt: this.authority.now(), state: { type: "possiblySent" } };
        parseCoding("parent", subject.parent);
      }
      return subject.permission;
    }, context, { persistence: { kind: "immediate" } });
    if (!permission) return;

    const permissionDigest = codingDigest(permission);
    let available = true;
    const observer = tasks.session.observeCommits({ advance({ changes }) {
      for (const change of changes) {
        if (change.type === "document" && (change.record.kind === "agent.resources" || change.record.key === record.task_id ||
            change.record.kind.startsWith("agent.coding."))) available = false;
      }
    }, end() { available = false; } });
    const closed = signal ? AbortSignal.any([this.closed, signal]) : this.closed;
    const sendOnce = async (host: RetirementHost) => {
      if (!available) return;
      available = false;
      this.authority.requireSupervisor(tasks);
      if (closed.aborted || tasks.isRunning(record.task_id) || this.resourceId !== record.id || !live(this, permission, this.authority.now())) return;
      if (command.type === "resource_collect") {
        const proof = await host.apply(structuredClone(command), closed);
        return proof && checkedProof(command, permissionDigest, structuredClone(proof));
      }
      const report = await host.review(structuredClone(command), closed);
      return report && checkedReview(command, structuredClone(report));
    };
    try {
      const current = await tasks.session.commit(async tx => {
        const subject = await check(tx);
        if (!subject || codingDigest(subject.permission) !== permissionDigest) return false;
        const attempt = subject.entry.attempt;
        return command.type !== "resource_collect" ? !attempt : attempt?.permissionDigest === permissionDigest &&
          attempt.planDigest === codingDigest(command.plan) && attempt.state.type === "possiblySent";
      }, context);
      if (!available || !current || closed.aborted) return;
      const host = await this.#route.confirmOwner(command.type, closed);
      if (host) return await sendOnce(host);
    } finally { available = false; observer.detach(); }
  }
}

export async function settleRemovalIn(tx: Tx, tasks: TaskStore, item: OwnedResource, proof: CodingRemovalProof) {
  const { record, plan } = item;
  const subject = await retirementIn(tx, tasks, record);
  const attempt = subject?.entry.attempt;
  if (!subject || attempt?.state.type !== "possiblySent" || attempt.permissionDigest !== proof.permissionDigest || !plan ||
      attempt.planDigest !== codingDigest(plan) || !exactPlan(record, plan) || record.consumers.length ||
      !await tasks.canReleaseIn(tx, record.task_id)) throw new CodingError("Retirement changed before settlement");
  attempt.state = { type: "proven", proofRef: proof.proofRef };
  parseCoding("parent", subject.parent);
}
