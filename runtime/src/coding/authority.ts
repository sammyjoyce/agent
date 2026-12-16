import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, type HarnessOptions, type Registry, type Storage } from "@earendil-works/pi-durable";
import type { CodingAdmissionPlan } from "../generated/CodingAdmissionPlan.js";
import type { CodingClaim } from "../generated/CodingClaim.js";
import type { CodingRecoveryHold } from "../generated/CodingRecoveryHold.js";
import type { CodingSettlement } from "../generated/CodingSettlement.js";
import type { CodingTrustInputs } from "../generated/CodingTrustInputs.js";
import type { ConversationModels } from "../models.js";
import { TaskStore } from "../tasks.js";
import type { AnswerAccess } from "./answers.js";
import type { WriterAccess } from "./writer.js";
import type { OperationAccess } from "./operations.js";
import { CodingProofs } from "./proofs.js";
import type { PublisherAccess } from "./publisher.js";
import { CodingError, codingOpen, parseCoding, type ReconcileTask } from "./records.js";
import { inspectCoding } from "./recovery.js";
import { installCodingSupervisor } from "./supervisor.js";

const ADMISSION_MAX_AGE_MS = 60_000;

type Access = { kind: "held"; reason: "restored archive" | "incomplete history" } | { kind: "compatible"; registered(): ReconcileTask };

const authenticated = Symbol("coding.readback");
type Authenticated<K extends keyof CodingTrustInputs> = CodingTrustInputs[K] & { readonly [authenticated]: K };

function authenticatedRead<K extends keyof CodingTrustInputs>(kind: K, input: unknown): Authenticated<K> {
  return { ...parseCoding(kind, structuredClone(input)), [authenticated]: kind };
}

type ProofReads = {
  policy(assignmentId: string): CodingTrustInputs["policy"] | undefined;
  observe(assignmentId: string): CodingTrustInputs["observation"] | undefined;
  evidence(ref: string): Uint8Array | undefined;
};

class ProofTrust {
  readonly #reads: ProofReads;

  constructor(reads: ProofReads) { this.#reads = reads; }

  policy(id: string) { return authenticatedRead("policy", this.#reads.policy(id)); }
  observe(id: string) { return authenticatedRead("observation", this.#reads.observe(id)); }

  evidence(ref: string) { return this.#reads.evidence(ref); }
}

type ResolutionReads = {
  readonly proofs: CodingProofs;
  readonly closed: AbortSignal;
  current(parentId: string): CodingSettlement | undefined;
  evidence(digest: string): Uint8Array | undefined;
};

class ResolutionAccess {
  readonly #reads: ResolutionReads;

  constructor(readonly authority: CodingAuthority, reads: ResolutionReads) { this.#reads = reads; }

  get proofs() { return this.#reads.proofs; }
  get closed() { return this.#reads.closed; }
  current(parentId: string) { return this.#reads.current(parentId); }
  evidence(digest: string) { return this.#reads.evidence(digest); }
}

export type { ProofTrust, ResolutionAccess };

function namespaceHold({ reason }: CodingRecoveryHold): boolean {
  switch (reason) {
    case "incomplete_history": case "missing_link": case "missing_supervisor": return true;
    case "protected_claim": case "quota_probe_needs_provider_reset":
    case "pending_operation": case "uncertain_operation": case "unverified_outcome":
    case "orphan_supervisor": case "terminal_supervisor": case "faulted_supervisor": case "unverified_instance":
    case "pending_decision": case "stop_debt": return false;
    default: reason satisfies never; throw new CodingError("Unknown coding recovery hold");
  }
}

async function quarantined(directory: string): Promise<boolean> {
  for (const name of ["restore-hold.json", "coding-quarantine"]) {
    try { await lstat(join(directory, name)); return true; }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) return true;
    }
  }
  return false;
}

/** Reader compatibility permits local supervision, never an external effect or a grant. */
export class CodingAuthority {
  private constructor(private readonly tasks: TaskStore, private readonly access: Access, readonly now: () => number) {}

  private answers?: AnswerAccess;
  private publisher?: PublisherAccess;
  private readonly writers = new Map<string, WriterAccess>();

  admissionFresh({ observedAt, expiresAt }: Pick<CodingAdmissionPlan, "observedAt" | "expiresAt">) {
    const now = this.now();
    return observedAt <= now && now - observedAt <= ADMISSION_MAX_AGE_MS && now < expiresAt;
  }

  async setAdmissions(enabled: boolean) {
    await this.tasks.session.commit(async tx => {
      this.requireSupervisor(this.tasks);
      const open = parseCoding("open", await tx.doc(codingOpen));
      if (enabled) delete open.admissionsDisabled;
      else open.admissionsDisabled = true;
    }, BACKGROUND_CONTEXT, { persistence: { kind: "immediate" } });
  }

  installProofs(reads: ProofReads) {
    this.requireSupervisor(this.tasks);
    return new CodingProofs(this.tasks, this, new ProofTrust(reads));
  }

  installResolution(reads: ResolutionReads) {
    this.requireSupervisor(this.tasks);
    return new ResolutionAccess(this, reads);
  }

  connectWriter(access: WriterAccess): void {
    this.requireSupervisor(access.tasks);
    const { assignmentId, launchId } = access.writer.offer;
    if (access.closed.aborted || access.attemptId !== launchId || this.writers.has(assignmentId) || this.writers.size >= 64) {
      throw new CodingError("Invalid writer channel");
    }
    this.writers.set(assignmentId, access);
    access.closed.addEventListener("abort", () => this.writers.delete(assignmentId), { once: true });
  }

  connectPublisher(access: PublisherAccess): void {
    this.requireSupervisor(access.tasks);
    if (access.authority !== this || access.closed.aborted || (this.publisher && !this.publisher.closed.aborted)) {
      throw new CodingError("Invalid coding publisher channel");
    }
    this.publisher = access;
  }

  connectAnswers(access: AnswerAccess): void {
    this.requireSupervisor(access.tasks);
    if (access.authority !== this || access.closed.aborted || (this.answers && !this.answers.closed.aborted)) {
      throw new CodingError("Invalid native decision channel");
    }
    this.answers = access;
  }

  get held() { return this.access.kind === "held"; }

  requireSupervisor(tasks: TaskStore): ReconcileTask {
    if (this.tasks !== tasks) throw new CodingError("Coding authority belongs to another session");
    if (this.access.kind === "held") throw new CodingError("Coding held for " + this.access.reason);
    return this.access.registered();
  }

  /** Open only the storage that passed inspection. Pi rewrites interrupted tasks during open, not resume. */
  static async open(directory: string, storage: Storage, options: HarnessOptions & { registry: Registry }, inference: ConversationModels,
    ready: (signal: AbortSignal) => Promise<void>, operations?: (tasks: TaskStore) => OperationAccess) {
    let authority: CodingAuthority | undefined;
    let channel: OperationAccess | undefined;
    try {
      const installed = installCodingSupervisor(options.registry, {
        ready,
        operations: id => authority?.writers.get(id) ?? channel,
        answers: () => authority?.answers,
        publisher: () => authority?.publisher,
        requireTasks() {
          if (!authority) throw new CodingError("Coding session has not opened");
          authority.requireSupervisor(authority.tasks);
          return authority.tasks;
        },
      });
      const gates: CodingClaim[] = [];
      const report = await inspectCoding(storage, installed, claim => gates.push(claim));
      const access: Access = await quarantined(directory) ? { kind: "held", reason: "restored archive" }
        : report.holds.some(namespaceHold) ? { kind: "held", reason: "incomplete history" }
        : { kind: "compatible", registered: installed.registered };
      installed.registered();
      if (access.kind === "held") installed.unregisterSupervisor();
      const harness = await Harness.open(storage, options, BACKGROUND_CONTEXT);
      const tasks = new TaskStore(harness, inference, gates);
      authority = new CodingAuthority(tasks, access, options.now ?? Date.now);
      if (access.kind === "compatible") {
        const bound = operations?.(tasks);
        if (bound?.writer) authority.connectWriter(bound);
        else channel = bound;
      }
      return { harness, tasks, authority };
    } catch (error) {
      await storage.close(BACKGROUND_CONTEXT);
      throw error;
    }
  }
}
