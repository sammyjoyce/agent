import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { isDeepStrictEqual } from "node:util";
import type { CodingAudience } from "../generated/CodingAudience.js";
import type { CodingDecisionOffer } from "../generated/CodingDecisionOffer.js";
import type { TaskStore } from "../tasks.js";
import { offerCodingDecision, publishCodingNotice, type CodingAccess } from "./decisions.js";
import { codingAssignments, codingOpen, parseCoding } from "./records.js";

/** Look up the independently authenticated live request, never an echo of a client payload. */
export type CodingNoticeAccess = CodingAccess & {
  currentOffer(key: Pick<CodingDecisionOffer, "assignmentId" | "producer" | "turnId" | "nativeRequestId">): CodingDecisionOffer | undefined;
};

function boundAccess(access: CodingNoticeAccess, audience: CodingAudience, offer: CodingDecisionOffer): CodingAccess {
  const { assignmentId, producer, turnId, nativeRequestId } = offer;
  return { authority: access.authority, current(parentId) {
    if (parentId !== offer.parentId || !isDeepStrictEqual(access.current(parentId), audience)) return;
    const live = access.currentOffer({ assignmentId, producer: { ...producer }, turnId, nativeRequestId });
    if (isDeepStrictEqual(live, offer)) return audience;
  } };
}

/** Pi requires notice admission and the supervisor signal in separate commits. The episode survives either interruption. */
export async function offerCodingNotice(tasks: TaskStore, access: CodingNoticeAccess, input: CodingDecisionOffer): Promise<string> {
  access.authority.requireSupervisor(tasks);
  const offer = parseCoding("offer", structuredClone(input));
  const audience = parseCoding("audience", structuredClone(access.current(offer.parentId)));
  const bound = boundAccess(access, audience, offer);
  const id = await offerCodingDecision(tasks, bound, offer);
  await publishCodingNotice(tasks, bound, await tasks.conversation(audience.destination), offer.assignmentId, id);
  return id;
}

/** Reconcile missing displays after native reconnect. Pi owns already admitted drafts, including queued writes. */
export async function resumeCodingNotices(tasks: TaskStore, access: CodingNoticeAccess): Promise<void> {
  access.authority.requireSupervisor(tasks);
  const open = await tasks.session.snapshot(codingOpen, context);
  if (!open) return;
  for (const id of parseCoding("open", open).assignments) {
    const saved = await codingAssignments.get(tasks.session, id);
    // Admission reserves every sibling ID before its supervisor seeds the document.
    if (saved === undefined) continue;
    const assignment = parseCoding("assignment", saved);
    for (const decision of assignment.decisions ?? []) {
      const { audience, offer } = decision;
      if (decision.noticeSubmissionId || decision.answer || decision.closed || offer.expiresAt <= access.authority.now()) continue;
      const bound = boundAccess(access, audience, offer);
      if (!bound.current(assignment.parentId)) continue;
      await publishCodingNotice(tasks, bound, await tasks.conversation(audience.destination), id, decision.id);
    }
  }
}
