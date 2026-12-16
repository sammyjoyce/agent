import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { codingDigest } from "../../src/coding/records.js";
import { readCodingResolutionSubjectDigest } from "../../src/coding/resolution.js";
import type { CodingProofs } from "../../src/coding/proofs.js";
import type { CodingResourceDisposition } from "../../src/generated/CodingResourceDisposition.js";
import type { CodingSettlement } from "../../src/generated/CodingSettlement.js";
import type { openCoding } from "./coding-runtime.js";

export async function settlement(app: Pick<Awaited<ReturnType<typeof openCoding>>, "tasks" | "authority">, parentId: string, proofs: CodingProofs,
  result: CodingSettlement["result"], publication: CodingSettlement["publication"], decisions: CodingResourceDisposition[] = []) {
  const { tasks, authority } = app;
  const subjectDigest = await readCodingResolutionSubjectDigest(tasks, authority, parentId, decisions);
  const destination = await tasks.session.commit(async tx => (await tasks.codingIn(tx, parentId))?.parent.destination, BACKGROUND_CONTEXT);
  if (!destination) throw new Error("Missing settlement destination");
  const quiescence = [subjectDigest, "empty process tree"], delivery = [subjectDigest, destination, result.resultId, result.artifactDigest, publication];
  const evidence = new Map([quiescence, delivery].map(record => [codingDigest(record), Buffer.from(JSON.stringify(record))]));
  const observation: CodingSettlement = { subjectDigest, destination, publication, result, observer: "inventory-reader",
    observedAt: authority.now(), expiresAt: authority.now() + 30_000, writersQuiescent: true, descendantsQuiescent: true, inputsSettled: true,
    quiescenceDigest: codingDigest(quiescence), deliveryDigest: codingDigest(delivery) };
  const channel = new AbortController();
  const reads = { proofs, closed: channel.signal, evidence: (digest: string) => evidence.get(digest), current: (id: string) => id === parentId ? observation : undefined };
  const access = authority.installResolution(reads);
  const resolve = () => tasks.resolveCodingProducer(parentId, subjectDigest, decisions, access);
  return { observation, access, reads, resolve, channel, subjectDigest };
}
