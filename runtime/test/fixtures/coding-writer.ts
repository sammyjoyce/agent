import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { admitChange, changeScopes, codingTaskId } from "../../src/coding/admission.js";
import { intakeProducer, signalCodingChangeIn } from "../../src/coding/facts.js";
import type { QuotaRequest } from "../../src/coding/quota.js";
import { assignmentIn, codingDigest, codingOperations, parseCoding } from "../../src/coding/records.js";
import { beginCodingDrain, completeCodingDrain } from "../../src/coding/scopes.js";
import { digest, uuid, writerPayloadDigest, WriterPolicy, writerTargets, type WriterAccess, type WriterAction, type WriterOffer } from "../../src/coding/writer.js";
import type { OwnerGate } from "../../src/failover/owner-gate.js";
import type { CodingChange } from "../../src/generated/CodingChange.js";
import type { CodingRoute } from "../../src/generated/CodingRoute.js";
import type { EffectTarget } from "../../src/generated/EffectTarget.js";
import { HostRequests } from "../../src/tools.js";
import { FakeClock } from "./background-runtime.js";
import { openCoding, request } from "./coding-runtime.js";

const hash = Type.String({ pattern: digest.source });
const planSchema = Type.Object({
  launch_id: Type.String({ pattern: uuid.source }), session_id: Type.Optional(Type.String({ pattern: uuid.source })),
  expires_at_ms: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  head: Type.Optional(Type.String({ pattern: "^(?:[0-9a-f]{40}|[0-9a-f]{64})$" })), request_id: Type.Optional(Type.String({ minLength: 1 })),
  place_link: hash, start_pi: hash, pi_prompt: hash, pi_steer: Type.Optional(hash), pi_follow_up: Type.Optional(hash),
}, { additionalProperties: false });
export type WriterPlan = Static<typeof planSchema>;

export function parseWriterPlan(input: unknown): WriterPlan {
  assert.ok(Check(planSchema, input) && !(input.pi_steer && input.pi_follow_up), "Invalid private Pi plan");
  return Object.freeze({ ...input });
}

export function writerPlan(route: CodingRoute, input: WriterPlan, project = "writer") {
  const plan = parseWriterPlan(input);
  const change: CodingChange = { forge: "example.invalid", baseRepositoryId: project, headRepositoryId: project, baseRef: "main",
    branch: "feature", checkout: "private-checkout", pullNumber: 12, head: plan.head ?? "a".repeat(40), partition: "private",
    intent: "repair", evidenceId: "writer-check", evidenceVersion: "1", state: "open" };
  const admission = request(plan.request_id ?? "writer-once", project);
  if (project !== "writer") {
    change.checkout = "checkout-" + project;
    admission.budgetRef = "budget-" + project;
  }
  admission.cause.coordinator = route.coordinator_id;
  const [member] = admission.assignments;
  assert.ok(member);
  member.subject = change.head;
  member.deadline = plan.expires_at_ms;
  member.scopes.push({ type: "pool", key: admission.budgetRef });
  const scopes = changeScopes(admission, change);
  const parentId = codingTaskId(admission.cause);
  const assignmentId = codingDigest(["agent.coding.assignment", 1, parentId, member.slot]);
  const correction = plan.pi_steer ? { pi_steer: writerPayloadDigest(plan.pi_steer) }
    : plan.pi_follow_up ? { pi_follow_up: writerPayloadDigest(plan.pi_follow_up) } : {};
  const offer: WriterOffer = Object.freeze({ assignmentId, specDigest: codingDigest({ ...member, scopes, producers: [...member.producers, intakeProducer] }),
    principal: admission.cause.principal, grantRef: admission.grantRef, fingerprint: codingDigest([admission, change]),
    revision: 1, activation: 1, writerGeneration: 1, factRev: 1, budgetRef: admission.budgetRef, expiresAt: plan.expires_at_ms,
    cause: codingDigest(admission.cause), destination: admission.destination, isolation: admission.isolation,
    checkout: codingDigest({ type: "checkout", key: change.checkout }), launchId: plan.launch_id,
    quota: { pool: { pool: "writers", route: "primary", hard: true, agingMs: 1000, limit: 100 },
      grant: { assignmentId, attempt: plan.launch_id, grantRef: admission.grantRef, budgetRef: admission.budgetRef, requestedModel: "writer-fixture",
        effort: "medium", reviewer: "independent", reserve: 60, expiresAt: plan.expires_at_ms } },
    ...(plan.session_id && { sessionId: plan.session_id }), place_link: writerPayloadDigest(plan.place_link),
    start_pi: writerPayloadDigest(plan.start_pi), pi_prompt: writerPayloadDigest(plan.pi_prompt), ...correction });
  return { admission, change, scopes, parentId, assignmentId, offer, targets: writerTargets(structuredClone(route), offer) };
}

type Capacity = Pick<QuotaRequest, "observation">;

type Options = {
  route: CodingRoute;
  plan: WriterPlan;
  successor?: Pick<WriterOffer, "writerGeneration" | "factRev" | "pickup">;
  mode: "fresh" | "reopen" | "inspect";
  meter?: WriterAccess["meter"];
  action?: WriterAction;
  approve?: (action: WriterAction) => EffectTarget | undefined;
  capacity?: (view: Capacity) => Capacity | undefined;
  emit: ConstructorParameters<typeof HostRequests>[0];
  requestId: number;
  gate?: OwnerGate;
  clock?: FakeClock;
  ready?: Parameters<typeof openCoding>[2];
  storage?: Parameters<typeof openCoding>[5];
};

class WallClock extends FakeClock {
  override readonly now = Date.now;
}

export async function openWriter(directory: string, options: Options) {
  assert.ok(options.route.owner_epoch === null || options.gate, "Enrolled writer requires an owner gate");
  const plan = writerPlan(options.route, options.plan);
  if (options.successor) {
    plan.offer = Object.freeze({ ...plan.offer, ...options.successor });
    plan.targets = writerTargets(options.route, plan.offer);
  }
  const { mode, action, approve } = options;
  const grants = structuredClone(plan.targets);
  const { pool, grant } = plan.offer.quota;
  const observedAt = options.clock?.now() ?? Date.now();
  const capacity: Capacity = {
    observation: { pool: pool.pool, route: pool.route, attempt: grant.attempt, budgetRef: grant.budgetRef,
      effectiveModel: grant.requestedModel, available: grant.reserve, enforced: true, observedAt, expiresAt: observedAt + 120_000 },
  };
  const writer = new WriterPolicy(options.route, plan.offer, step => {
    if (mode === "inspect" || (action && action !== step)) return;
    return approve ? approve(step) : grants.find(target => target.action === step);
  }, () => options.capacity ? options.capacity(capacity) : capacity);
  const stopped = new AbortController();
  const hosts = new HostRequests(options.emit, undefined, options.gate);
  const app = await openCoding(directory, options.clock ?? new WallClock(), options.ready, undefined, (tasks): WriterAccess => ({
    tasks, get route() { return options.route; }, attemptId: plan.offer.launchId, closed: stopped.signal, grant: undefined, writer,
    ...(options.meter && { meter: options.meter }),
    call(command, signal, handoff) { return hosts.call(options.requestId, command, signal, handoff); },
  }), options.storage);
  let ordinal = 1;
  async function start() {
    app.authority.requireSupervisor(app.tasks);
    if (mode === "fresh") {
      const drain = await beginCodingDrain(app.tasks, app.authority, plan.scopes);
      await completeCodingDrain(app.tasks, app.authority, drain, {
        token: drain.token, inventoryRef: "disposable-writer", observedAt: Date.now(), quiescent: true,
      });
      const result = await admitChange(app.tasks, app.authority, plan.admission, plan.change);
      assert.deepEqual(result, { type: "created", parentId: plan.parentId, assignmentId: plan.assignmentId });
    } else {
      await app.session.commit(async tx => {
        const assignment = await assignmentIn(tx, plan.assignmentId);
        assert.equal(assignment.parentId, plan.parentId);
        assert.ok(assignment.route.type === "current");
        ordinal = assignment.route.ordinal + 1;
        if (assignment.route.arm) await signalCodingChangeIn(tx, assignment);
      }, context);
      app.session.resume();
    }
  }
  async function operations() {
    const { operationKeys } = await app.assignment(plan.assignmentId);
    return Promise.all(operationKeys.map(async key => parseCoding("operation", await codingOperations.get(app.session, key))));
  }
  return { ...app, ...plan, hosts, start, operations, revoke: () => stopped.abort(),
    settled: () => app.parked(plan.assignmentId, 1, ordinal) };
}
