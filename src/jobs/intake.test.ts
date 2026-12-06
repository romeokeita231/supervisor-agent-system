import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandSpec } from "../contracts/diagnostic";
import type { CommandResult, CommandRunner } from "../contracts/ports";
import type { Result } from "../contracts/result";
import { runIntake } from "./intake";

class FakeRunner implements CommandRunner {
  constructor(private readonly result: Result<CommandResult, { code: "spawn_failed" | "timeout"; message: string }>) {}

  async run(_spec: CommandSpec): Promise<Result<CommandResult, { code: "spawn_failed" | "timeout"; message: string }>> {
    return this.result;
  }
}

function ok(stdout: string, exitCode = 1, stderr = ""): Result<CommandResult, never> {
  return { ok: true, value: { exitCode, stdout, stderr } };
}

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "supervisor-intake-"));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

function request(command = "npx"): { cwd: string; command: CommandSpec } {
  return { cwd, command: { command, args: ["tsc", "--noEmit"], cwd } };
}

describe("runIntake", () => {
  it("解析多文件多诊断，路径为仓库相对 POSIX 路径并落盘证据", async () => {
    const stdout = [
      "src/a.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/b.ts(2,7): error TS2345: Argument of type 'string' is not assignable.",
      "src/a.ts(3,9): error TS7006: Parameter 'x' implicitly has an 'any' type.",
    ].join("\n");

    const result = await runIntake({ runner: new FakeRunner(ok(stdout)) }, request());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.diagnostics).toEqual([
      {
        file: "src/a.ts",
        line: 1,
        column: 1,
        code: "TS2322",
        message: "Type 'string' is not assignable to type 'number'.",
      },
      {
        file: "src/b.ts",
        line: 2,
        column: 7,
        code: "TS2345",
        message: "Argument of type 'string' is not assignable.",
      },
      {
        file: "src/a.ts",
        line: 3,
        column: 9,
        code: "TS7006",
        message: "Parameter 'x' implicitly has an 'any' type.",
      },
    ]);
    expect(result.value.evidenceRef.kind).toBe("tsc_output");
    expect(result.value.evidenceRef.path.startsWith(".supervisor/evidence/")).toBe(true);
    expect(result.value.evidenceRef.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    const evidenceStat = await stat(join(cwd, result.value.evidenceRef.path));
    expect(evidenceStat.isFile()).toBe(true);
  });

  it("无诊断时返回空数组和数据指针", async () => {
    const result = await runIntake({ runner: new FakeRunner(ok("", 0)) }, request());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.diagnostics).toEqual([]);
    expect(result.value.evidenceRef.kind).toBe("tsc_output");
  });

  it("剥离 ANSI 控制码", async () => {
    const stdout = "\u001b[31msrc/a.ts(4,2): error TS2322: 坏类型\u001b[39m\n\u001b[1mFound 1 error.\u001b[22m";

    const result = await runIntake({ runner: new FakeRunner(ok(stdout)) }, request());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.diagnostics).toEqual([
      { file: "src/a.ts", line: 4, column: 2, code: "TS2322", message: "坏类型" },
    ]);
  });

  it("忽略非诊断输出行", async () => {
    const stdout = [
      "",
      "Found 1 error in src/a.ts:1",
      "src/a.ts(1,1): error TS2322: boom",
      "some unrelated log line (not a diagnostic)",
      "",
    ].join("\r\n");

    const result = await runIntake({ runner: new FakeRunner(ok(stdout)) }, request());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.diagnostics).toHaveLength(1);
  });

  it("绝对路径转成相对 POSIX 路径", async () => {
    const absolute = join(cwd, "src", "a.ts");
    const stdout = `${absolute}(1,1): error TS2322: boom`;

    const result = await runIntake({ runner: new FakeRunner(ok(stdout)) }, request());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.diagnostics[0]?.file).toBe("src/a.ts");
  });

  it("命令不可用返回 command_unavailable", async () => {
    const result = await runIntake(
      { runner: new FakeRunner({ ok: false, error: { code: "spawn_failed", message: "cannot spawn npx" } }) },
      request(),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("command_unavailable");
  });

  it("疑似诊断但无法解析时返回 parse_failed 并带证据", async () => {
    const stdout = "src/a.ts: error TS2322: Type 'string' is not assignable to type 'number'.";

    const result = await runIntake({ runner: new FakeRunner(ok(stdout, 0)) }, request());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("parse_failed");
    if (result.error.code !== "parse_failed") return;
    expect(result.error.evidenceRef.kind).toBe("tsc_output");
  });
});
