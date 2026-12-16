import { codingDigest } from "../../src/coding/records.js";
import type { QuotaObserver } from "../../src/coding/metering.js";
import type { CodingQuotaRead } from "../../src/generated/CodingQuotaRead.js";
import type { CodingQuotaReport } from "../../src/generated/CodingQuotaReport.js";

export function quotaMeter(now: () => number) {
  const probes: CodingQuotaRead[] = [];
  const providerDigest = codingDigest("billing authority"), containmentDigest = codingDigest("containment authority");
  const evidence = (kind: string, observerDigest = providerDigest) => ({ observerDigest,
    observedAt: now(), expiresAt: now() + 1000, digest: codingDigest([kind, now()]) });
  function report(read: CodingQuotaRead, result: CodingQuotaReport["result"], deltas: CodingQuotaReport["deltas"] = []): CodingQuotaReport {
    return { read, evidence: evidence(result.type), result, deltas };
  }
  const meter: QuotaObserver = {
    timeoutMs: 1000, providerDigest, containmentDigest,
    async observe(read) { return report(read, { type: "active" }); },
    async probe(read) { probes.push(read); return report(read, { type: "reset" }); },
    async quiescence(read) {
      return { read, evidence: evidence("independent fence", containmentDigest), quiescentSince: now(), commandsDrained: true,
        descendantsExited: true, inputsSettled: true, cannotResume: true };
    },
  };
  return { meter, probes, report };
}
