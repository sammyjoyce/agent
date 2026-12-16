import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import { posix } from "node:path";
import type { CodingClaim } from "../generated/CodingClaim.js";
import type { CodingNativeRule } from "../generated/CodingNativeRule.js";
import type { CodingOutside } from "../generated/CodingOutside.js";
import type { CodingScope } from "../generated/CodingScope.js";
import type { WorktreeAllocation } from "../generated/WorktreeAllocation.js";
import { validCoding } from "../protocol.js";
import type { TaskStore } from "../tasks.js";
import type { CodingAuthority } from "./authority.js";
import { CodingError, codingClaims, codingDigest, codingOpen, parseCoding } from "./records.js";
import { claimKey, reserveLegacy } from "./scopes.js";

export type NativeTarget =
  | { type: "worker"; task_id: string; agent_id?: string; host_id: string | null; cwd: string }
  | ({ type: "worktree" } & WorktreeAllocation);

/** Resolve the exact target against authenticated policy. Selectors are not evidence of ownership. */
export type LegacyResolver = (target: Readonly<NativeTarget>) => CodingOutside | "general" | undefined;

export function legacyOwner(taskId: string) { return codingDigest(["legacy", taskId]); }

export function nativeResolver(rules: readonly CodingNativeRule[], authority: CodingAuthority): LegacyResolver {
  const byTarget = new Map<string, CodingNativeRule>();
  for (const rule of rules) {
    if (rule.observedAt >= rule.expiresAt || byTarget.has(rule.targetDigest)) throw new CodingError("Invalid or ambiguous native policy");
    byTarget.set(rule.targetDigest, rule);
  }
  return target => {
    const rule = byTarget.get(codingDigest(["agent.coding.native", 1, target]));
    if (!rule || rule.taskId !== target.task_id || !authority.admissionFresh(rule)) return;
    const { permission } = rule;
    switch (permission.type) {
      case "general": return "general";
      case "legacy": return permission.outside;
      default: permission satisfies never; throw new CodingError("Unknown native permission");
    }
  };
}

function checkoutPath(cwd: string) {
  const path = posix.normalize(cwd.normalize("NFKC").toLowerCase().replaceAll("\\", "/"));
  return { type: "checkout", path: path.replace(/\/$/u, "") } as const;
}

function repositorySlug({ path }: Checkout) {
  const slug = path.replace(/^git@[^:]+:/u, "").replace(/^\//u, "").replace(/\.git$/u, "");
  return { type: "repository", slug } as const;
}

type Checkout = ReturnType<typeof checkoutPath>;
type Repository = ReturnType<typeof repositorySlug>;

function scopeTarget(scope: CodingScope) {
  if (scope.type === "checkout") return checkoutPath(scope.key);
  if (scope.type === "repository") return repositorySlug(checkoutPath(scope.repositoryId));
}

function matchesCheckout(root: Checkout, cwd: Checkout) {
  return cwd.path === root.path || cwd.path.startsWith(root.path + "/");
}

function matchesRepository(repository: Repository, target: Repository) {
  const path = "/" + target.slug + "/";
  return path.includes("/" + repository.slug + "/") || path.includes("/" + repository.slug + ".git/");
}

export class LegacyGate {
  private policy?: { authority: CodingAuthority; resolve: LegacyResolver };
  private preparing?: Promise<void>;
  private prior: readonly string[] = [];
  private readonly targets = new Map<string | symbol, Checkout | Repository>();
  private readonly unresolved = new Set<string>();

  constructor(private readonly tasks: TaskStore, gates: readonly CodingClaim[]) {
    for (const claim of gates) this.index(claim);
    tasks.session.observeCommits({ advance: ({ changes }) => {
      for (const change of changes) {
        if (change.type !== "document" || change.record.kind !== codingClaims.records.definition.kind) continue;
        const key = change.record.key;
        if (!key || !(key.startsWith("repository:") || key.startsWith("checkout:"))) continue;
        const claim = change.kind === "change" ? change.value.value : undefined;
        if (!validCoding("claim", claim) || claim.key !== key || (claim.gate && claimKey(claim.gate.scope) !== key)) {
          this.unresolved.add(key);
          continue;
        }
        this.index(claim);
        this.unresolved.delete(key);
      }
    }, end() {} });
  }

  private index({ key, gate }: CodingClaim) {
    const target = gate && scopeTarget(gate.scope);
    if (target) this.targets.set(key, target);
    else this.targets.delete(key);
  }

  fenceUntilPublished(scopes: Iterable<CodingScope>) {
    const pending: symbol[] = [];
    for (const scope of scopes) {
      const target = scopeTarget(scope);
      if (!target) continue;
      const key = Symbol("pending drain");
      this.targets.set(key, target);
      pending.push(key);
    }
    return () => { for (const key of pending) this.targets.delete(key); };
  }

  covered(target: string | NativeTarget) {
    if (typeof target !== "string" && target.type === "worktree" && this.unresolved.size) return true;
    if (!this.targets.size) return false;
    const raw = typeof target === "string" ? target : target.type === "worker" ? target.cwd : target.repository;
    const checkout = checkoutPath(raw), repository = repositorySlug(checkout);
    for (const scope of this.targets.values()) {
      if (scope.type === "checkout" ? matchesCheckout(scope, checkout) : matchesRepository(scope, repository)) return true;
    }
    return false;
  }

  install(authority: CodingAuthority, resolve: LegacyResolver) { this.policy = { authority, resolve }; }

  /** Remember scoped launches across a restart without a policy. Do not create a coding doc for ordinary sessions. */
  prepare() {
    return this.preparing ??= this.tasks.session.snapshot(codingOpen, BACKGROUND_CONTEXT).then(open => {
      this.prior = open?.nativeDispatchExclusions ?? [];
    });
  }

  get active() { return this.unresolved.size > 0 || this.targets.size > 0 || this.policy !== undefined || this.prior.length > 0; }

  async authorizeIn(tx: Tx, target: NativeTarget, action: "reserve" | "check", mixed: boolean): Promise<string> {
    if (!this.active) return "general";
    if (this.covered(target)) throw new CodingError("This target requires coding admission");
    const policy = this.policy;
    // A new allocation ID must not bypass a missing policy on restart. With policy, classify each target separately.
    const owner = legacyOwner(target.task_id);
    if (!policy) {
      if (this.prior.includes(owner)) throw new CodingError("Legacy launch requires its original policy");
      return "general";
    }
    const grant = policy.resolve({ ...target });
    if (!grant) throw new CodingError("Unknown native launch target");
    const pin = codingDigest(["legacy", target.type, target.task_id, target.type === "worker" ? target.agent_id : target.allocation_id]);
    const open = await tx.doc(codingOpen);
    const pinned = open.nativeDispatchExclusions?.includes(pin);
    if (grant === "general") {
      if (pinned) throw new CodingError("A scoped legacy launch cannot become general work");
      return "general";
    }
    if (mixed || !target.host_id) throw new CodingError("Legacy writing requires an independent task on an identified host");
    const outside = parseCoding("outside", structuredClone(grant));
    if (target.type === "worktree" && !outside.scopes.some(scope => scope.type === "repository" && scope.branch === target.branch)) {
      throw new CodingError("Legacy worktree branch is not authorized");
    }
    // A shared grant cannot replay another actor's or another allocation's reservation.
    outside.provenance = codingDigest(["legacy", outside.provenance, target]);
    if (pinned && target.type === "worktree" && action === "reserve") throw new CodingError("Missing legacy allocation intent");
    if (!pinned && action === "check") throw new CodingError("Missing legacy launch identity");
    const result = await reserveLegacy(this.tasks, policy.authority, outside, { tx, action: pinned ? "check" : "reserve" });
    if (!pinned) {
      if (result === "replayed") throw new CodingError("Missing legacy launch identity");
      open.nativeDispatchExclusions = [...new Set([...open.nativeDispatchExclusions ?? [], owner, pin])];
      parseCoding("open", open);
    }
    return codingDigest(outside);
  }
}
