import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeMetrics, type AggregateResult, type SampleResult } from "./aggregate";
import type { BatchRecord } from "./batch";
import { decideStatus, renderReport, writeReport, type Summary } from "./report";

const COMMIT = "a".repeat(40);
const NOW = "2026-12-17T11:00:00.000Z";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function sample(overrides: Partial<SampleResult> = {}): SampleResult {
  return {
    projectId: "p1",
    commit: COMMIT,
    file: "src/a.ts",
    prelabel: "accept",
    conclusion: "accept",
    reason: null,
    attempts: 1,
    tokens: 100,
    estimated: false,
    acceptedCommit: "commit-1",
    review: "correct",
    ...overrides,
  };
}

function aggregateOf(
  samples: SampleResult[],
  infrastructure: AggregateResult["infrastructure"] = [],
): AggregateResult {
  const metrics = computeMetrics(samples);
  return {
    corpus: {
      projects: 1,
      samples: samples.length,
      validSamples: metrics.validSamples,
      targetErrors: samples.length,
    },
    samples,
    metrics,
    projects: [{ projectId: "p1", ...metrics }],
    infrastructure,
  };
}

function fullCorpusSamples(): SampleResult[] {
  return [
    sample(),
    ...Array.from({ length: 25 }, (_, index) =>
      sample({
        file: `src/uncertain-${index}.ts`,
        prelabel: "uncertain",
        conclusion: "uncertain",
        tokens: 0,
        acceptedCommit: null,
        review: null,
      }),
    ),
  ];
}

function runRecord(runId: string): BatchRecord["projects"][number]["runs"][number] {
  return {
    runId,
    startedAt: NOW,
    finishedAt: NOW,
    status: "failed",
    stopReason: "queue_empty",
    counts: { succeeded: 1, failed: 0, needsHuman: 0, pending: 0 },
    outcome: "completed",
    cloneRoot: "repos/p1",
    runsRoot: "repos/p1/.supervisor/runs",
    eventsPath: `repos/p1/.supervisor/runs/${runId}/events.jsonl`,
    snapshotPath: `repos/p1/.supervisor/runs/${runId}/state.json`,
  };
}

function recordOf(runs = 1, only: string[] = []): BatchRecord {
  return {
    schemaVersion: 1,
    batchId: "batch-1",
    createdAt: NOW,
    repoCommit: "f".repeat(40),
    manifest: { path: "manifest.json", sha256: "sha256:x" },
    gold: { path: "gold.json", sha256: "sha256:y" },
    only,
    samples: [],
    projects: [
      {
        projectId: "p1",
        commit: COMMIT,
        runs: [runRecord("run-1"), runRecord("run-2")].slice(0, runs),
      },
    ],
  };
}

function summaryOf(aggregated: AggregateResult, status: "draft" | "baseline"): Summary {
  return {
    schemaVersion: 1,
    batchId: "batch-1",
    generatedAt: NOW,
    status,
    corpus: aggregated.corpus,
    projects: aggregated.projects.map(({ projectId, ...metrics }) => ({
      projectId,
      runs: 1,
      rerun: false,
      metrics,
    })),
    samples: aggregated.samples,
    metrics: aggregated.metrics,
    infrastructure: aggregated.infrastructure,
  };
}

describe("report: 状态判定", () => {
  it("覆盖全部有效样本、无剔除、无重跑且复核覆盖率 100% 时为正式", () => {
    expect(decideStatus(recordOf(), aggregateOf(fullCorpusSamples()))).toBe("baseline");
  });

  it("试跑批次（不足 26 个任务）即使复核齐全也为草稿", () => {
    const aggregated = aggregateOf([
      sample(),
      ...Array.from({ length: 9 }, (_, index) =>
        sample({
          file: `src/trial-${index}.ts`,
          prelabel: "uncertain",
          conclusion: "uncertain",
          tokens: 0,
          acceptedCommit: null,
          review: null,
        }),
      ),
    ]);

    expect(decideStatus(recordOf(), aggregated)).toBe("draft");
  });

  it("存在待复核样本时为草稿", () => {
    const aggregated = aggregateOf([
      sample(),
      sample({ file: "src/b.ts", review: null }),
    ]);

    expect(decideStatus(recordOf(), aggregated)).toBe("draft");
  });

  it("存在未完成样本时为草稿", () => {
    const aggregated = aggregateOf([
      sample(),
      sample({
        file: "src/b.ts",
        conclusion: "incomplete",
        reason: "预算耗尽",
        acceptedCommit: null,
        review: null,
      }),
    ]);

    expect(decideStatus(recordOf(), aggregated)).toBe("draft");
  });

  it("重跑过或使用 --only 的批次为草稿", () => {
    const aggregated = aggregateOf([sample()]);

    expect(decideStatus(recordOf(2), aggregated)).toBe("draft");
    expect(decideStatus(recordOf(1, ["p1"]), aggregated)).toBe("draft");
  });

  it("存在工程剔除时为草稿", () => {
    const aggregated = aggregateOf(
      [sample()],
      [{ projectId: "p2", runId: "run-2", message: "setup 失败" }],
    );

    expect(decideStatus(recordOf(), aggregated)).toBe("draft");
  });
});

describe("report: 渲染与落盘", () => {
  it("summary.json 顶层字段完整，report.md 为中文且包含全部规定段落", async () => {
    const evalRoot = await mkdtemp(join(tmpdir(), "eval-report-"));
    dirs.push(evalRoot);
    const aggregated = aggregateOf([
      sample(),
      sample({ file: "src/b.ts", prelabel: "reject", conclusion: "reject", review: null, acceptedCommit: null }),
      sample({
        file: "src/c.ts",
        prelabel: "reject",
        conclusion: "incomplete",
        reason: "预算耗尽",
        review: null,
        acceptedCommit: null,
      }),
    ]);

    const written = await writeReport(evalRoot, recordOf(), aggregated, NOW);

    expect(written.ok).toBe(true);
    if (!written.ok) return;

    const summary = JSON.parse(await readFile(written.value.summaryPath, "utf8")) as Summary;
    expect(summary.schemaVersion).toBe(1);
    expect(summary.batchId).toBe("batch-1");
    expect(summary.generatedAt).toBe(NOW);
    expect(summary.status).toBe("draft");
    expect(summary.corpus.projects).toBe(1);
    expect(summary.projects).toHaveLength(1);
    expect(summary.samples).toHaveLength(3);
    expect(summary.metrics).toEqual(aggregated.metrics);
    expect(summary.infrastructure).toEqual([]);

    const markdown = await readFile(written.value.reportPath, "utf8");
    for (const section of [
      "# M5 评估批次报告",
      "## 摘要",
      "## 每工程",
      "## 逐样本",
      "## 待复核清单",
      "## 剔除与未完成清单",
      "## 口径",
    ]) {
      expect(markdown).toContain(section);
    }
    expect(markdown).toContain("草稿");
    expect(markdown).toContain("commit-1");
    expect(markdown).toContain("预算耗尽");
    expect(markdown).not.toContain("直方图");
    expect(markdown).not.toContain("verdict.recorded");
  });

  it("正式批次报告标记正式，并标注重跑工程", async () => {
    const aggregated = aggregateOf(fullCorpusSamples());
    const summary = summaryOf(aggregated, "baseline");
    summary.projects[0]!.rerun = true;

    const markdown = renderReport(summary);

    expect(markdown).toContain("正式");
    expect(markdown).toContain("重跑过的工程：p1");
    expect(markdown).toContain("| 是 |");
  });
});
