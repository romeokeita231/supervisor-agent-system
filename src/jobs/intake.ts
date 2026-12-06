import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { CommandSpec, Diagnostic, EvidenceRef } from "../contracts/diagnostic";
import type { CommandRunner } from "../contracts/ports";
import type { Result } from "../contracts/result";

export interface IntakeDeps {
  runner: CommandRunner;
}

export interface IntakeRequest {
  cwd: string;
  command: CommandSpec;
}

export interface IntakeOutput {
  diagnostics: Diagnostic[];
  evidenceRef: EvidenceRef;
}

export type IntakeError =
  | { code: "command_unavailable"; message: string }
  | { code: "parse_failed"; message: string; evidenceRef: EvidenceRef };

// eslint-disable-next-line no-control-regex -- 需要匹配 tsc 输出中的 ANSI 控制码
const ANSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const DIAGNOSTIC_PATTERN = /^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s*(.*)$/;
const SUSPICIOUS_DIAGNOSTIC_PATTERN = /error\s+TS\d+/i;

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function toRepoRelative(file: string, cwd: string): string {
  const absolute = isAbsolute(file) ? file : resolve(cwd, file);
  return relative(cwd, absolute).split("\\").join("/");
}

export function parseIntakeOutput(text: string, cwd: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const rawLine of stripAnsi(text).split(/\r?\n/)) {
    const match = DIAGNOSTIC_PATTERN.exec(rawLine.trim());
    if (!match) continue;
    const [, file, line, column, code, message] = match;
    diagnostics.push({
      file: toRepoRelative(file, cwd),
      line: Number(line),
      column: Number(column),
      code,
      message,
    });
  }
  return diagnostics;
}

async function writeEvidence(cwd: string, content: string): Promise<EvidenceRef> {
  const hash = `sha256:${createHash("sha256").update(content).digest("hex")}`;
  const path = `.supervisor/evidence/${hash.slice("sha256:".length, "sha256:".length + 16)}.txt`;
  const absolutePath = join(cwd, ...path.split("/"));
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, content, "utf8");
  return { kind: "tsc_output", path, hash };
}

export async function runIntake(
  deps: IntakeDeps,
  req: IntakeRequest,
): Promise<Result<IntakeOutput, IntakeError>> {
  const result = await deps.runner.run(req.command);
  if (!result.ok) {
    return {
      ok: false,
      error: { code: "command_unavailable", message: result.error.message },
    };
  }

  const raw = `${result.value.stdout}${result.value.stderr}`;
  const diagnostics = parseIntakeOutput(raw, req.cwd);
  let evidenceRef: EvidenceRef;
  try {
    evidenceRef = await writeEvidence(req.cwd, raw);
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "command_unavailable",
        message: `无法写入证据文件: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }

  if (diagnostics.length === 0 && SUSPICIOUS_DIAGNOSTIC_PATTERN.test(stripAnsi(raw))) {
    return {
      ok: false,
      error: {
        code: "parse_failed",
        message: "command output contains diagnostic-like text but no diagnostic could be parsed",
        evidenceRef,
      },
    };
  }

  return { ok: true, value: { diagnostics, evidenceRef } };
}
