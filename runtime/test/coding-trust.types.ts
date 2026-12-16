import type { ProofTrust, ResolutionAccess } from "../src/coding/authority.js";
import type { RetirementAccess } from "../src/coding/retirement.js";
import type { CodingTrustInputs } from "../src/generated/CodingTrustInputs.js";
import type { CodingRemovalState } from "../src/generated/CodingRemovalState.js";

type Reject<T extends false> = T;
type PublicShape<T> = Pick<T, keyof T>;

export type UntrustedInputs = [
  Reject<PublicShape<ProofTrust> extends ProofTrust ? true : false>,
  Reject<PublicShape<ResolutionAccess> extends ResolutionAccess ? true : false>,
  Reject<PublicShape<RetirementAccess> extends RetirementAccess ? true : false>,
  Reject<CodingTrustInputs["permission"] extends ReturnType<RetirementAccess["current"]> ? true : false>,
  Reject<{ type: "proven" } extends CodingRemovalState ? true : false>,
  Reject<CodingTrustInputs["policy"] extends ReturnType<ProofTrust["policy"]> ? true : false>,
  Reject<CodingTrustInputs["observation"] extends ReturnType<ProofTrust["observe"]> ? true : false>,
];
