import type { ProofTrust } from "../src/coding/authority.js";
import type { CodingTrustInputs } from "../src/generated/CodingTrustInputs.js";

type Reject<T extends false> = T;
type PublicShape<T> = Pick<T, keyof T>;

export type UntrustedInputs = [
  Reject<PublicShape<ProofTrust> extends ProofTrust ? true : false>,
  Reject<CodingTrustInputs["policy"] extends ReturnType<ProofTrust["policy"]> ? true : false>,
  Reject<CodingTrustInputs["observation"] extends ReturnType<ProofTrust["observe"]> ? true : false>,
];
