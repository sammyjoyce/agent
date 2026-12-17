import { defineDocFamily, ROOT_CONVERSATION_ID, type Tx } from "@earendil-works/pi-durable";
import type { CodingAdmissionPlan } from "../generated/CodingAdmissionPlan.js";
import type { CodingCaller } from "../generated/CodingCaller.js";
import type { TaskStore } from "../tasks.js";
import { admitChangeIn } from "./admission.js";
import type { CodingAuthority } from "./authority.js";
import { codingDigest, CodingError } from "./records.js";

type Approval = { approvedBy: CodingCaller; approvedAt: number; plan: CodingAdmissionPlan; parentId: string };

/** Private audit evidence, never a permit for the predecessor or a publication grant. */
export const ReviewDisposition = defineDocFamily<{ approval?: Approval }, null>({
  kind: "agent.task.review_disposition", scope: "session", family: true, version: 1,
  initial: () => ({}), checkpointWhen: () => true,
});

// Coding causes include the principal but not the predecessor. Bind the one-shot ID across both changes.
const ReviewRequest = defineDocFamily<{ heldTaskId?: string }, null>({
  kind: "agent.task.review_request", scope: "session", family: true, version: 1,
  initial: () => ({}), checkpointWhen: () => true,
});

type RequestAccess = { authority: CodingAuthority; caller: CodingCaller; plans: ReadonlyMap<string, CodingAdmissionPlan> };

export async function admitRequestIn(tx: Tx, tasks: TaskStore, plan: CodingAdmissionPlan, { authority, caller, plans }: RequestAccess) {
  const { origin, request, change } = plan, { requestId } = request.cause;
  const heldTaskId = origin.type === "chat" ? origin.heldTaskId : undefined;
  const pin = await tx.doc(ReviewRequest, requestId, null);
  if (pin.heldTaskId !== undefined && pin.heldTaskId !== heldTaskId) throw new CodingError("Review request already bound");
  if (heldTaskId === undefined) return admitChangeIn(tx, tasks, authority, request, change);

  // The managed lane resolves an opaque checkout identity. A native workspace path is never a handoff.
  if (caller.identity.type !== "unixOwner" || request.mode !== "codingOnly" || request.isolation !== "private" ||
      request.destination !== ROOT_CONVERSATION_ID.toString() || !change.pullNumber || change.state !== "open" ||
      !/^[A-Za-z0-9][A-Za-z0-9.:@_-]*$/u.test(change.checkout) || await tx.submissionByRequest(ROOT_CONVERSATION_ID, requestId) ||
      !await tasks.isHeldReviewIn(tx, heldTaskId)) throw new CodingError("Review disposition requires an isolated owner request for a held task");

  const receipt = await tx.doc(ReviewDisposition, heldTaskId, null);
  const previous = receipt.approval;
  if (previous && (pin.heldTaskId !== heldTaskId || previous.approvedBy.identity.type !== caller.identity.type ||
      codingDigest(previous.plan) !== codingDigest(plan))) throw new CodingError("Held task already has a disposition");

  const stage = await admitChangeIn(tx, tasks, authority, request, change);
  const { result } = stage;
  if (previous) {
    if (result.type !== "replayed" || !("parentId" in result.original) || result.original.parentId !== previous.parentId) {
      throw new CodingError("Missing review admission");
    }
    return stage;
  }
  if (pin.heldTaskId !== undefined || (result.type === "replayed" && "parentId" in result.original)) {
    throw new CodingError("Cannot rebind an earlier admission to a held task");
  }
  if (!("parentId" in result)) return stage;
  if (result.type === "joined") {
    const lead = plans.get(result.parentId), parent = (await tasks.codingIn(tx, result.parentId))?.parent;
    // Ordinary repair joins can move the head or add a checkout. Only an exact, still-authorized root may accept this link.
    if (result.parentId === heldTaskId || !parent || parent.intake?.length !== 2 || !lead || !authority.admissionFresh(lead) ||
        origin.type !== "chat" || lead.origin.type !== "chat" || lead.origin.project !== origin.project || lead.origin.heldTaskId !== undefined ||
        parent.fingerprint !== codingDigest([lead.request, lead.change]) ||
        parent.fingerprint !== codingDigest([{ ...request, cause: parent.cause }, change])) {
      throw new CodingError("Existing writer does not match the approved review plan");
    }
  }
  pin.heldTaskId = heldTaskId;
  receipt.approval = { approvedBy: caller, approvedAt: authority.now(), plan, parentId: result.parentId };
  return stage;
}
