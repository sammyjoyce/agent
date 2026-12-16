import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentNode } from "../generated/AgentNode.js";
import type { AnomalyPage } from "../generated/AnomalyPage.js";
import type { AnomalyRead } from "../generated/AnomalyRead.js";
import type { CodingEndpoint } from "../generated/CodingEndpoint.js";
import type { CodingProfile } from "../generated/CodingProfile.js";
import type { CodingRoute } from "../generated/CodingRoute.js";
import type { HostCommand } from "../generated/HostCommand.js";
import type { HostResult } from "../generated/HostResult.js";
import type { Invalidation } from "../generated/Invalidation.js";
import type { ObservationSubscription } from "../generated/ObservationSubscription.js";
import type { ObservationTarget } from "../generated/ObservationTarget.js";
import type { TerminalProcessState } from "../generated/TerminalProcessState.js";
import type { WorkerRef } from "../generated/WorkerRef.js";

export type ObservationCall = (command: HostCommand, signal: AbortSignal) => Promise<HostResult>;
type Description = Extract<HostResult, { type: "described" }>;
type ReadRequest = { type: "observe"; cursor: 0 | null } | { type: "read_anomaly"; page: AnomalyRead };
type Attempt = Pick<ObservationTarget, "assignment_id" | "writer_generation" | "attempt_id">;
type IncompleteReason = Invalidation | "refused";
type Incomplete = { type: "incomplete"; reason: IncompleteReason };
type Diagnostic = Incomplete | { type: "anomaly"; page: AnomalyPage; next?: () => Promise<Diagnostic> };
type Observation = Incomplete |
  { type: "snapshot"; process: TerminalProcessState; invalidated: Promise<IncompleteReason> };
const uuid = /^(?!00000000-0000-0000-0000-000000000000)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

function fresh(description: Description): boolean {
  const age = Date.now() - description.observed_at_ms;
  return description.rex_api_revision === 18 && age >= 0 && age <= 20_000 &&
    description.available_inspections > 0 && description.available_inspections <= 2 && !description.containment_verified;
}

/** Never derive a live route from a saved AgentNode or enumerate ordinary hosts to place coding work. */
export class CodingObservations {
  private readonly offers = new Map<string, CodingEndpoint>();
  private readonly routes = new Map<string, CodingRoute>();
  constructor(private readonly call?: ObservationCall) {}

  register(node: AgentNode): void {
    this.routes.delete(node.host_id);
    this.offers.delete(node.host_id);
    const offer = node.capabilities;
    if (offer?.coding_version === 1 && offer.coding_endpoint !== undefined) this.offers.set(node.host_id, offer.coding_endpoint);
  }

  connect(online: ReadonlySet<string>, routes: readonly CodingRoute[]): void {
    this.routes.clear();
    for (const id of this.offers.keys()) if (!online.has(id)) this.offers.delete(id);
    for (const route of routes) {
      if (route.version !== 1 || !online.has(route.host_id) || !uuid.test(route.connection_id) || !uuid.test(route.coordinator_id) ||
          !uuid.test(route.endpoint.instance_id) || !/^[0-9a-f]{64}$/u.test(route.endpoint.socket_sha256) ||
          !isDeepStrictEqual(this.offers.get(route.host_id), route.endpoint)) continue;
      this.routes.set(route.host_id, route);
    }
  }

  async describe(hostId: string, profile: CodingProfile, attempt: Attempt, signal: AbortSignal): Promise<Description | undefined> {
    const route = this.routes.get(hostId);
    if (!route || route.profile !== profile || !this.call || signal.aborted) return;
    const target: ObservationTarget = { ...attempt, route, observation_id: randomUUID() };
    const reply = await this.call({ type: "on_node", host_id: hostId, command: { type: "describe", target } }, signal);
    if (reply.type === "described" && !signal.aborted && fresh(reply) && isDeepStrictEqual(target, reply.target) &&
        isDeepStrictEqual(route, this.routes.get(hostId))) return reply;
    return undefined;
  }

  private reader(description: Description, binding: WorkerRef, signal: AbortSignal) {
    const { target } = description;
    const { host_id, session_id, window_id, block_id } = binding;
    const current = () => !signal.aborted && isDeepStrictEqual(this.routes.get(host_id), target.route);
    if (!current() || !fresh(description) || binding.rex_instance_id !== target.route.endpoint.instance_id ||
        !session_id.startsWith("session:") || !uuid.test(session_id.slice(8)) ||
        !window_id.startsWith("window:") || !uuid.test(window_id.slice(7)) ||
        !block_id.startsWith("block:") || !uuid.test(block_id.slice(6))) return;
    const subscription: ObservationSubscription = { target, subscription_id: randomUUID(), session_id, window_id, block_id };
    return async (request: ReadRequest) => {
      if (!current()) return { type: "incomplete", reason: "disconnected" } as const;
      const command = { ...request, subscription };
      const result = await this.call?.({ type: "on_node", host_id, command }, signal);
      if (!current()) return { type: "incomplete", reason: "disconnected" } as const;
      if (result?.type === "failed" && result.delivery === "not_started") return { type: "incomplete", reason: "refused" } as const;
      if (result?.type !== "observed") return { type: "incomplete", reason: "disconnected" } as const;
      const expected = request.type === "observe" ? Number(request.cursor === 0)
        : request.page.type === "next" ? request.page.offset : 0;
      if (!isDeepStrictEqual(subscription, result.subscription) || result.sequence !== expected) {
        return { type: "incomplete", reason: "gap" } as const;
      }
      return result.update;
    };
  }

  async observe(description: Description, binding: WorkerRef, signal: AbortSignal): Promise<Observation> {
    const read = this.reader(description, binding, signal);
    if (!read) return { type: "incomplete", reason: "placement" };
    const snapshot = await read({ type: "observe", cursor: null });
    if (snapshot.type === "incomplete") return snapshot;
    if (snapshot.type !== "snapshot") return { type: "incomplete", reason: "gap" };
    const invalidated = read({ type: "observe", cursor: 0 }).then(
      (next): IncompleteReason => next.type === "incomplete" ? next.reason : "gap", (): Invalidation => "disconnected");
    return { ...snapshot, invalidated };
  }

  async anomaly(description: Description, binding: WorkerRef, request: Pick<AnomalyRead, "offset" | "max_bytes">, signal: AbortSignal): Promise<Diagnostic> {
    const { max_bytes, offset } = request;
    if (description.anomaly_version !== 1 || !Number.isInteger(max_bytes) || max_bytes < 16 || max_bytes > 4096 ||
        (offset !== null && (!Number.isInteger(offset) || offset < 0 || offset > 0xffff_ffff))) return { type: "incomplete", reason: "refused" };
    const read = this.reader(description, binding, signal);
    if (!read) return { type: "incomplete", reason: "placement" };
    const readPage = async (page: AnomalyRead, size?: number): Promise<Diagnostic> => {
      if (!fresh(description)) return { type: "incomplete", reason: "expired" };
      const result = await read({ type: "read_anomaly", page }).catch(() => ({ type: "incomplete", reason: "disconnected" } as const));
      if (result.type === "incomplete") return result;
      if (result.type !== "anomaly") return { type: "incomplete", reason: "gap" };
      const { start, end, total, line_breaks, tail } = result.page;
      if (start !== (page.offset ?? Math.max(0, total - max_bytes)) || (size !== undefined && size !== total) ||
          end < start || end > total || end - start > max_bytes || (end < total && (end === start || page.offset === null)) ||
          line_breaks > end - start || tail.length > 8 || tail.length > end - start || tail.length > line_breaks + 1 ||
          tail.length < Math.min(8, line_breaks)) return { type: "incomplete", reason: "gap" };
      return { type: "anomaly", page: { start, end, total, line_breaks, tail },
        ...(end < total && { next: () => readPage({ type: "next", offset: end, max_bytes }, total) }) };
    };
    return readPage({ type: "start", offset, max_bytes });
  }
}
