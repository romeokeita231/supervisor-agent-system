import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Event } from "../contracts/event";
import type { Result } from "../contracts/result";
import type { RunState, StateStore, StateStoreError } from "../contracts/state";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function failure(
  code: StateStoreError["code"],
  error: unknown,
): Result<never, StateStoreError> {
  return {
    ok: false,
    error: {
      code,
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

async function appendJsonLine(
  eventLogPath: string,
  event: Event,
): Promise<Result<void, StateStoreError>> {
  try {
    await mkdir(dirname(eventLogPath), { recursive: true });
    await appendFile(eventLogPath, `${JSON.stringify(event)}\n`, "utf8");
    return { ok: true, value: undefined };
  } catch (error) {
    return failure("event_append_failed", error);
  }
}

export function createMemoryStateStore(initial: RunState, eventLogPath: string): StateStore {
  let state = clone(initial);

  return {
    async read() {
      return { ok: true, value: clone(state) };
    },

    async write(next) {
      state = clone(next);
      return { ok: true, value: undefined };
    },

    appendEvent(event) {
      return appendJsonLine(eventLogPath, event);
    },
  };
}

export interface FileStateStoreOptions {
  runsRoot: string;
  eventLogPath: string;
  runId: string;
}

function sanitizeRunId(runId: string): string {
  return runId.replace(/[^A-Za-z0-9._-]/g, "_");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateTask(taskId: string, value: unknown): string | null {
  const path = `tasks.${taskId}`;
  if (!isPlainObject(value)) return `${path} 必须为 object`;
  if (typeof value.id !== "string") return `${path} 缺少必填字段 id（string）`;
  if (!isPlainObject(value.plan)) return `${path} 缺少必填字段 plan（object）`;
  if (typeof value.plan.taskId !== "string") {
    return `${path}.plan 缺少必填字段 taskId（string）`;
  }
  if (!Array.isArray(value.plan.files)) return `${path}.plan 缺少必填字段 files（array）`;
  if (!Array.isArray(value.plan.targetDiagnostics)) {
    return `${path}.plan 缺少必填字段 targetDiagnostics（array）`;
  }
  if (typeof value.status !== "string") return `${path} 缺少必填字段 status（string）`;
  if (typeof value.attemptCount !== "number") {
    return `${path} 缺少必填字段 attemptCount（number）`;
  }
  if (typeof value.consecutiveSameErrorCount !== "number") {
    return `${path} 缺少必填字段 consecutiveSameErrorCount（number）`;
  }
  if (value.lastErrorSignature !== null && typeof value.lastErrorSignature !== "string") {
    return `${path} 字段 lastErrorSignature 必须为 null 或 string`;
  }
  if (!Array.isArray(value.acceptedPatchIds)) {
    return `${path} 缺少必填字段 acceptedPatchIds（array）`;
  }
  if (value.taskStopReason !== null && typeof value.taskStopReason !== "string") {
    return `${path} 字段 taskStopReason 必须为 null 或 string`;
  }
  if (!Array.isArray(value.feedback)) return `${path} 缺少必填字段 feedback（array）`;
  return null;
}

function validateSnapshot(value: unknown, expectedRunId: string): string | null {
  if (!isPlainObject(value)) return "快照不是 JSON 对象";
  if (typeof value.runId !== "string") return "缺少必填字段 runId（string）";
  if (value.runId !== expectedRunId) {
    return `字段 runId 与绑定的运行不一致：${value.runId} !== ${expectedRunId}`;
  }
  if (typeof value.status !== "string") return "缺少必填字段 status（string）";
  if (typeof value.autonomy !== "string") return "缺少必填字段 autonomy（string）";
  if (typeof value.repoRoot !== "string") return "缺少必填字段 repoRoot（string）";
  if (!isPlainObject(value.command)) return "缺少必填字段 command（object）";
  if (typeof value.command.command !== "string") return "字段 command.command 必须是 string";
  if (!Array.isArray(value.command.args)) return "字段 command.args 必须是 array";
  if (typeof value.command.cwd !== "string") return "字段 command.cwd 必须是 string";
  if (!isPlainObject(value.baseline)) return "缺少必填字段 baseline（object）";
  if (!Array.isArray(value.baseline.diagnostics)) {
    return "字段 baseline.diagnostics 必须是 array";
  }
  if (!Array.isArray(value.baseline.errorCodes)) return "字段 baseline.errorCodes 必须是 array";
  if (!Array.isArray(value.taskOrder)) return "缺少必填字段 taskOrder（array）";
  if (!isPlainObject(value.tasks)) return "缺少必填字段 tasks（object）";
  if (value.currentTaskId !== null && typeof value.currentTaskId !== "string") {
    return "字段 currentTaskId 必须为 null 或 string";
  }
  if (typeof value.totalAttempts !== "number") return "缺少必填字段 totalAttempts（number）";
  if (value.stopReason !== null && typeof value.stopReason !== "string") {
    return "字段 stopReason 必须为 null 或 string";
  }
  if (typeof value.lastSeq !== "number") return "缺少必填字段 lastSeq（number）";
  if (typeof value.startedAt !== "string") return "缺少必填字段 startedAt（string）";
  if (value.finishedAt !== null && typeof value.finishedAt !== "string") {
    return "字段 finishedAt 必须为 null 或 string";
  }
  if (!isPlainObject(value.budget)) return "缺少必填字段 budget（object）";
  if (value.budget.limit !== null && typeof value.budget.limit !== "number") {
    return "字段 budget.limit 必须是 number 或 null";
  }
  if (typeof value.budget.usedTokens !== "number") return "字段 budget.usedTokens 必须是 number";
  if (typeof value.budget.estimated !== "boolean") {
    return "字段 budget.estimated 必须是 boolean";
  }
  const tasks = value.tasks;
  for (const taskId of value.taskOrder as unknown[]) {
    if (typeof taskId !== "string" || tasks[taskId] === undefined) {
      return `taskOrder 指向不存在的任务：${String(taskId)}`;
    }
  }
  for (const [taskId, task] of Object.entries(tasks)) {
    const issue = validateTask(taskId, task);
    if (issue !== null) return issue;
  }
  return null;
}

export function createFileStateStore(options: FileStateStoreOptions): StateStore {
  const dir = join(options.runsRoot, sanitizeRunId(options.runId));
  const snapshotPath = join(dir, "state.json");

  return {
    async read() {
      let raw: string;
      try {
        raw = await readFile(snapshotPath, "utf8");
      } catch (error) {
        return failure(
          "read_failed",
          `读取快照失败 ${snapshotPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch (error) {
        return failure(
          "read_failed",
          `快照 JSON 不可解析 ${snapshotPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      const issue = validateSnapshot(parsed, options.runId);
      if (issue !== null) {
        return failure("read_failed", `快照校验失败 ${snapshotPath}: ${issue}`);
      }
      return { ok: true, value: parsed as RunState };
    },

    async write(next) {
      const tempPath = join(dir, `state.json.${randomUUID()}.tmp`);
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(tempPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
        await rename(tempPath, snapshotPath);
        return { ok: true, value: undefined };
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        return failure("write_failed", error);
      }
    },

    appendEvent(event) {
      return appendJsonLine(options.eventLogPath, event);
    },
  };
}
