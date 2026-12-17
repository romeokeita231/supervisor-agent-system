import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { CommandRunner } from "../contracts/ports";
import type { Result } from "../contracts/result";
import { commandSpec } from "../execution/command-line";
import type { SetupStep } from "./manifest";

export const PROJECT_COMMAND_TIMEOUT_MS = 300_000;
const SETUP_COMMAND_TIMEOUT_MS = 1_800_000;

interface CloneTarget {
  projectId: string;
  repoUrl: string;
  commit: string;
}

interface CloneResult {
  cloneRoot: string;
  reused: boolean;
}

function tail(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "（无输出）";
  return trimmed.split(/\r?\n/).slice(-5).join(" | ");
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function runGit(
  runner: CommandRunner,
  cwd: string,
  args: string[],
  label: string,
): Promise<Result<string, string>> {
  const result = await runner.run({ command: "git", args, cwd });
  if (!result.ok) {
    return { ok: false, error: `${label}失败: ${result.error.message}` };
  }
  if (result.value.exitCode !== 0) {
    return { ok: false, error: `${label}失败: ${tail(result.value.stderr)}` };
  }
  return { ok: true, value: result.value.stdout };
}

export async function ensureClone(
  runner: CommandRunner,
  evalRoot: string,
  project: CloneTarget,
): Promise<Result<CloneResult, string>> {
  const cloneRoot = join(evalRoot, "repos", project.projectId);
  if (await pathExists(cloneRoot)) {
    const head = await runGit(
      runner,
      cloneRoot,
      ["rev-parse", "HEAD"],
      `读取 ${project.projectId} 的 HEAD`,
    );
    if (head.ok && head.value.trim() === project.commit) {
      return { ok: true, value: { cloneRoot, reused: true } };
    }
    await rm(cloneRoot, { recursive: true, force: true });
  }

  await mkdir(evalRoot, { recursive: true });
  const cloned = await runGit(
    runner,
    evalRoot,
    ["clone", "--depth", "1", "--no-checkout", project.repoUrl, cloneRoot],
    `浅克隆 ${project.projectId}`,
  );
  if (!cloned.ok) return cloned;
  const fetched = await runGit(
    runner,
    cloneRoot,
    ["fetch", "--depth", "1", "origin", project.commit],
    `拉取 ${project.projectId} 的固定 commit`,
  );
  if (!fetched.ok) return fetched;
  const checkedOut = await runGit(
    runner,
    cloneRoot,
    ["checkout", "--detach", "FETCH_HEAD"],
    `检出 ${project.projectId} 的固定 commit`,
  );
  if (!checkedOut.ok) return checkedOut;
  return { ok: true, value: { cloneRoot, reused: false } };
}

export async function runSetupSteps(
  runner: CommandRunner,
  cloneRoot: string,
  setup: readonly SetupStep[],
): Promise<Result<void, string>> {
  for (const [index, step] of setup.entries()) {
    const spec = commandSpec(step.command, cloneRoot, step.env, SETUP_COMMAND_TIMEOUT_MS);
    const result = await runner.run(spec);
    if (!result.ok) {
      return { ok: false, error: `setup[${index}] 执行失败: ${result.error.message}` };
    }
    if (result.value.exitCode !== 0) {
      return {
        ok: false,
        error: `setup[${index}] 退出码 ${result.value.exitCode}: ${tail(result.value.stderr || result.value.stdout)}`,
      };
    }
  }
  return { ok: true, value: undefined };
}
