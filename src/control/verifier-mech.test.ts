import { describe, expect, it } from "vitest";
import type { BaselineDiagnostics, CommandSpec, Diagnostic } from "../contracts/diagnostic";
import type { Patch } from "../contracts/patch";
import type { CommandError, CommandResult, CommandRunner } from "../contracts/ports";
import type { Result } from "../contracts/result";
import type { TaskPlan } from "../contracts/task";
import { createVerifierMech, type VerifyRequest } from "./verifier-mech";

class FakeRunner implements CommandRunner {
  constructor(private readonly result: Result<CommandResult, CommandError>) {}

  async run(_spec: CommandSpec): Promise<Result<CommandResult, CommandError>> {
    return this.result;
  }
}

function ok(stdout: string, stderr = "", exitCode = 1): Result<CommandResult, CommandError> {
  return { ok: true, value: { exitCode, stdout, stderr } };
}

const TARGET: Diagnostic = {
  file: "src/a.ts",
  line: 3,
  column: 1,
  code: "TS2322",
  message: "boom",
};

const COMMAND: CommandSpec = { command: "npx", args: ["tsc", "--noEmit"], cwd: "/worktree" };

function plan(files = ["src/a.ts"], targetDiagnostics = [TARGET]): TaskPlan {
  return { taskId: "src/a.ts", files, targetDiagnostics };
}

function baseline(errorCodes = ["TS2322", "TS2345"]): BaselineDiagnostics {
  return { diagnostics: [], errorCodes };
}

function patch(changedFiles = ["src/a.ts"]): Patch {
  return { patchId: "sha256:cafe", taskId: "src/a.ts", attemptNo: 1, diff: "", changedFiles };
}

function request(params: {
  output: string;
  plan?: TaskPlan;
  baseline?: BaselineDiagnostics;
  patch?: Patch;
  stderr?: string;
}): VerifyRequest {
  return {
    taskId: "src/a.ts",
    attemptNo: 1,
    patch: params.patch ?? patch(),
    plan: params.plan ?? plan(),
    baseline: params.baseline ?? baseline(),
    cwd: "/worktree",
    command: COMMAND,
  };
}

async function verify(output: string, params: Parameters<typeof request>[0] = { output }) {
  const verifier = createVerifierMech({ runner: new FakeRunner(ok(output)) });
  return verifier.verify(request({ ...params, output }));
}

describe("verifier-mech: 通过", () => {
  it("三指标全满足时 outcome 为 pass，并带 layer/证据/ISO 时间", async () => {
    const result = await verify("src/b.ts(10,1): error TS2345: pre-existing");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const verdict = result.value.verdict;
    expect(result.value.violations).toEqual([]);
    expect(verdict.layer).toBe("mec");
    expect(verdict.outcome).toBe("pass");
    expect(verdict.taskId).toBe("src/a.ts");
    expect(verdict.attemptNo).toBe(1);
    expect(verdict.patchId).toBe("sha256:cafe");
    expect(verdict.reasons).toEqual([]);
    expect(verdict.evidenceRefs).toContainEqual({ kind: "diff", path: "sha256:cafe" });
    expect(verdict.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  it("目标错误行号漂移（同 file+code、行号变化）仍 pass", async () => {
    const result = await verify("src/b.ts(42,1): error TS2345: moved line");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.verdict.outcome).toBe("pass");
  });
});

describe("verifier-mech: 目标错误消失", () => {
  it("目标 (file, code) 仍出现时 fail，原因 target_diagnostic_remaining", async () => {
    const result = await verify("src/a.ts(99,1): error TS2322: still broken");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.verdict.outcome).toBe("fail");
    expect(result.value.verdict.reasons.map((reason) => reason.code)).toEqual([
      "target_diagnostic_remaining",
    ]);
    expect(result.value.verdict.reasons[0]?.detail).toContain("src/a.ts:TS2322");
  });
});

describe("verifier-mech: 错误码集合不扩大", () => {
  it("出现基线之外的错误码时 fail，原因 error_code_set_expanded", async () => {
    const result = await verify("src/c.ts(1,1): error TS9999: brand new");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.verdict.outcome).toBe("fail");
    expect(result.value.verdict.reasons.map((reason) => reason.code)).toEqual([
      "error_code_set_expanded",
    ]);
  });
});

describe("verifier-mech: 目标文件外无改动", () => {
  it("changedFiles 超出 plan.files 时 fail，原因 change_outside_target_files", async () => {
    const result = await verify("", { output: "", patch: patch(["src/a.ts", "src/b.ts"]) });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.verdict.outcome).toBe("fail");
    expect(result.value.verdict.reasons.map((reason) => reason.code)).toEqual([
      "change_outside_target_files",
    ]);
  });
});

describe("verifier-mech: 多指标", () => {
  it("多个指标同时不满足时 reasons 列出全部命中原因", async () => {
    const result = await verify("src/a.ts(7,1): error TS2322: target\nsrc/c.ts(1,1): error TS9999: new", {
      output: "src/a.ts(7,1): error TS2322: target\nsrc/c.ts(1,1): error TS9999: new",
      patch: patch(["src/a.ts", "src/b.ts"]),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.verdict.outcome).toBe("fail");
    expect(result.value.verdict.reasons.map((reason) => reason.code)).toEqual([
      "target_diagnostic_remaining",
      "error_code_set_expanded",
      "change_outside_target_files",
    ]);
  });
});

describe("verifier-mech: 错误路径", () => {
  it("runner 返回命令错误时返回 check_unavailable", async () => {
    const verifier = createVerifierMech({
      runner: new FakeRunner({
        ok: false,
        error: { code: "spawn_failed", message: "cannot spawn npx" },
      }),
    });
    const result = await verifier.verify(request({ output: "" }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("check_unavailable");
  });

  it("输出疑似诊断但无法解析时返回 parse_failed", async () => {
    const result = await verify("src/a.ts: error TS2322: Type 'string' is not assignable.");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("parse_failed");
  });
});
