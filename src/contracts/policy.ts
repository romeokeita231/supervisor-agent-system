import type { EvidenceRef } from "./diagnostic";
import type { PolicyId } from "./ids";

export interface Policy {
  policyId: PolicyId;
  version: string;
  scope: "diff" | "budget" | "convergence";
  description: string;
}

export interface PolicyHit {
  policyId: PolicyId;
  version: string;
  message: string;
  evidenceRef: EvidenceRef;
}

export interface GuardResult {
  passed: boolean;
  violations: PolicyHit[];
}
