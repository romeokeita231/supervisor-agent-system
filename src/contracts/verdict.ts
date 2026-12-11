import type { EvidenceRef } from "./diagnostic";
import type { EventUsage } from "./event";
import type { IsoTimestamp, PatchId, TaskId } from "./ids";
import type { PolicyHit } from "./policy";

export type VerdictLayer = "mec" | "scope" | "intent";

export type VerdictReasonCode =
  | "target_diagnostic_remaining"
  | "error_code_set_expanded"
  | "change_outside_target_files"
  | "suspicious_change"
  | "intent_failed"
  | "intent_note";

export interface VerdictReason {
  code: VerdictReasonCode;
  detail: string;
  evidenceRef?: EvidenceRef;
}

export interface Verdict {
  layer: VerdictLayer;
  outcome: "pass" | "fail";
  taskId: TaskId;
  attemptNo: number;
  patchId: PatchId;
  reasons: VerdictReason[];
  evidenceRefs: EvidenceRef[];
  at: IsoTimestamp;
}

export interface VerifierOutcome {
  verdict: Verdict;
  violations: PolicyHit[];
  usage?: EventUsage;
}
