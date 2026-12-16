import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { CodingChange } from "../generated/CodingChange.js";
import type { CodingRequest } from "../generated/CodingRequest.js";
import type { SourceEvent } from "../generated/SourceEvent.js";
import type { SourceKey } from "../generated/SourceKey.js";
import type { CodingAuthority } from "./authority.js";
import { causeKey } from "./changes.js";
import { CodingError, codingDigest } from "./records.js";

export class UnavailableSourceVersion extends CodingError {}

export type ResolvedSource = { request: CodingRequest; change: CodingChange };

/** Installed only for one authenticated, owner-filtered account. Undefined means ordinary, not failed discovery. */
export type CodingSourceIntake = {
  readonly authority: CodingAuthority;
  readonly source: SourceKey;
  resolve(event: SourceEvent): Promise<ResolvedSource | undefined>;
  /** Recheck local authorization and the exact observation at commit, without I/O. */
  current(event: SourceEvent, resolved: ResolvedSource): boolean;
};

export type CodingSourceReceipt = { type: "coding"; status: "pending" | "linked" | "held" | "obsolete"; key: string; binding: string };

export type WebhookPolicy = { forge: string; installationId: string; repositoryId: string; secret: Uint8Array };
export type SignedWebhook = { body: Uint8Array; signature: string };

const id = Type.String({ minLength: 1, maxLength: 256, pattern: "^[a-zA-Z0-9:_.-]+$" });
const notice = Type.Object({ deliveryId: id, installationId: id, repositoryId: id, pullNumber: Type.Integer({ minimum: 1, maximum: 0xffff_ffff }),
  head: Type.String({ pattern: "^(?:[0-9a-f]{40}|[0-9a-f]{64})$" }), evidenceId: id, evidenceVersion: id }, { additionalProperties: false });

/** Local fixture format. The delivery ID is signed, not an unauthenticated request header. */
export function verifyWebhook(source: SourceKey, policy: WebhookPolicy, { body, signature }: SignedWebhook) {
  if (!policy.secret.byteLength || !body.byteLength || body.byteLength > 64 * 1024 || !/^sha256=[a-f0-9]{64}$/u.test(signature)) {
    throw new CodingError("Invalid webhook envelope");
  }
  const bytes = Buffer.from(body);
  const expected = createHmac("sha256", policy.secret).update(bytes).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) throw new CodingError("Invalid webhook signature");
  let input: unknown;
  try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new CodingError("Malformed webhook delivery"); }
  if (!Check(notice, input) || input.installationId !== policy.installationId || input.repositoryId !== policy.repositoryId) {
    throw new CodingError("Webhook delivery is outside the authorized installation or repository");
  }
  const id = "webhook:" + input.deliveryId;
  const event: SourceEvent = { id, version: createHash("sha256").update(bytes).digest("hex"), source: { provider: source.provider, account: source.account, thread_id: id },
    title: "Authenticated change notification", text: "Resolve the signed delivery independently." };
  return { event, key: "webhook:" + codingDigest([policy.forge, input.deliveryId]), forge: policy.forge, notice: input };
}

export type VerifiedWebhook = ReturnType<typeof verifyWebhook>;

export async function resolveSource(intake: CodingSourceIntake, event: SourceEvent, delivery?: VerifiedWebhook) {
  const resolved = structuredClone(await intake.resolve(structuredClone(event)));
  if (resolved === undefined) {
    if (delivery) throw new CodingError("Webhook delivery has no authorized finding");
    return;
  }
  const { change, request } = resolved;
  if (!change.pullNumber) throw new CodingError("Source finding requires a resolved pull request");
  if (delivery) {
    const { notice } = delivery;
    if (change.forge !== delivery.forge || change.baseRepositoryId !== notice.repositoryId || change.pullNumber !== notice.pullNumber ||
        change.head !== notice.head || change.evidenceId !== notice.evidenceId || change.evidenceVersion !== notice.evidenceVersion) {
      throw new CodingError("Webhook does not match the current authorized finding");
    }
  }
  // A pending review can become obsolete. Bind the finding and plan, not the PR's mutable open/merged state.
  const { state: _state, ...finding } = change;
  return { event, resolved, key: causeKey(request.cause), binding: codingDigest([request, finding]) };
}

export type SourceFinding = NonNullable<Awaited<ReturnType<typeof resolveSource>>>;
