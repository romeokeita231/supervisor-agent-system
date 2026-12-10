import type { BaselineDiagnostics, CommandSpec, EvidenceRef } from "../contracts/diagnostic";
import type { TaskId } from "../contracts/ids";
import type { Patch } from "../contracts/patch";
import type { CommandRunner } from "../contracts/ports";
import type { Result } from "../contracts/result";
import type { TaskPlan } from "../contracts/task";
import type { Verdict, VerdictLayer, VerdictReason, VerifierOutcome } from "../contracts/verdict";
import { parseIntakeOutput } from "../jobs/intake";

export interface VerifyRequest {
  taskId: TaskId;
  attemptNo: number;
  patch: Patch;
  plan: TaskPlan;
  baseline: BaselineDiagnostics;
  cwd: string;
  command: CommandSpec;
}

export type VerifierError = {
  code: "check_unavailable" | "parse_failed" | "invalid_output" | "patch_too_large";
  message: string;
};

export interface Verifier {
  readonly layer: VerdictLayer;
  verify(req: VerifyRequest): Promise<Result<VerifierOutcome, VerifierError>>;
}

// eslint-disable-next-line no-control-regex -- 需要匹配 tsc 输出中的 ANSI 控制码
const ANSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const SUSPICIOUS_DIAGNOSTIC_PATTERN = /error\s+TS\d+/i;

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function diagnosticKey(file: string, code: string): string {
  return `${file}\u0000${code}`;
}

export function createVerifierMech(deps: { runner: CommandRunner }): Verifier {
  return {
    layer: "mec",
    async verify(req) {
      const run = await deps.runner.run(req.command);
      if (!run.ok) {
        return { ok: false, error: { code: "check_unavailable", message: run.error.message } };
      }

      const raw = `${run.value.stdout}${run.value.stderr}`;
      const diagnostics = parseIntakeOutput(raw, req.cwd);
      if (diagnostics.length === 0 && SUSPICIOUS_DIAGNOSTIC_PATTERN.test(stripAnsi(raw))) {
        return {
          ok: false,
          error: {
            code: "parse_failed",
            message: "命令输出含疑似诊断，但未能解析出任何诊断",
          },
        };
      }

      const reasons: VerdictReason[] = [];

      const targetKeys = new Set(
        req.plan.targetDiagnostics.map((item) => diagnosticKey(item.file, item.code)),
      );
      const remaining = diagnostics.filter((item) =>
        targetKeys.has(diagnosticKey(item.file, item.code)),
      );
      if (remaining.length > 0) {
        const detail = [...new Set(remaining.map((item) => `${item.file}:${item.code}`))].join(", ");
        reasons.push({ code: "target_diagnostic_remaining", detail: `残留目标错误: ${detail}` });
      }

      const baselineCodes = new Set(req.baseline.errorCodes);
      const afterCodes = [...new Set(diagnostics.map((item) => item.code))].sort();
      const expanded = afterCodes.filter((code) => !baselineCodes.has(code));
      if (expanded.length > 0) {
        reasons.push({
          code: "error_code_set_expanded",
          detail: `出现基线之外的错误码: ${expanded.join(", ")}`,
        });
      }

      const targetFiles = new Set(req.plan.files);
      const outside = [...new Set(req.patch.changedFiles)].filter(
        (file) => !targetFiles.has(file),
      );
      if (outside.length > 0) {
        reasons.push({
          code: "change_outside_target_files",
          detail: `目标文件外有改动: ${outside.join(", ")}`,
        });
      }

      const evidenceRefs: EvidenceRef[] = [{ kind: "diff", path: req.patch.patchId }];
      const verdict: Verdict = {
        layer: "mec",
        outcome: reasons.length === 0 ? "pass" : "fail",
        taskId: req.taskId,
        attemptNo: req.attemptNo,
        patchId: req.patch.patchId,
        reasons,
        evidenceRefs,
        at: new Date().toISOString(),
      };

      return { ok: true, value: { verdict, violations: [] } };
    },
  };
}
