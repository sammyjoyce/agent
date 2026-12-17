import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FeedbackStore } from "../feedback.js";
import type { FeedbackBundle } from "../generated/FeedbackBundle.js";
import type { CodingCaller } from "../generated/CodingCaller.js";
import type { CodingDecisionOffer } from "../generated/CodingDecisionOffer.js";
import type { CodingCommand } from "../generated/CodingCommand.js";
import type { CodingAdmissionPlan } from "../generated/CodingAdmissionPlan.js";
import type { CodingResult } from "../generated/CodingResult.js";
import type { ScheduledOccurrence } from "../generated/ScheduledOccurrence.js";
import type { SourceKey } from "../generated/SourceKey.js";
import type { TaskStore } from "../tasks.js";
import { afterChangeCommit, changeScopes, codingTaskId } from "./admission.js";
import type { AnswerAccess, NativeReceiver } from "./answers.js";
import type { CodingAuthority } from "./authority.js";
import { controlCoding, readCodingWork, respondCodingDecision, type CodingAccess } from "./decisions.js";
import { signalCodingChangeIn } from "./facts.js";
import { operateCoding } from "./operator.js";
import { offerCodingNotice, resumeCodingNotices } from "./notices.js";
import { assignmentIn, codingAssignments, codingDigest, CodingError, codingOpen, parseCoding } from "./records.js";
import type { JobDecision } from "./job-intake.js";
import { legacyOwner, nativeResolver } from "./legacy.js";
import { admitRequestIn } from "./review-disposition.js";
import { UnavailableSourceVersion, type CodingSourceIntake } from "./source-intake.js";

type Lane = Omit<CodingCaller, "identity">;

function sameLane(a: Lane, b: Lane): boolean {
  return a.coordinator === b.coordinator && a.lane === b.lane && a.epoch === b.epoch;
}

function permits(plan: CodingAdmissionPlan, caller: CodingCaller) {
  const { identity } = caller;
  if (plan.origin.type === "chat" && plan.origin.heldTaskId !== undefined && identity.type !== "unixOwner") return false;
  return plan.responders.some(actor => actor.type === "unixOwner" ? identity.type === "unixOwner" :
    identity.type === "peer" && actor.peerId === identity.peerId);
}

function routeKeys({ origin, request }: CodingAdmissionPlan): string[] {
  const { requestId } = request.cause;
  switch (origin.type) {
    case "chat": return [codingDigest(["chat", requestId])];
    case "feedback": return [codingDigest(["feedback", origin.hostId]), codingDigest(["bundle", requestId])];
    case "job": return [codingDigest(["job", origin.jobId]), codingDigest(["occurrence", requestId])];
    case "github": return [codingDigest(["account", origin.account]), codingDigest(["github", origin.account, origin.eventId])];
    default: origin satisfies never; throw new CodingError("Unsupported coding origin");
  }
}

export class CodingIntake {
  private readonly lane: Lane | undefined;
  private readonly localOperator: boolean = false;
  private readonly plans = new Map<string, CodingAdmissionPlan>();
  private readonly holds = new Set<string>();
  private native?: AnswerAccess;

  static async install(tasks: TaskStore, authority: CodingAuthority, startup: unknown, feedback?: FeedbackStore) {
    const intake = new CodingIntake(tasks, authority, startup, feedback);
    const previous = await tasks.session.snapshot(codingOpen, BACKGROUND_CONTEXT);
    const saved = previous?.nativeDispatchExclusions ?? [];
    for (const key of saved) intake.holds.add(key);
    if (!authority.held && intake.holds.size > saved.length) {
      await tasks.session.commit(async tx => {
        authority.requireSupervisor(tasks);
        const open = parseCoding("open", await tx.doc(codingOpen));
        open.nativeDispatchExclusions = [...new Set([...open.nativeDispatchExclusions ?? [], ...intake.holds])];
        parseCoding("open", open);
      }, BACKGROUND_CONTEXT);
    }
    return intake;
  }

  private constructor(private readonly tasks: TaskStore, private readonly authority: CodingAuthority, startup: unknown,
    private readonly feedback?: FeedbackStore) {
    if (startup === undefined) return;
    const { policy, lane, epoch } = parseCoding("startup", structuredClone(startup));
    this.lane = { coordinator: policy.coordinator, lane, epoch };
    this.localOperator = policy.localOperator === true;
    const pins = new Set<string>();
    for (const plan of policy.plans) {
      const { request, change, origin } = plan;
      const parentId = codingTaskId(request.cause);
      const key = origin.type === "chat" || origin.type === "feedback" ? request.cause.requestId : codingDigest([origin.type, request.cause.requestId]);
      if (request.cause.coordinator !== policy.coordinator || request.cause.origin !== origin.type ||
          plan.observedAt >= plan.expiresAt || this.plans.has(parentId) || pins.has(key)) {
        throw new CodingError("Invalid or ambiguous coding policy");
      }
      changeScopes(request, change);
      pins.add(key);
      this.plans.set(parentId, plan);
      for (const key of routeKeys(plan)) this.holds.add(key);
    }
    const rules = policy.nativeRules ?? [];
    for (const rule of rules) if (rule.permission.type === "legacy") this.holds.add(legacyOwner(rule.taskId));
    tasks.useLegacyPolicy(authority, nativeResolver(rules, authority));
  }

  async connectNative(receiver: NativeReceiver) {
    const { authority, tasks, lane } = this;
    if (!lane) throw new CodingError("No native decision lane");
    const access: AnswerAccess = {
      authority, tasks, closed: receiver.closed, timeoutMs: receiver.timeoutMs,
      current: id => {
        const plan = this.plans.get(id);
        if (!plan || !plan.responders.length || receiver.closed.aborted || !this.audienceOpen(plan)) return;
        const { cause, isolation, destination } = plan.request;
        return { ...lane, principal: cause.principal, isolation, destination };
      },
      answerGrant: (id, fingerprint) => this.grantFor("answer", id, fingerprint),
      currentOffer: key => {
        const offer = receiver.currentOffer(key);
        const plan = offer && this.plans.get(offer.parentId);
        if (plan && offer.head === plan.change.head && this.audienceOpen(plan) && !receiver.closed.aborted) return offer;
      },
      currentTarget: key => receiver.currentTarget(key),
      prepare: (subject, signal) => receiver.prepare(subject, signal),
      apply: (take, signal) => receiver.apply(take, signal),
      inspect: (key, signal) => receiver.inspect(key, signal),
    };
    authority.connectAnswers(access);
    this.native = access;
    await resumeCodingNotices(tasks, access);
    const open = await tasks.session.snapshot(codingOpen, BACKGROUND_CONTEXT);
    for (const id of open?.assignments ?? []) {
      const saved = await codingAssignments.get(tasks.session, id);
      if (!saved || !access.current(saved.parentId) || !saved.decisions?.some(d => d.answer && d.answer.delivery.type !== "resolved")) continue;
      await tasks.session.commit(async tx => {
        const assignment = await assignmentIn(tx, id);
        await signalCodingChangeIn(tx, assignment);
      }, BACKGROUND_CONTEXT);
    }
    tasks.session.resume();
    return (offer: CodingDecisionOffer) => offerCodingNotice(tasks, access, offer);
  }

  get hasHolds() { return this.holds.size > 0; }

  reservedInput(id: string) {
    return this.hasHolds && this.holds.has(codingDigest(["chat", id]));
  }

  reservedFeedback(bundle: FeedbackBundle) {
    return this.holds.has(codingDigest(["feedback", bundle.context.origin_host_id])) || this.holds.has(codingDigest(["bundle", bundle.id]));
  }

  private audienceOpen(plan: CodingAdmissionPlan) {
    return plan.observedAt <= this.authority.now();
  }

  private grantFor(use: "answer" | "admission", id: string, fingerprint: string) {
    const plan = this.plans.get(id);
    if (!plan || codingDigest([plan.request, plan.change]) !== fingerprint) return;
    const allowed = use === "answer" ? this.audienceOpen(plan) : this.authority.admissionFresh(plan);
    if (allowed) return plan.request.grantRef;
  }

  private access(caller: CodingCaller): CodingAccess {
    const lane = this.lane;
    if (!lane || !sameLane(caller, lane)) throw new CodingError("Unknown coding lane");
    const allowed = (plan: CodingAdmissionPlan) => permits(plan, caller) && this.audienceOpen(plan);
    if (![...this.plans.values()].some(allowed)) throw new CodingError("No coding audience");
    return {
      authority: this.authority,
      current: id => {
        const plan = this.plans.get(id);
        if (!plan || !allowed(plan)) return;
        const { isolation, destination, cause } = plan.request;
        return { ...lane, principal: cause.principal, isolation, destination };
      },
      admissionGrant: (id, fingerprint) => this.grantFor("admission", id, fingerprint),
      currentQuestion: (parent, offer) => {
        const { assignmentId, producer, turnId, nativeRequestId } = offer;
        const live = this.native?.currentOffer({ assignmentId, producer: { ...producer }, turnId, nativeRequestId });
        return !!live && codingDigest(live) === codingDigest(offer) && this.grantFor("answer", parent.objectiveId, parent.fingerprint) === parent.grantRef;
      },
    };
  }

  async run(authenticated: CodingCaller, command: CodingCommand): Promise<CodingResult> {
    const caller = structuredClone(authenticated);
    const access = this.access(caller);
    const { coordinator, lane, epoch } = caller;
    switch (command.type) {
      case "operate": {
        if (!this.localOperator || caller.identity.type !== "unixOwner" || !sameLane(caller, command)) {
          throw new CodingError("Coding scope control requires the local operator");
        }
        const resolveScope = (id: string) => {
          const selected = [...this.plans.values()].filter(plan => plan.request.cause.requestId === id);
          const [plan] = selected;
          if (!plan || selected.length !== 1 || !access.current(codingTaskId(plan.request.cause))) throw new CodingError("Unauthorized coding scope");
          return changeScopes(plan.request, plan.change);
        };
        return { type: "operate", outcome: await operateCoding(this.tasks, this.authority, command.action, resolveScope) };
      }
      case "inspect": {
        const work = await readCodingWork(this.tasks, access);
        if (work.some(item => !access.current(item.parentId))) throw new CodingError("Coding audience expired");
        return { type: "inspect", coordinator, lane, epoch, work };
      }
      case "control": return { type: "control", controlVersion: await controlCoding(this.tasks, access, command.input) };
      case "respondDecision": return { type: "respondDecision", ...await respondCodingDecision(this.tasks, access, command.input) };
      case "request": {
        const plan = [...this.plans.values()].find(item => (item.origin.type === "chat" || item.origin.type === "feedback") &&
          item.request.cause.requestId === command.requestId);
        if (!plan || !sameLane(caller, command) || !permits(plan, caller) || !this.authority.admissionFresh(plan) ||
            command.project !== (plan.origin.type === "chat" ? plan.origin.project : plan.change.baseRepositoryId) ||
            command.head !== plan.change.head || command.effect !== plan.change.intent ||
            command.digest !== codingDigest(["agent.coding.plan", 1, plan.origin, plan.request, plan.change])) {
          throw new CodingError("No matching coding plan");
        }
        if (plan.origin.type === "feedback") {
          const bundle = await this.feedback?.read(command.requestId);
          if (!bundle || bundle.context.origin_host_id !== plan.origin.hostId || codingDigest(bundle) !== plan.origin.digest ||
              bundle.context.conversation_id !== plan.request.destination) throw new CodingError("Feedback is not bound to this plan");
        }
        return { type: "request", match: await this.admit(plan, access, caller) };
      }
      default: command satisfies never; throw new CodingError("Unsupported coding command");
    }
  }

  private async admit(plan: CodingAdmissionPlan, access: CodingAccess, caller: CodingCaller) {
    await this.tasks.prepare();
    const saved = await this.tasks.session.commit(async tx => {
      if (!this.authority.admissionFresh(plan)) throw new CodingError("Stale coding observation");
      const stage = await admitRequestIn(tx, this.tasks, plan, { authority: this.authority, caller, plans: this.plans });
      const match = stage.result.type === "replayed" ? stage.result.original : stage.result;
      if (!this.authority.admissionFresh(plan) || ("parentId" in match && !access.current(match.parentId))) throw new CodingError("Coding authority changed");
      return { stage, match };
    }, BACKGROUND_CONTEXT, { persistence: { kind: "immediate" } });
    afterChangeCommit(this.tasks, saved.stage);
    return saved.match;
  }

  async job(occurrence: ScheduledOccurrence): Promise<JobDecision> {
    const { job, id, schedule_id } = occurrence;
    const pins = [...this.plans.values()].filter(({ origin }) => origin.type === "job" && origin.jobId === job.id);
    if (!this.holds.has(codingDigest(["job", job.id])) && !this.holds.has(codingDigest(["occurrence", id]))) {
      return { type: "native", stillPermitted: () => true };
    }
    const plan = pins.find(item => item.request.cause.requestId === id);
    if (this.authority.held || !plan || plan.origin.type !== "job" || plan.origin.scheduleId !== schedule_id ||
        plan.origin.digest !== codingDigest(job) || !this.authority.admissionFresh(plan)) return { type: "held" };
    return { type: "managed", authority: this.authority, request: structuredClone(plan.request), change: structuredClone(plan.change),
      stillPermitted: () => this.authority.admissionFresh(plan) };
  }

  source(source: SourceKey): CodingSourceIntake | undefined {
    if (source.provider !== "github") return;
    const plans = [...this.plans.values()].filter(plan => plan.origin.type === "github" && plan.origin.account === source.account);
    if (!this.holds.has(codingDigest(["account", source.account]))) return;
    return {
      source, authority: this.authority,
      resolve: async event => {
        const entries = plans.filter(({ origin }) => origin.type === "github" && origin.eventId === event.id);
        if (!this.holds.has(codingDigest(["github", source.account, event.id]))) return;
        const versions = entries.filter(({ origin }) => origin.type === "github" && origin.version === event.version);
        if (!versions.length) throw new UnavailableSourceVersion("Unresolved source version");
        const matches = versions.filter(({ origin }) => origin.type === "github" && origin.digest === codingDigest(event));
        if (matches.length !== 1 || !matches[0]) throw new CodingError("Unresolved source version");
        const { request, change } = matches[0];
        return { request, change };
      },
      current: (event, resolved) => {
        const plan = this.plans.get(codingTaskId(resolved.request.cause));
        return !!plan && plan.origin.type === "github" && plan.origin.account === source.account && plan.origin.eventId === event.id &&
          plan.origin.version === event.version && plan.origin.digest === codingDigest(event) && this.authority.admissionFresh(plan) &&
          codingDigest([plan.request, plan.change]) === codingDigest([resolved.request, resolved.change]);
      },
    };
  }
}
