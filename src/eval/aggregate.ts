import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Event } from "../contracts/event";
import type { Result } from "../contracts/result";
import type { RunState, TaskState } from "../contracts/state";
import type { BatchProjectRecord, BatchRecord, BatchRunRecord } from "./batch";
import type { EvalDeps } from "./deps";
import type { Gold, PrelabelVerdict, ReviewVerdict } from "./gold";
import { preFingerprint } from "./gold";
import { isPlainObject } from "./json";
import { sampleKey, type Manifest } from "./manifest";

export type Conclusion = "accept" | "reject" | "needs_human" | "incomplete" | "uncertain";

export const CONCLUSION_LABELS: Record<Conclusion, string> = {
  accept: "接受",
  reject: "驳回",
  needs_human: "需人介入",
  incomplete: "未完成",
  uncertain: "不确定",
};

export interface SampleResult {
  projectId: string;
  commit: string;
  file: string;
  prelabel: PrelabelVerdict;
  conclusion: Conclusion;
  reason: string | null;
  attempts: number;
  tokens: number;
  estimated: boolean;
  acceptedCommit: string | null;
  review: ReviewVerdict | null;
}

export interface Ratio {
  numerator: number;
  denominator: number;
  value: number | null;
}

export interface ReviewCoverage {
  reviewed: number;
  accepted: number;
  value: number;
  noAcceptSamples: boolean;
}

export interface Metrics {
  samples: number;
  validSamples: number;
  accepted: number;
  rejected: number;
  needsHuman: number;
  incomplete: number;
  uncertain: number;
  successRate: Ratio;
  falseRejectRate: Ratio;
  falseAcceptRate: Ratio;
  reviewCoverage: ReviewCoverage;
  review: { accepted: number; reviewed: number; pending: number };
  tokens: {
    total: number;
    average: number | null;
    samplesWithUsage: number;
    estimatedSamples: number;
    estimatedRatio: number | null;
  };
}

export interface ProjectMetrics extends Metrics {
  projectId: string;
}

export interface InfrastructureEntry {
  projectId: string;
  runId: string | null;
  message: string;
}

export interface AggregateResult {
  corpus: { projects: number; samples: number; validSamples: number; targetErrors: number };
  samples: SampleResult[];
  metrics: Metrics;
  projects: ProjectMetrics[];
  infrastructure: InfrastructureEntry[];
  rerunProjects: string[];
}

export type AggregateError = {
  code: "inconsistent" | "gold_violation" | "commit_lookup_failed" | "read_failed";
  message: string;
};

export interface AggregateInput {
  manifest: Manifest;
  gold: Gold;
  record: BatchRecord;
}

interface TaskFact {
  status: TaskState["status"];
  stopReason: TaskState["taskStopReason"];
  attempts: number;
  acceptedPatchIds: string[];
}

interface RunFacts {
  run: BatchRunRecord;
  cloneRoot: string;
  tasks: Map<string, TaskFact>;
  tokens: Map<string, { tokens: number; estimated: boolean }>;
}

const NEEDS_HUMAN_REASONS = new Set<TaskState["taskStopReason"]>([
  "out_of_scope_change",
  "suspicious_unresolved",
  "intent_unresolved",
  "worker_blocked",
]);

const INCOMPLETE_REASONS: Partial<Record<NonNullable<TaskState["taskStopReason"]>, string>> = {
  infrastructure_error: "基础设施错误",
  budget_exhausted: "预算耗尽",
};

function failure(
  code: AggregateError["code"],
  message: string,
): Result<never, AggregateError> {
  return { ok: false, error: { code, message } };
}

export function conclusionOf(
  status: TaskState["status"],
  stopReason: TaskState["taskStopReason"],
): { conclusion: Conclusion; reason: string | null } {
  if (status === "succeeded") return { conclusion: "accept", reason: null };
  if (status === "failed") return { conclusion: "reject", reason: stopReason };
  if (status === "needs_human") {
    if (NEEDS_HUMAN_REASONS.has(stopReason)) return { conclusion: "needs_human", reason: stopReason };
    return {
      conclusion: "incomplete",
      reason:
        (stopReason === null ? undefined : INCOMPLETE_REASONS[stopReason]) ?? "需人介入原因未定",
    };
  }
  return { conclusion: "incomplete", reason: "未开跑" };
}

function ratio(numerator: number, denominator: number): Ratio {
  return { numerator, denominator, value: denominator === 0 ? null : numerator / denominator };
}

function emptyMetrics(): Metrics {
  return {
    samples: 0,
    validSamples: 0,
    accepted: 0,
    rejected: 0,
    needsHuman: 0,
    incomplete: 0,
    uncertain: 0,
    successRate: ratio(0, 0),
    falseRejectRate: ratio(0, 0),
    falseAcceptRate: ratio(0, 0),
    reviewCoverage: { reviewed: 0, accepted: 0, value: 1, noAcceptSamples: true },
    review: { accepted: 0, reviewed: 0, pending: 0 },
    tokens: {
      total: 0,
      average: null,
      samplesWithUsage: 0,
      estimatedSamples: 0,
      estimatedRatio: null,
    },
  };
}

export function computeMetrics(samples: readonly SampleResult[]): Metrics {
  const metrics = emptyMetrics();
  metrics.samples = samples.length;

  let tokenTotal = 0;
  let validTokens = 0;
  let withUsage = 0;
  let estimated = 0;
  let preAcceptAccepted = 0;
  let preAcceptRejected = 0;

  for (const sample of samples) {
    if (sample.conclusion === "accept") metrics.accepted += 1;
    else if (sample.conclusion === "reject") metrics.rejected += 1;
    else if (sample.conclusion === "needs_human") metrics.needsHuman += 1;
    else if (sample.conclusion === "uncertain") metrics.uncertain += 1;
    else metrics.incomplete += 1;

    const valid =
      sample.prelabel !== "uncertain" &&
      sample.conclusion !== "incomplete" &&
      sample.conclusion !== "uncertain";
    if (valid) {
      metrics.validSamples += 1;
      validTokens += sample.tokens;
    }

    tokenTotal += sample.tokens;
    if (sample.tokens > 0) {
      withUsage += 1;
      if (sample.estimated) estimated += 1;
    }

    if (sample.prelabel === "accept") {
      if (sample.conclusion === "accept") preAcceptAccepted += 1;
      if (sample.conclusion === "reject") preAcceptRejected += 1;
    }

    if (sample.conclusion === "accept") {
      if (sample.review !== null) metrics.review.reviewed += 1;
      else metrics.review.pending += 1;
    }
  }

  metrics.review.accepted = metrics.accepted;
  metrics.successRate = ratio(metrics.accepted, metrics.validSamples);
  metrics.falseRejectRate = ratio(preAcceptRejected, preAcceptAccepted + preAcceptRejected);
  metrics.falseAcceptRate = ratio(
    samples.filter((sample) => sample.conclusion === "accept" && sample.review === "false_accept")
      .length,
    metrics.review.reviewed,
  );
  metrics.reviewCoverage =
    metrics.accepted === 0
      ? { reviewed: 0, accepted: 0, value: 1, noAcceptSamples: true }
      : {
          reviewed: metrics.review.reviewed,
          accepted: metrics.accepted,
          value: metrics.review.reviewed / metrics.accepted,
          noAcceptSamples: false,
        };

  metrics.tokens = {
    total: tokenTotal,
    average: metrics.validSamples === 0 ? null : validTokens / metrics.validSamples,
    samplesWithUsage: withUsage,
    estimatedSamples: estimated,
    estimatedRatio: withUsage === 0 ? null : estimated / withUsage,
  };
  return metrics;
}

function readEvents(text: string): Result<Event[], string> {
  const events: Event[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isPlainObject(parsed) || typeof parsed.kind !== "string") {
        return { ok: false, error: `事件第 ${index + 1} 行缺少 kind` };
      }
      events.push(parsed as unknown as Event);
    } catch (error) {
      return {
        ok: false,
        error: `事件第 ${index + 1} 行不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  return { ok: true, value: events };
}

function taskAt(snapshot: RunState, taskId: string): TaskState | undefined {
  return (snapshot.tasks as Record<string, TaskState | undefined>)[taskId];
}

function snapshotCounts(snapshot: RunState): Record<string, number> {
  const counts = { succeeded: 0, failed: 0, needsHuman: 0, pending: 0 };
  for (const taskId of snapshot.taskOrder) {
    const task = taskAt(snapshot, taskId);
    if (task === undefined) continue;
    if (task.status === "succeeded") counts.succeeded += 1;
    else if (task.status === "failed") counts.failed += 1;
    else if (task.status === "needs_human") counts.needsHuman += 1;
    else counts.pending += 1;
  }
  return counts;
}

function isTerminal(status: TaskState["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "needs_human";
}

function checkConsistency(events: Event[], snapshot: RunState): string | null {
  const stopped = events.find((event) => event.kind === "run.stopped");
  if (stopped === undefined) {
    return "事件流水缺少 run.stopped";
  }

  const finalByTask = new Map<string, Extract<Event, { kind: "task.finished" }>>();
  for (const event of events) {
    if (event.kind !== "task.finished") continue;
    finalByTask.set(event.taskId, event);
  }

  for (const taskId of snapshot.taskOrder) {
    const task = taskAt(snapshot, taskId);
    if (task === undefined) return `快照 taskOrder 指向不存在的任务 ${taskId}`;
    const final = finalByTask.get(taskId);
    if (final === undefined) {
      if (isTerminal(task.status)) {
        return `任务 ${taskId} 已终结（${task.status}）但事件流水缺少 task.finished`;
      }
      continue;
    }
    if (final.status !== task.status) {
      return `任务 ${taskId} 终态不一致：快照 ${task.status}，流水 ${final.status}`;
    }
    if (final.attempts !== task.attemptCount) {
      return `任务 ${taskId} 尝试次数不一致：快照 ${task.attemptCount}，流水 ${final.attempts}`;
    }
  }

  const counts = snapshotCounts(snapshot);
  const stoppedCounts = stopped.counts;
  if (
    counts.succeeded !== stoppedCounts.succeeded ||
    counts.failed !== stoppedCounts.failed ||
    counts.needsHuman !== stoppedCounts.needsHuman ||
    counts.pending !== stoppedCounts.pending
  ) {
    return "快照终态计数与 run.stopped 不一致";
  }

  let lastUsed = 0;
  for (const event of events) {
    if (event.kind === "budget.recorded") lastUsed = event.usedTokens;
  }
  if (snapshot.budget.usedTokens !== lastUsed) {
    return `快照预算合计 ${snapshot.budget.usedTokens} 与事件流水 ${lastUsed} 不一致`;
  }
  if (stopped.budget !== undefined && stopped.budget.used !== lastUsed) {
    return `run.stopped 预算合计 ${stopped.budget.used} 与事件流水 ${lastUsed} 不一致`;
  }
  return null;
}

function collectFacts(
  events: Event[],
  snapshot: RunState,
  run: BatchRunRecord,
  cloneRoot: string,
): RunFacts {
  const tasks = new Map<string, TaskFact>();
  for (const taskId of snapshot.taskOrder) {
    const task = taskAt(snapshot, taskId);
    if (task === undefined) continue;
    const final = events.find(
      (event): event is Extract<Event, { kind: "task.finished" }> =>
        event.kind === "task.finished" && event.taskId === taskId,
    );
    tasks.set(taskId, {
      status: task.status,
      stopReason: task.taskStopReason,
      attempts: task.attemptCount,
      acceptedPatchIds: final === undefined ? [] : [...final.acceptedPatchIds],
    });
  }

  const tokens = new Map<string, { tokens: number; estimated: boolean }>();
  for (const event of events) {
    if (event.kind !== "budget.recorded") continue;
    const entry = tokens.get(event.taskId) ?? { tokens: 0, estimated: false };
    entry.tokens += event.inputTokens + event.outputTokens;
    entry.estimated = entry.estimated || event.estimated;
    tokens.set(event.taskId, entry);
  }

  return { run, cloneRoot, tasks, tokens };
}

async function readRunFacts(
  deps: EvalDeps,
  project: BatchProjectRecord,
  run: BatchRunRecord,
): Promise<Result<RunFacts | null, AggregateError>> {
  if (run.outcome === "infrastructure_error") {
    return { ok: true, value: null };
  }
  const cloneRoot = join(deps.evalRoot, run.cloneRoot);

  let snapshotText: string;
  let eventsText: string;
  try {
    [snapshotText, eventsText] = await Promise.all([
      readFile(join(deps.evalRoot, run.snapshotPath), "utf8"),
      readFile(join(deps.evalRoot, run.eventsPath), "utf8"),
    ]);
  } catch (error) {
    return failure(
      "read_failed",
      `读取工程 ${project.projectId} 的运行产物失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let snapshot: RunState;
  try {
    const parsed = JSON.parse(snapshotText) as unknown;
    if (!isPlainObject(parsed) || !Array.isArray(parsed.taskOrder) || !isPlainObject(parsed.tasks)) {
      return failure("read_failed", `工程 ${project.projectId} 的快照结构不合法`);
    }
    snapshot = parsed as unknown as RunState;
  } catch (error) {
    return failure(
      "read_failed",
      `工程 ${project.projectId} 的快照不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const events = readEvents(eventsText);
  if (!events.ok) {
    return failure("read_failed", `工程 ${project.projectId} 的 ${events.error}`);
  }
  const issue = checkConsistency(events.value, snapshot);
  if (issue !== null) {
    return failure("inconsistent", `工程 ${project.projectId}: ${issue}`);
  }
  return { ok: true, value: collectFacts(events.value, snapshot, run, cloneRoot) };
}

function latestRunOf(project: BatchProjectRecord): BatchRunRecord | undefined {
  return project.runs.at(-1);
}

function reasonForExcluded(projectId: string, run: BatchRunRecord | undefined): string {
  if (run === undefined) return `工程 ${projectId} 未运行`;
  return `工程 ${projectId} 被剔除：${run.message ?? "基础设施错误"}`;
}

export async function aggregateBatch(
  deps: EvalDeps,
  input: AggregateInput,
): Promise<Result<AggregateResult, AggregateError>> {
  const goldByKey = new Map(
    input.gold.samples.map((sample) => [
      sampleKey(sample.projectId, sample.commit, sample.file),
      sample,
    ]),
  );
  const preHashes = new Map(
    input.record.samples.map((sample) => [
      sampleKey(sample.projectId, sample.commit, sample.file),
      sample.preSha256,
    ]),
  );

  for (const sample of input.gold.samples) {
    const key = sampleKey(sample.projectId, sample.commit, sample.file);
    const expected = preHashes.get(key);
    if (expected === undefined) {
      return failure("gold_violation", `批次记录缺少样本 ${key} 的预标指纹`);
    }
    if (expected !== preFingerprint(sample.pre)) {
      return failure("gold_violation", `样本 ${key} 的预标在开跑后被改动`);
    }
  }

  const projectRuns = new Map<string, BatchRunRecord | undefined>();
  const projectFacts = new Map<string, RunFacts | null>();
  const infrastructure: InfrastructureEntry[] = [];

  for (const project of input.record.projects) {
    const run = latestRunOf(project);
    projectRuns.set(project.projectId, run);
    if (run === undefined) {
      infrastructure.push({ projectId: project.projectId, runId: null, message: "工程未运行" });
      projectFacts.set(project.projectId, null);
      continue;
    }
    const facts = await readRunFacts(deps, project, run);
    if (!facts.ok) return facts;
    projectFacts.set(project.projectId, facts.value);
    if (facts.value === null) {
      infrastructure.push({
        projectId: project.projectId,
        runId: run.runId,
        message: run.message ?? "基础设施错误",
      });
    }
  }

  const samples: SampleResult[] = [];
  const acceptedByRun = new Map<string, { cloneRoot: string; patchIds: string[] }>();

  for (const project of input.manifest.projects) {
    const run = projectRuns.get(project.projectId);
    const facts = projectFacts.get(project.projectId) ?? null;
    for (const sample of project.samples) {
      const key = sampleKey(project.projectId, project.commit, sample.file);
      const goldSample = goldByKey.get(key);
      if (goldSample === undefined) {
        return failure("gold_violation", `清单样本 ${key} 缺少预标`);
      }
      const base = {
        projectId: project.projectId,
        commit: project.commit,
        file: sample.file,
        prelabel: goldSample.pre.verdict,
        review: goldSample.post?.verdict ?? null,
      };

      if (goldSample.pre.verdict === "uncertain") {
        samples.push({
          ...base,
          conclusion: "uncertain",
          reason: "预标不确定，未运行",
          attempts: 0,
          tokens: 0,
          estimated: false,
          acceptedCommit: null,
        });
        continue;
      }

      const task = facts?.tasks.get(sample.file);
      if (facts === null || run === undefined || task === undefined) {
        samples.push({
          ...base,
          conclusion: "incomplete",
          reason: reasonForExcluded(project.projectId, run),
          attempts: 0,
          tokens: 0,
          estimated: false,
          acceptedCommit: null,
        });
        continue;
      }

      const mapped = conclusionOf(task.status, task.stopReason);
      const usage = facts.tokens.get(sample.file);
      samples.push({
        ...base,
        conclusion: mapped.conclusion,
        reason: mapped.reason,
        attempts: task.attempts,
        tokens: usage?.tokens ?? 0,
        estimated: usage?.estimated ?? false,
        acceptedCommit: null,
      });

      if (mapped.conclusion === "accept" && task.acceptedPatchIds.length > 0) {
        const bucket = acceptedByRun.get(run.runId) ?? {
          cloneRoot: join(deps.evalRoot, run.cloneRoot),
          patchIds: [],
        };
        for (const patchId of task.acceptedPatchIds) {
          if (!bucket.patchIds.includes(patchId)) bucket.patchIds.push(patchId);
        }
        acceptedByRun.set(run.runId, bucket);
      }
    }
  }

  if (acceptedByRun.size > 0) {
    const commitByPatch = new Map<string, string>();
    for (const [runId, bucket] of acceptedByRun) {
      const looked = await deps.lookupCommits({
        cloneRoot: bucket.cloneRoot,
        runId,
        patchIds: bucket.patchIds,
      });
      if (!looked.ok) {
        return failure(
          "commit_lookup_failed",
          `工程 run ${runId} 的接受提交反查失败: ${looked.error.message}`,
        );
      }
      for (const [patchId, commit] of looked.value) {
        commitByPatch.set(patchId, commit);
      }
    }

    for (const sample of samples) {
      if (sample.conclusion !== "accept") continue;
      const project = input.record.projects.find((item) => item.projectId === sample.projectId);
      const run = project === undefined ? undefined : latestRunOf(project);
      const facts = projectFacts.get(sample.projectId);
      const task = facts?.tasks.get(sample.file);
      if (run === undefined || facts === null || task === undefined) continue;
      const commit = task.acceptedPatchIds
        .map((patchId) => commitByPatch.get(patchId))
        .find((value) => value !== undefined);
      if (commit === undefined) {
        return failure(
          "commit_lookup_failed",
          `样本 ${sample.projectId}:${sample.file} 的接受补丁未找到对应提交`,
        );
      }
      sample.acceptedCommit = commit;
    }
  }

  for (const sample of samples) {
    const goldSample = goldByKey.get(
      sampleKey(sample.projectId, sample.commit, sample.file),
    );
    if (goldSample?.post !== undefined && sample.conclusion !== "accept") {
      return failure(
        "gold_violation",
        `样本 ${sample.projectId}:${sample.file} 的复核写在非接受样本上（结论 ${sample.conclusion}）`,
      );
    }
  }

  const projectMetrics: ProjectMetrics[] = input.manifest.projects.map((project) => ({
    projectId: project.projectId,
    ...computeMetrics(samples.filter((sample) => sample.projectId === project.projectId)),
  }));

  const metrics = computeMetrics(samples);
  const targetErrors = input.manifest.projects.reduce(
    (total, project) =>
      total + project.samples.reduce((count, sample) => count + sample.targetDiagnostics.length, 0),
    0,
  );

  return {
    ok: true,
    value: {
      corpus: {
        projects: input.manifest.projects.length,
        samples: samples.length,
        validSamples: metrics.validSamples,
        targetErrors,
      },
      samples,
      metrics,
      projects: projectMetrics,
      infrastructure,
      rerunProjects: input.record.projects
        .filter((project) => project.runs.length > 1)
        .map((project) => project.projectId),
    },
  };
}
