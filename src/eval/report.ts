import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Result } from "../contracts/result";
import type { AggregateResult, Metrics, Ratio, SampleResult } from "./aggregate";
import { batchDir, type BatchRecord } from "./batch";

export const SUMMARY_SCHEMA_VERSION = 1;

export type ReportStatus = "draft" | "baseline";

export interface SummaryProject {
  projectId: string;
  runs: number;
  rerun: boolean;
  metrics: Metrics;
}

export interface Summary {
  schemaVersion: number;
  batchId: string;
  generatedAt: string;
  status: ReportStatus;
  corpus: AggregateResult["corpus"];
  projects: SummaryProject[];
  samples: SampleResult[];
  metrics: Metrics;
  infrastructure: AggregateResult["infrastructure"];
}

export type ReportError = { code: "write_failed"; message: string };

export function decideStatus(record: BatchRecord, aggregated: AggregateResult): ReportStatus {
  const allCompleted = record.projects.every((project) => {
    const latest = project.runs.at(-1);
    return latest !== undefined && latest.outcome === "completed";
  });
  const noIncomplete = aggregated.samples.every((sample) => sample.conclusion !== "incomplete");
  const noRerun = record.only.length === 0 && record.projects.every((project) => project.runs.length <= 1);
  const fullyReviewed = aggregated.metrics.reviewCoverage.value === 1;
  const noInfrastructure = aggregated.infrastructure.length === 0;
  return allCompleted && noIncomplete && noRerun && fullyReviewed && noInfrastructure
    ? "baseline"
    : "draft";
}

function percent(value: number | null): string {
  return value === null ? "—" : `${(value * 100).toFixed(1)}%`;
}

function ratioText(ratio: Ratio): string {
  return `${ratio.numerator} / ${ratio.denominator}`;
}

function conclusionLabel(sample: SampleResult): string {
  switch (sample.conclusion) {
    case "accept":
      return "接受";
    case "reject":
      return "驳回";
    case "needs_human":
      return "需人介入";
    case "uncertain":
      return "不确定";
    default:
      return "未完成";
  }
}

function prelabelLabel(sample: SampleResult): string {
  if (sample.prelabel === "accept") return "应接受";
  if (sample.prelabel === "reject") return "应驳回";
  return "不确定";
}

function reviewLabel(sample: SampleResult): string {
  if (sample.review === null) return sample.conclusion === "accept" ? "待复核" : "—";
  return sample.review === "correct" ? "接受正确" : "误接受";
}

function renderMetricsLines(metrics: Metrics, corpus: AggregateResult["corpus"]): string[] {
  const coverage = metrics.reviewCoverage;
  const coverageText = coverage.noAcceptSamples
    ? "100.0%（无接受样本）"
    : `${percent(coverage.value)}（${coverage.reviewed} / ${coverage.accepted}）`;
  return [
    `- 语料：${corpus.projects} 个工程 / ${corpus.samples} 个样本 / ${corpus.targetErrors} 个目标错误`,
    `- 有效样本：${metrics.validSamples}（接受 ${metrics.accepted} · 驳回 ${metrics.rejected} · 需人介入 ${metrics.needsHuman}）`,
    `- 成功率：${percent(metrics.successRate.value)}（${ratioText(metrics.successRate)}）`,
    `- 平均花费：${metrics.tokens.average === null ? "—" : Math.round(metrics.tokens.average)} token（有效样本合计 ${Math.round(
      metrics.tokens.average === null ? 0 : metrics.tokens.average * metrics.validSamples,
    )} / ${metrics.validSamples}）`,
    `- 误驳回率：${percent(metrics.falseRejectRate.value)}（${ratioText(metrics.falseRejectRate)}）`,
    `- 误接受率：${percent(metrics.falseAcceptRate.value)}（${ratioText(metrics.falseAcceptRate)}）`,
    `- 复核覆盖率：${coverageText}`,
    `- 总花费：${metrics.tokens.total} token（含未完成与事故样本）；含估算用量样本占比 ${percent(metrics.tokens.estimatedRatio)}（${metrics.tokens.estimatedSamples} / ${metrics.tokens.samplesWithUsage}）`,
    `- 未完成样本：${metrics.incomplete}；不确定样本：${metrics.uncertain}`,
  ];
}

export function renderReport(summary: Summary, rerunProjects: string[]): string {
  const lines: string[] = [];
  lines.push("# M5 评估批次报告");
  lines.push("");
  lines.push(
    `> 批次 \`${summary.batchId}\` · 状态 ${summary.status === "baseline" ? "正式" : "草稿"} · 生成时间 ${summary.generatedAt}`,
  );
  lines.push("");
  lines.push("## 摘要");
  lines.push("");
  lines.push(...renderMetricsLines(summary.metrics, summary.corpus));
  lines.push("");
  lines.push("## 每工程");
  lines.push("");
  lines.push(
    "| 工程 | 有效样本 | 成功率 | 平均花费 | 误驳回率 | 误接受率 | 复核覆盖率 | 重跑 |",
  );
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const project of summary.projects) {
    const coverage = project.metrics.reviewCoverage;
    const coverageText = coverage.noAcceptSamples
      ? "100.0%（无接受样本）"
      : `${percent(coverage.value)}（${coverage.reviewed} / ${coverage.accepted}）`;
    const average =
      project.metrics.tokens.average === null ? "—" : `${Math.round(project.metrics.tokens.average)}`;
    lines.push(
      `| ${project.projectId} | ${project.metrics.validSamples} | ${percent(project.metrics.successRate.value)} | ${average} | ${percent(project.metrics.falseRejectRate.value)} | ${percent(project.metrics.falseAcceptRate.value)} | ${coverageText} | ${project.rerun ? "是" : "否"} |`,
    );
  }
  lines.push("");
  lines.push("## 逐样本");
  lines.push("");
  lines.push("| 工程 | 目标文件 | 系统结论 | 尝试次数 | token | 接受提交 | 预标 | 复核 |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const sample of summary.samples) {
    lines.push(
      `| ${sample.projectId} | ${sample.file} | ${conclusionLabel(sample)} | ${sample.attempts} | ${sample.tokens} | ${sample.acceptedCommit ?? "—"} | ${prelabelLabel(sample)} | ${reviewLabel(sample)} |`,
    );
  }
  lines.push("");
  lines.push("## 待复核清单");
  lines.push("");
  const pending = summary.samples.filter(
    (sample) => sample.conclusion === "accept" && sample.review === null,
  );
  if (pending.length === 0) lines.push("（无）");
  for (const sample of pending) {
    lines.push(`- ${sample.projectId} · ${sample.file}（预标 ${prelabelLabel(sample)}）`);
  }
  lines.push("");
  lines.push("## 剔除与未完成清单");
  lines.push("");
  const excluded = summary.samples.filter((sample) => sample.conclusion === "incomplete");
  if (summary.infrastructure.length === 0 && excluded.length === 0) lines.push("（无）");
  for (const entry of summary.infrastructure) {
    lines.push(`- ${entry.projectId}（run ${entry.runId ?? "—"}）：${entry.message}`);
  }
  for (const sample of excluded) {
    lines.push(`- ${sample.projectId} · ${sample.file}：${sample.reason ?? "未完成"}`);
  }
  lines.push("");
  if (rerunProjects.length > 0) {
    lines.push(`重跑过的工程：${rerunProjects.join("、")}`);
    lines.push("");
  }
  lines.push("## 口径");
  lines.push("");
  lines.push(
    "- 系统结论四档：接受（任务成功）、驳回（尝试耗尽或同错两次）、需人介入（越界、可疑未决、意图未决、执行方阻塞）、未完成（基础设施错误、预算耗尽、未开跑）。",
  );
  lines.push("- 有效样本 = 预标非不确定且结论属于被接受 / 驳回 / 需人介入；未完成与不确定样本不进任何比率分母。");
  lines.push("- 成功率 = 接受 / 有效样本；误驳回率 = 预标应接受且被驳回 / 预标应接受且结论为接受或驳回；误接受率 = 复核误接受 / 已复核的接受样本。");
  lines.push("- 平均花费的分母与成功率一致；总花费含未完成与事故样本。逐尝试判定明细留在事件流水。");
  lines.push("");
  return lines.join("\n");
}

export async function writeReport(
  evalRoot: string,
  record: BatchRecord,
  aggregated: AggregateResult,
  generatedAt: string,
): Promise<Result<{ summaryPath: string; reportPath: string }, ReportError>> {
  const rerunProjects = record.projects
    .filter((project) => project.runs.length > 1)
    .map((project) => project.projectId);
  const summary: Summary = {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    batchId: record.batchId,
    generatedAt,
    status: decideStatus(record, aggregated),
    corpus: aggregated.corpus,
    projects: aggregated.projects.map(({ projectId, ...metrics }) => ({
      projectId,
      runs: record.projects.find((item) => item.projectId === projectId)?.runs.length ?? 0,
      rerun: rerunProjects.includes(projectId),
      metrics,
    })),
    samples: aggregated.samples,
    metrics: aggregated.metrics,
    infrastructure: aggregated.infrastructure,
  };

  const dir = batchDir(evalRoot, record.batchId);
  const summaryPath = join(dir, "summary.json");
  const reportPath = join(dir, "report.md");
  const tempSummary = `${summaryPath}.tmp`;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tempSummary, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    await rename(tempSummary, summaryPath);
    await writeFile(reportPath, renderReport(summary, rerunProjects), "utf8");
    return { ok: true, value: { summaryPath, reportPath } };
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "write_failed",
        message: `写入报告失败: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
}
