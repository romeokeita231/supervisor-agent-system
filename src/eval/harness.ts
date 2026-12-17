import { join, relative, sep } from "node:path";
import type { CommandSpec, Diagnostic } from "../contracts/diagnostic";
import type { Result } from "../contracts/result";
import { createFileStateStore } from "../control/state";
import { runSupervisor } from "../control/supervisor";
import { commandSpec } from "../execution/command-line";
import { runIntake } from "../jobs/intake";
import type { BatchRecord, BatchRunRecord } from "./batch";
import type { EvalDeps } from "./deps";
import type { Manifest, ManifestProject, ManifestSample } from "./manifest";
import { ensureClone, PROJECT_COMMAND_TIMEOUT_MS, runSetupSteps } from "./project-prep";

export type HarnessDeps = EvalDeps;

export interface BatchRunInput {
  manifest: Manifest;
  only: string[];
  budgetTokens: number;
  /** 预标为不确定的样本不建任务、不运行。 */
  skip: Array<{ projectId: string; file: string }>;
}

function displayPath(path: string): string {
  return path.split(sep).join("/");
}

function relativeTo(evalRoot: string, path: string): string {
  return displayPath(relative(evalRoot, path));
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

export interface RunArtifacts {
  cloneRoot: string;
  runsRoot: string;
  eventsPath: string;
  snapshotPath: string;
}

function runArtifacts(evalRoot: string, cloneRoot: string, runId: string): RunArtifacts {
  const runsRoot = join(cloneRoot, ".supervisor", "runs");
  return {
    cloneRoot: relativeTo(evalRoot, cloneRoot),
    runsRoot: relativeTo(evalRoot, runsRoot),
    eventsPath: relativeTo(evalRoot, join(runsRoot, runId, "events.jsonl")),
    snapshotPath: relativeTo(evalRoot, join(runsRoot, runId, "state.json")),
  };
}

function infrastructureRun(input: {
  deps: HarnessDeps;
  evalRoot: string;
  runId: string;
  startedAt: string;
  cloneRoot: string;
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
    ...runArtifacts(input.evalRoot, input.cloneRoot, input.runId),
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
  const infra = (cloneRoot: string, message: string): BatchRunRecord =>
    infrastructureRun({ deps, evalRoot: deps.evalRoot, runId, startedAt, cloneRoot, message });

  const cloned = await ensureClone(deps.runner, deps.evalRoot, project);
  const cloneRoot = cloned.ok
    ? cloned.value.cloneRoot
    : join(deps.evalRoot, "repos", project.projectId);
  if (!cloned.ok) return infra(cloneRoot, cloned.error);
  deps.log?.(`工程 ${project.projectId}: ${cloned.value.reused ? "复用克隆" : "重新克隆"}`);

  const setup = await runSetupSteps(deps.runner, cloneRoot, project.setup);
  if (!setup.ok) return infra(cloneRoot, setup.error);

  const runsRoot = join(cloneRoot, ".supervisor", "runs");
  const command = commandSpec(project.command, cloneRoot, undefined, PROJECT_COMMAND_TIMEOUT_MS);
  const prechecked = await precheckBaseline(deps, project, cloneRoot, command);
  if (!prechecked.ok) return infra(cloneRoot, prechecked.error);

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
    return infra(cloneRoot, `supervisor 失败 [${outcome.error.code}]: ${outcome.error.message}`);
  }

  deps.log?.(
    `工程 ${project.projectId}: run ${runId} ${outcome.value.status} (${outcome.value.stopReason})`,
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
    ...runArtifacts(deps.evalRoot, cloneRoot, runId),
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
