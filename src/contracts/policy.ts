import type { EvidenceRef } from "./diagnostic";
import type { PolicyId } from "./ids";

export interface Policy {
  policyId: PolicyId;
  version: string;
  appliesTo: "diff" | "budget" | "convergence";
  severity: "out_of_scope" | "suspicious" | "record";
  description: string;
}

export interface PolicyHit {
  policyId: PolicyId;
  version: string;
  severity: "out_of_scope" | "suspicious" | "record";
  message: string;
  evidenceRef: EvidenceRef;
}

export interface GuardResult {
  passed: boolean;
  violations: PolicyHit[];
}
