import { rm, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { CommandSpec, Diagnostic } from "../contracts/diagnostic";
import type { CommandRunner, WorkerPort, WorkspacePort } from "../contracts/ports";
import type { Result } from "../contracts/result";
import { createFileStateStore } from "../control/state";
import { runSupervisor } from "../control/supervisor";
import type { Verifier } from "../control/verifier-mech";
import { runIntake } from "../jobs/intake";
import type { BatchRecord, BatchRunRecord } from "./batch";
import { commandSpec } from "./command";
import type { EvalDeps } from "./deps";
import type { Manifest, ManifestProject, ManifestSample } from "./manifest";

export interface HarnessDeps extends EvalDeps {
  runner: CommandRunner;
  workspace: WorkspacePort;
  worker: WorkerPort;
  verifiers: Verifier[];
  newRunId: () => string;
}

export interface BatchRunInput {
  manifest: Manifest;
  only: string[];
  budgetTokens: number;
  /** 预标为不确定的样本不建任务、不运行。 */
  skip: Array<{ projectId: string; file: string }>;
}

const TASK_COMMAND_TIMEOUT_MS = 120_000;
const SETUP_COMMAND_TIMEOUT_MS = 1_800_000;

function displayPath(path: string): string {
  return path.split(sep).join("/");
}

function relativeTo(evalRoot: string, path: string): string {
  return displayPath(relative(evalRoot, path));
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function tail(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "（无输出）";
  return trimmed.split(/\r?\n/).slice(-5).join(" | ");
}

async function runGit(
  deps: HarnessDeps,
  cwd: string,
  args: string[],
  label: string,
): Promise<Result<string, string>> {
  const result = await deps.runner.run({ command: "git", args, cwd });
  if (!result.ok) {
    return { ok: false, error: `${label}失败: ${result.error.message}` };
  }
  if (result.value.exitCode !== 0) {
    return { ok: false, error: `${label}失败: ${tail(result.value.stderr)}` };
  }
  return { ok: true, value: result.value.stdout };
}

function sameSet(left: Set<string>, right: Set<string>): boolean {
  if (left.size !== right.size) return false;
  for (const item of left) {
    if (!right.has(item)) return false;
  }
  return true;
}

export function baselineMismatches(
  samples: readonly ManifestSample[],
  diagnostics: readonly Diagnostic[],
): string[] {
  const live = new Map<string, Set<string>>();
  for (const diagnostic of diagnostics) {
    const codes = live.get(diagnostic.file) ?? new Set<string>();
    codes.add(diagnostic.code);
    live.set(diagnostic.file, codes);
  }
  const issues: string[] = [];
  for (const sample of samples) {
    const expected = new Set(sample.targetDiagnostics.map((item) => item.code));
    const actual = live.get(sample.file);
    if (actual === undefined) {
      issues.push(`基线缺少清单文件 ${sample.file}`);
      continue;
    }
    if (!sameSet(expected, actual)) {
      issues.push(
        `文件 ${sample.file} 错误码集合不一致：清单 [${[...expected].sort().join(",")}]，基线 [${[...actual].sort().join(",")}]`,
      );
    }
  }
  return issues;
}

async function ensureClone(
  deps: HarnessDeps,
  project: ManifestProject,
  cloneRoot: string,
): Promise<Result<{ reused: boolean }, string>> {
  if (await pathExists(cloneRoot)) {
    const head = await runGit(deps, cloneRoot, ["rev-parse", "HEAD"], `读取 ${project.projectId} 的 HEAD`);
    if (head.ok && head.value.trim() === project.commit) {
      return { ok: true, value: { reused: true } };
    }
    await rm(cloneRoot, { recursive: true, force: true });
  }

  const cloned = await runGit(
    deps,
    deps.evalRoot,
    ["clone", "--depth", "1", "--no-checkout", project.repoUrl, cloneRoot],
    `浅克隆 ${project.projectId}`,
  );
  if (!cloned.ok) return cloned;
  const fetched = await runGit(
    deps,
    cloneRoot,
    ["fetch", "--depth", "1", "origin", project.commit],
    `拉取 ${project.projectId} 的固定 commit`,
  );
  if (!fetched.ok) return fetched;
  const checkedOut = await runGit(
    deps,
    cloneRoot,
    ["checkout", "--detach", "FETCH_HEAD"],
    `检出 ${project.projectId} 的固定 commit`,
  );
  if (!checkedOut.ok) return checkedOut;
  return { ok: true, value: { reused: false } };
}

async function runSetup(
  deps: HarnessDeps,
  project: ManifestProject,
  cloneRoot: string,
): Promise<Result<void, string>> {
  for (const [index, step] of project.setup.entries()) {
    const spec = commandSpec(step.command, cloneRoot, step.env, SETUP_COMMAND_TIMEOUT_MS);
    const result = await deps.runner.run(spec);
    if (!result.ok) {
      return {
        ok: false,
        error: `setup[${index}] 执行失败: ${result.error.message}`,
      };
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

async function precheckBaseline(
  deps: HarnessDeps,
  project: ManifestProject,
  cloneRoot: string,
  command: CommandSpec,
): Promise<Result<void, string>> {
  const intake = await runIntake({ runner: deps.runner }, { cwd: cloneRoot, command });
  if (!intake.ok) {
    return {
      ok: false,
      error: `基线预检失败 [${intake.error.code}]: ${intake.error.message}`,
    };
  }
  const issues = baselineMismatches(project.samples, intake.value.diagnostics);
  if (issues.length > 0) {
    return { ok: false, error: `基线闭合校验不通过: ${issues.join("；")}` };
  }
  return { ok: true, value: undefined };
}

function emptyCounts() {
  return { succeeded: 0, failed: 0, needsHuman: 0, pending: 0 };
}

function infrastructureRun(input: {
  deps: HarnessDeps;
  evalRoot: string;
  runId: string;
  startedAt: string;
  cloneRoot: string;
  runsRoot: string;
  message: string;
}): BatchRunRecord {
  return {
    runId: input.runId,
    startedAt: input.startedAt,
    finishedAt: input.deps.now().toISOString(),
    status: "needs_human",
    stopReason: "infrastructure_error",
    counts: emptyCounts(),
    outcome: "infrastructure_error",
    message: input.message,
    cloneRoot: relativeTo(input.evalRoot, input.cloneRoot),
    runsRoot: relativeTo(input.evalRoot, input.runsRoot),
    eventsPath: relativeTo(input.evalRoot, join(input.runsRoot, input.runId, "events.jsonl")),
    snapshotPath: relativeTo(input.evalRoot, join(input.runsRoot, input.runId, "state.json")),
  };
}

async function runProject(
  deps: HarnessDeps,
  project: ManifestProject,
  budgetTokens: number,
  skip: ReadonlySet<string>,
): Promise<BatchRunRecord> {
  const runId = deps.newRunId();
  const startedAt = deps.now().toISOString();
  const cloneRoot = join(deps.evalRoot, "repos", project.projectId);
  const runsRoot = join(cloneRoot, ".supervisor", "runs");
  const infra = (message: string): BatchRunRecord =>
    infrastructureRun({ deps, evalRoot: deps.evalRoot, runId, startedAt, cloneRoot, runsRoot, message });

  const cloned = await ensureClone(deps, project, cloneRoot);
  if (!cloned.ok) return infra(cloned.error);
  process.stdout.write(`工程 ${project.projectId}: ${cloned.value.reused ? "复用克隆" : "重新克隆"}\n`);

  const setup = await runSetup(deps, project, cloneRoot);
  if (!setup.ok) return infra(setup.error);

  const command = commandSpec(project.command, cloneRoot, undefined, TASK_COMMAND_TIMEOUT_MS);
  const prechecked = await precheckBaseline(deps, project, cloneRoot, command);
  if (!prechecked.ok) return infra(prechecked.error);

  const outcome = await runSupervisor(
    {
      stateStore: createFileStateStore({
        runsRoot,
        eventLogPath: join(runsRoot, runId, "events.jsonl"),
        runId,
      }),
      workspace: deps.workspace,
      worker: deps.worker,
      runner: deps.runner,
      verifiers: deps.verifiers,
      config: {
        autonomy: "L3",
        command,
        maxAttemptsPerTask: 3,
        maxConsecutiveSameError: 2,
        budgetTokens,
        taskAllowlist: project.samples
          .filter((sample) => !skip.has(sample.file))
          .map((sample) => sample.file),
      },
    },
    { runId, repoRoot: cloneRoot, baseRef: "HEAD", resume: false },
  );

  if (!outcome.ok) {
    return infra(`supervisor 失败 [${outcome.error.code}]: ${outcome.error.message}`);
  }

  process.stdout.write(
    `工程 ${project.projectId}: run ${runId} ${outcome.value.status} (${outcome.value.stopReason})\n`,
  );
  const counts = outcome.value.counts;
  return {
    runId,
    startedAt,
    finishedAt: deps.now().toISOString(),
    status: outcome.value.status,
    stopReason: outcome.value.stopReason,
    counts,
    outcome: "completed",
    cloneRoot: relativeTo(deps.evalRoot, cloneRoot),
    runsRoot: relativeTo(deps.evalRoot, runsRoot),
    eventsPath: relativeTo(deps.evalRoot, join(runsRoot, runId, "events.jsonl")),
    snapshotPath: relativeTo(deps.evalRoot, join(runsRoot, runId, "state.json")),
  };
}

export async function runBatchProjects(
  deps: HarnessDeps,
  input: BatchRunInput,
  record: BatchRecord,
): Promise<BatchRecord> {
  const selected =
    input.only.length === 0
      ? input.manifest.projects
      : input.manifest.projects.filter((project) => input.only.includes(project.projectId));

  for (const project of selected) {
    const skip = new Set(
      input.skip.filter((item) => item.projectId === project.projectId).map((item) => item.file),
    );
    const run = await runProject(deps, project, input.budgetTokens, skip);
    const projectRecord = record.projects.find((item) => item.projectId === project.projectId);
    if (projectRecord === undefined) {
      throw new Error(`批次记录缺少工程 ${project.projectId}`);
    }
    projectRecord.runs.push(run);
  }
  return record;
}
