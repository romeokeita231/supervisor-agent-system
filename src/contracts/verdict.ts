import type { EvidenceRef } from "./diagnostic";
import type { IsoTimestamp, PatchId, TaskId } from "./ids";

export type VerdictLayer = "mec" | "scope" | "intent";

export type VerdictReasonCode =
  | "target_diagnostic_remaining"
  | "error_code_set_expanded"
  | "change_outside_target_files";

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
