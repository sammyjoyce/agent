import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingRoute } from "../generated/CodingRoute.js";
import type { CodingScope } from "../generated/CodingScope.js";
import type { EffectTarget } from "../generated/EffectTarget.js";
import type { HostCommand } from "../generated/HostCommand.js";
import type { HostResult } from "../generated/HostResult.js";
import type { TaskStore } from "../tasks.js";
import { codingDigest, operationKey } from "./records.js";

/** One increment against one exclusive target and one non-renewing capacity reservation. */
export type CounterGrant = Readonly<{
  assignmentId: string; specDigest: string; fingerprint: string; grantRef: string; principal: string;
  revision: number; activation: number;
  writerGeneration: number; factRev: number; payloadDigest: string; budgetRef: string; expiresAt: number;
}>;

export type CounterAccess = {
  readonly tasks: TaskStore;
  readonly route: CodingRoute;
  readonly attemptId: string;
  readonly grant: CounterGrant | undefined;
  readonly closed: AbortSignal;
  /** Run handoff synchronously at emission, after HostRequests has confirmed the owner. */
  call(command: Extract<HostCommand, { type: "on_node" }>, signal: AbortSignal, handoff: () => void): Promise<HostResult>;
};

export function counterTarget(access: CounterAccess, parent: CodingParent, assignment: CodingAssignment, scopes: CodingScope[]) {
  const { grant } = access;
  const targets = scopes.filter(scope => scope.type === "release");
  if (!grant || targets.length !== 1 || !/^[0-9a-f]{64}$/u.test(grant.payloadDigest)) return;
  const target = codingDigest(targets[0]);
  const counterKey = operationKey({ coordinator: parent.cause.coordinator, assignmentId: assignment.id, cause: codingDigest(parent.cause), slot: "counter", target });
  if (assignment.operationKeys.length && (assignment.operationKeys.length !== 1 || assignment.operationKeys[0] !== counterKey)) return;
  return { route: access.route, action: "counter", assignment_id: assignment.id, writer_generation: assignment.writerGeneration,
    attempt_id: access.attemptId, key: counterKey, ordinal: 1, grant_digest: codingDigest(grant), payload_digest: grant.payloadDigest,
    preconditions_digest: codingDigest([parent.fingerprint, parent.grantRef, parent.budgetRef, codingDigest(grant)]), target_digest: target,
    expected_revision: parent.revision } satisfies EffectTarget;
}
