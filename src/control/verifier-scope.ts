import type { EvidenceRef } from "../contracts/diagnostic";
import type { Policy } from "../contracts/policy";
import type { Result } from "../contracts/result";
import type { Verdict, VerdictReason, VerifierOutcome } from "../contracts/verdict";
import { parseScopeDiff } from "./diff";
import { deriveAllowedScope, evaluateScopeRules } from "./guard";
import type { Verifier, VerifierError, VerifyRequest } from "./verifier-mech";

export function createVerifierScope(policies: Policy[]): Verifier {
  return {
    layer: "scope",
    async verify(req: VerifyRequest): Promise<Result<VerifierOutcome, VerifierError>> {
      const parsed = parseScopeDiff(req.patch.diff);
      if (parsed === null) {
        return {
          ok: false,
          error: { code: "parse_failed", message: "diff 不含可识别的文件头" },
        };
      }

      const allowed = deriveAllowedScope(req.plan.files, parsed);
      const violations = evaluateScopeRules(parsed, policies, allowed, req.patch.patchId);
      const evidenceRef: EvidenceRef = { kind: "diff", path: req.patch.patchId };
      const reasons: VerdictReason[] = [];

      const outOfScope = violations.filter((hit) => hit.severity === "out_of_scope");
      const suspicious = violations.filter((hit) => hit.severity === "suspicious");

      if (outOfScope.length > 0) {
        reasons.push({
          code: "change_outside_target_files",
          detail: outOfScope.map((hit) => hit.message).join("；"),
          evidenceRef,
        });
      }

      if (suspicious.length > 0) {
        reasons.push({
          code: "suspicious_change",
          detail: suspicious.map((hit) => `${hit.policyId} ${hit.message}`).join("；"),
          evidenceRef,
        });
      }

      const verdict: Verdict = {
        layer: "scope",
        outcome: reasons.length === 0 ? "pass" : "fail",
        taskId: req.taskId,
        attemptNo: req.attemptNo,
        patchId: req.patch.patchId,
        reasons,
        evidenceRefs: [evidenceRef],
        at: new Date().toISOString(),
      };

      return { ok: true, value: { verdict, violations } };
    },
  };
}
