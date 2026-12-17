import { readFile } from "node:fs/promises";
import type { Result } from "../contracts/result";
import { aggregateBatch } from "./aggregate";
import {
  BATCH_SCHEMA_VERSION,
  batchRecordExists,
  batchRecordPath,
  readBatchRecord,
  writeBatchRecord,
  type BatchProjectRecord,
  type BatchRecord,
} from "./batch";
import type { EvalDeps } from "./deps";
import { parseGold, preFingerprint, type Gold } from "./gold";
import { runBatchProjects } from "./harness";
import { sha256 } from "./hash";
import { parseManifest, sampleKey, type Manifest } from "./manifest";
import { resolveEvalOptions } from "./options";
import { writeReport } from "./report";

async function readText(path: string): Promise<Result<string, string>> {
  try {
    return { ok: true, value: await readFile(path, "utf8") };
  } catch (error) {
    return {
      ok: false,
      error: `读取文件失败 ${path}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function emptyBatchRecord(input: {
  batchId: string;
  createdAt: string;
  repoCommit: string;
  manifestPath: string;
  manifestText: string;
  goldPath: string;
  goldText: string;
  manifest: Manifest;
  gold: Gold;
}): BatchRecord {
  const goldSamples = new Map(
    input.gold.samples.map((sample) => [
      sampleKey(sample.projectId, sample.commit, sample.file),
      sample,
    ]),
  );
  const samples = input.manifest.projects.flatMap((project) =>
    project.samples.map((sample) => {
      const key = sampleKey(project.projectId, project.commit, sample.file);
      const goldSample = goldSamples.get(key)!;
      return {
        projectId: project.projectId,
        commit: project.commit,
        file: sample.file,
        preSha256: preFingerprint(goldSample.pre),
      };
    }),
  );
  const projects: BatchProjectRecord[] = input.manifest.projects.map((project) => ({
    projectId: project.projectId,
    commit: project.commit,
    runs: [],
  }));
  return {
    schemaVersion: BATCH_SCHEMA_VERSION,
    batchId: input.batchId,
    createdAt: input.createdAt,
    repoCommit: input.repoCommit,
    manifest: { path: input.manifestPath, sha256: sha256(input.manifestText) },
    gold: { path: input.goldPath, sha256: sha256(input.goldText) },
    only: [],
    samples,
    projects,
  };
}

export async function runEvalCommand(
  argv: string[],
  deps: EvalDeps,
  processCwd: string = process.cwd(),
): Promise<number> {
  const options = resolveEvalOptions(argv, processCwd, deps.now());
  if (!options.ok) {
    process.stderr.write(`eval 参数错误: ${options.error.message}\n`);
    return 2;
  }
  const opts = options.value;

  const [manifestText, goldText] = await Promise.all([
    readText(opts.manifestPath),
    readText(opts.goldPath),
  ]);
  if (!manifestText.ok) {
    process.stderr.write(`eval 校验失败: ${manifestText.error}\n`);
    return 2;
  }
  if (!goldText.ok) {
    process.stderr.write(`eval 校验失败: ${goldText.error}\n`);
    return 2;
  }

  const manifest = parseManifest(manifestText.value);
  if (!manifest.ok) {
    process.stderr.write(`eval 清单校验失败:\n${manifest.error.messages.join("\n")}\n`);
    return 2;
  }
  const gold = parseGold(goldText.value, manifest.value);
  if (!gold.ok) {
    process.stderr.write(`eval 金标准校验失败:\n${gold.error.messages.join("\n")}\n`);
    return 2;
  }

  const projectIds = new Set(manifest.value.projects.map((project) => project.projectId));
  const unknownOnly = opts.only.filter((projectId) => !projectIds.has(projectId));
  if (unknownOnly.length > 0) {
    process.stderr.write(`eval 参数错误: 清单中不存在工程 ${unknownOnly.join(", ")}\n`);
    return 2;
  }
  if (new Set(opts.only).size !== opts.only.length) {
    process.stderr.write("eval 参数错误: --only 工程标识重复\n");
    return 2;
  }

  const existing = await batchRecordExists(deps.evalRoot, opts.batchId);
  let record: BatchRecord;
  if (existing) {
    const loaded = await readBatchRecord(deps.evalRoot, opts.batchId);
    if (!loaded.ok) {
      process.stderr.write(`eval 批次读取失败: ${loaded.error.message}\n`);
      return 2;
    }
    record = loaded.value;
    const manifestHash = sha256(manifestText.value);
    const goldHash = sha256(goldText.value);
    if (record.manifest.sha256 !== manifestHash || record.gold.sha256 !== goldHash) {
      process.stderr.write(
        "eval 校验失败: 批次记录中的清单或金标准指纹与当前文件不一致，禁止在既有批次上继续\n",
      );
      return 2;
    }
    if (!opts.recompute && opts.only.length === 0) {
      process.stderr.write("eval 参数错误: 批次已存在，重跑必须用 --only 指定工程\n");
      return 2;
    }
  } else {
    if (opts.recompute) {
      process.stderr.write("eval 参数错误: 批次不存在，无法重算报告\n");
      return 2;
    }
    const commit = await deps.repoCommit();
    if (!commit.ok) {
      process.stderr.write(`eval 批次失败: 无法读取本仓库提交: ${commit.error.message}\n`);
      return 2;
    }
    record = emptyBatchRecord({
      batchId: opts.batchId,
      createdAt: deps.now().toISOString(),
      repoCommit: commit.value,
      manifestPath: opts.manifestPath,
      manifestText: manifestText.value,
      goldPath: opts.goldPath,
      goldText: goldText.value,
      manifest: manifest.value,
      gold: gold.value,
    });
  }

  record.only = [...new Set([...record.only, ...opts.only])];

  let ran = record;
  if (!opts.recompute) {
    const problem = deps.validateRuntimeEnv?.() ?? null;
    if (problem !== null) {
      process.stderr.write(`eval 环境校验失败: ${problem}\n`);
      return 2;
    }
    if (opts.budgetTokens === null) {
      process.stderr.write("eval 参数错误: 缺少必填参数: --budget-tokens\n");
      return 2;
    }
    const initialWrite = await writeBatchRecord(deps.evalRoot, record);
    if (!initialWrite.ok) {
      process.stderr.write(`eval 批次写入失败: ${initialWrite.error.message}\n`);
      return 2;
    }
    ran = await runBatchProjects(
      deps,
      {
        manifest: manifest.value,
        only: opts.only,
        budgetTokens: opts.budgetTokens,
        skip: gold.value.samples
          .filter((sample) => sample.pre.verdict === "uncertain")
          .map((sample) => ({ projectId: sample.projectId, file: sample.file })),
      },
      record,
    );

    const written = await writeBatchRecord(deps.evalRoot, ran);
    if (!written.ok) {
      process.stderr.write(`eval 批次写入失败: ${written.error.message}\n`);
      return 2;
    }
  }

  const aggregated = await aggregateBatch(deps, {
    manifest: manifest.value,
    gold: gold.value,
    record: ran,
  });
  if (!aggregated.ok) {
    process.stderr.write(
      `eval 聚合失败 [${aggregated.error.code}]: ${aggregated.error.message}\n`,
    );
    return 2;
  }

  const report = await writeReport(deps.evalRoot, ran, aggregated.value, deps.now().toISOString());
  if (!report.ok) {
    process.stderr.write(`eval 报告写入失败: ${report.error.message}\n`);
    return 2;
  }

  process.stdout.write(`报告: ${report.value.reportPath}\n`);
  process.stdout.write(`汇总: ${report.value.summaryPath}\n`);
  process.stdout.write(`批次记录: ${batchRecordPath(deps.evalRoot, opts.batchId)}\n`);
  process.stdout.write(
    `有效样本: ${aggregated.value.metrics.validSamples}，接受 ${aggregated.value.metrics.accepted}，驳回 ${aggregated.value.metrics.rejected}，需人介入 ${aggregated.value.metrics.needsHuman}，未完成 ${aggregated.value.metrics.incomplete}\n`,
  );
  return 0;
}
