import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { IsoTimestamp } from "../contracts/ids";
import type { Result } from "../contracts/result";
import type { RunCounts, RunStatus, StopReason } from "../contracts/state";

export const BATCH_SCHEMA_VERSION = 1;

export interface BatchSampleRecord {
  projectId: string;
  commit: string;
  file: string;
  preSha256: string;
}

export interface BatchRunRecord {
  runId: string;
  startedAt: IsoTimestamp;
  finishedAt: IsoTimestamp | null;
  status: RunStatus;
  stopReason: StopReason | null;
  counts: RunCounts;
  outcome: "completed" | "infrastructure_error";
  message?: string;
  cloneRoot: string;
  runsRoot: string;
  eventsPath: string;
  snapshotPath: string;
}

export interface BatchProjectRecord {
  projectId: string;
  commit: string;
  runs: BatchRunRecord[];
}

export interface BatchRecord {
  schemaVersion: number;
  batchId: string;
  createdAt: IsoTimestamp;
  repoCommit: string;
  manifest: { path: string; sha256: string };
  gold: { path: string; sha256: string };
  only: string[];
  samples: BatchSampleRecord[];
  projects: BatchProjectRecord[];
}

export type BatchError = { code: "invalid_batch" | "read_failed" | "write_failed"; message: string };

const BATCH_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

export function defaultBatchId(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

export function isValidBatchId(batchId: string): boolean {
  return BATCH_ID_PATTERN.test(batchId) && batchId !== "." && batchId !== "..";
}

export function batchDir(evalRoot: string, batchId: string): string {
  return join(evalRoot, "batches", batchId);
}

export function batchRecordPath(evalRoot: string, batchId: string): string {
  return join(batchDir(evalRoot, batchId), "batch.json");
}

export function latestRun(project: BatchProjectRecord): BatchRunRecord | undefined {
  return project.runs.at(-1);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateBatch(value: unknown, expectedBatchId: string): string | null {
  if (!isPlainObject(value)) return "批次记录不是 JSON 对象";
  if (value.schemaVersion !== BATCH_SCHEMA_VERSION) {
    return `批次记录 schemaVersion 必须是 ${BATCH_SCHEMA_VERSION}`;
  }
  if (value.batchId !== expectedBatchId) {
    return `批次标识不一致：${String(value.batchId)} !== ${expectedBatchId}`;
  }
  if (typeof value.createdAt !== "string") return "批次记录缺少必填字段 createdAt";
  if (typeof value.repoCommit !== "string") return "批次记录缺少必填字段 repoCommit";
  if (!isPlainObject(value.manifest) || typeof value.manifest.sha256 !== "string") {
    return "批次记录缺少清单指纹";
  }
  if (!isPlainObject(value.gold) || typeof value.gold.sha256 !== "string") {
    return "批次记录缺少金标准指纹";
  }
  if (!Array.isArray(value.only)) return "批次记录缺少必填字段 only";
  if (!Array.isArray(value.samples)) return "批次记录缺少必填字段 samples";
  if (!Array.isArray(value.projects)) return "批次记录缺少必填字段 projects";
  for (const project of value.projects) {
    if (!isPlainObject(project) || typeof project.projectId !== "string") {
      return "批次记录 projects 条目缺少 projectId";
    }
    if (!Array.isArray(project.runs)) return `批次记录工程 ${project.projectId} 缺少 runs`;
    for (const run of project.runs) {
      if (!isPlainObject(run) || typeof run.runId !== "string") {
        return `批次记录工程 ${project.projectId} 的 run 缺少 runId`;
      }
      if (run.outcome !== "completed" && run.outcome !== "infrastructure_error") {
        return `批次记录工程 ${project.projectId} 的 run outcome 非法`;
      }
    }
  }
  return null;
}

export async function readBatchRecord(
  evalRoot: string,
  batchId: string,
): Promise<Result<BatchRecord, BatchError>> {
  const path = batchRecordPath(evalRoot, batchId);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "read_failed",
        message: `读取批次记录失败 ${path}: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "invalid_batch",
        message: `批次记录不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
  const issue = validateBatch(parsed, batchId);
  if (issue !== null) {
    return { ok: false, error: { code: "invalid_batch", message: issue } };
  }
  return { ok: true, value: parsed as BatchRecord };
}

export async function batchRecordExists(evalRoot: string, batchId: string): Promise<boolean> {
  try {
    await stat(batchRecordPath(evalRoot, batchId));
    return true;
  } catch {
    return false;
  }
}

export async function writeBatchRecord(
  evalRoot: string,
  record: BatchRecord,
): Promise<Result<void, BatchError>> {
  const dir = batchDir(evalRoot, record.batchId);
  const path = batchRecordPath(evalRoot, record.batchId);
  const tempPath = `${path}.${process.pid}.tmp`;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tempPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    await rename(tempPath, path);
    return { ok: true, value: undefined };
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "write_failed",
        message: `写入批次记录失败 ${path}: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
}
