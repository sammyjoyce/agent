import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import type { CodingOutside } from "../generated/CodingOutside.js";
import type { WorktreeAllocation } from "../generated/WorktreeAllocation.js";
import type { TaskStore } from "../tasks.js";
import type { CodingAuthority } from "./authority.js";
import { CodingError, codingDigest, codingOpen, parseCoding } from "./records.js";
import { reserveLegacy } from "./scopes.js";

export type NativeTarget =
  | { type: "worker"; task_id: string; agent_id?: string; host_id: string | null; cwd: string }
  | ({ type: "worktree" } & WorktreeAllocation);

/** Resolve the exact target against authenticated policy. Selectors are not evidence of ownership. */
export type LegacyResolver = (target: Readonly<NativeTarget>) => CodingOutside | "general" | undefined;

export class LegacyGate {
  private policy?: { authority: CodingAuthority; resolve: LegacyResolver };
  private preparing?: Promise<void>;
  private prior: readonly string[] = [];

  constructor(private readonly tasks: TaskStore) {}

  install(authority: CodingAuthority, resolve: LegacyResolver) { this.policy = { authority, resolve }; }

  /** Remember scoped launches across a restart without a policy. Do not create a coding doc for ordinary sessions. */
  prepare() {
    return this.preparing ??= this.tasks.session.snapshot(codingOpen, BACKGROUND_CONTEXT).then(open => {
      this.prior = open?.nativeDispatchExclusions ?? [];
    });
  }

  get active() { return this.policy !== undefined || this.prior.length > 0; }

  async authorizeIn(tx: Tx, target: NativeTarget, action: "reserve" | "check", mixed: boolean): Promise<string> {
    if (!this.active) return "general";
    const policy = this.policy;
    // A new allocation ID must not bypass a missing policy on restart. With policy, classify each target separately.
    const owner = codingDigest(["legacy", target.task_id]);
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
