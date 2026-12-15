import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { codingTaskId } from "../../src/coding/admission.js";
import type { CounterGrant } from "../../src/coding/counter.js";
import { codingDigest, codingOperations, parseCoding } from "../../src/coding/records.js";
import type { OwnerGate } from "../../src/failover/owner-gate.js";
import type { CodingRoute } from "../../src/generated/CodingRoute.js";
import { HostRequests } from "../../src/tools.js";
import { FakeClock } from "./background-runtime.js";
import { openCoding, request } from "./coding-runtime.js";

type Options = {
  route: CodingRoute;
  attemptId?: string;
  emit: ConstructorParameters<typeof HostRequests>[0];
  requestId: number;
  gate?: OwnerGate;
  cancel?: ConstructorParameters<typeof HostRequests>[1];
  clock?: FakeClock;
  ready?: Parameters<typeof openCoding>[2];
  wrap?: Parameters<typeof openCoding>[5];
  inspectOnly?: boolean;
};

class WallClock extends FakeClock {
  override readonly now = Date.now;
}

export function counterPlan(route: CodingRoute, attemptId: string = randomUUID()) {
  const input = request("counter-once", "counter");
  input.cause.coordinator = route.coordinator_id;
  input.budgetRef = "counter-capacity";
  const member = input.assignments[0];
  assert.ok(member);
  member.scopes.push({ type: "release", key: "disposable-counter" }, { type: "pool", key: input.budgetRef });
  const parentId = codingTaskId(input.cause);
  const assignmentId = codingDigest(["agent.coding.assignment", 1, parentId, member.slot]);
  const grant: CounterGrant = Object.freeze({ assignmentId, specDigest: codingDigest(member), principal: input.cause.principal,
    grantRef: input.grantRef, fingerprint: codingDigest(input),
    revision: 1, activation: 1, writerGeneration: 1, factRev: 0, payloadDigest: codingDigest(["increment", 1]),
    budgetRef: input.budgetRef, expiresAt: Date.UTC(2099, 0, 1) });
  return { input, parentId, assignmentId, attemptId, grant };
}

/** Test-only transport. The caller supplies the broker's route and answers frames through hosts.reply. */
export async function openCounter(directory: string, options: Options) {
  assert.ok(options.route.owner_epoch === null || options.gate, "Enrolled counter requires an owner gate");
  const plan = counterPlan(options.route, options.attemptId);
  const stopped = new AbortController();
  const hosts = new HostRequests(options.emit, options.cancel, options.gate);
  const app = await openCoding(directory, options.clock ?? new WallClock(), options.ready, undefined, tasks => ({
    tasks, get route() { return options.route; }, attemptId: plan.attemptId, closed: stopped.signal,
    grant: options.inspectOnly ? undefined : plan.grant,
    call(command, signal, handoff) {
      return hosts.call(options.requestId, command, signal, handoff);
    },
  }), options.wrap);
  async function operation() {
    const { operationKeys } = await app.assignment(plan.assignmentId);
    assert.equal(operationKeys.length, 1);
    const key = operationKeys[0]; assert.ok(key);
    return parseCoding("operation", await codingOperations.get(app.session, key));
  }
  return { ...app, ...plan, hosts, operation, revoke: () => stopped.abort() };
}
