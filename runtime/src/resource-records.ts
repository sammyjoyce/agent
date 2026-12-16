import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { CleanupPlan } from "./generated/CleanupPlan.js";
import type { CleanupReceipt } from "./generated/CleanupReceipt.js";
import type { ResourceRecord } from "./generated/ResourceRecord.js";

export type OwnedResource = { record: ResourceRecord; plan: CleanupPlan | null; receipt: CleanupReceipt | null; superseded?: CleanupReceipt[] };
export const Resources = defineDoc<{ resources: OwnedResource[] }>({
  kind: "agent.resources", scope: "session", version: 1,
  initial: () => ({ resources: [] }), checkpointWhen: () => true,
});

export async function resourceEntryIn(tx: Tx, id: string) {
  return (await tx.doc(Resources)).resources.find(item => item.record.id === id);
}

export async function ownedResourcesIn(tx: Tx, parentId: string) {
  return (await tx.doc(Resources)).resources.map(item => item.record).filter(record => record.task_id === parentId);
}
