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

function validateSnapshot(value: unknown, expectedRunId: string): string | null {
  if (!isPlainObject(value)) return "快照不是 JSON 对象";
  if (typeof value.runId !== "string") return "缺少必填字段 runId（string）";
  if (value.runId !== expectedRunId) {
    return `字段 runId 与绑定的运行不一致：${value.runId} !== ${expectedRunId}`;
  }
  if (typeof value.status !== "string") return "缺少必填字段 status（string）";
  if (!Array.isArray(value.taskOrder)) return "缺少必填字段 taskOrder（array）";
  if (!isPlainObject(value.tasks)) return "缺少必填字段 tasks（object）";
  if (typeof value.totalAttempts !== "number") return "缺少必填字段 totalAttempts（number）";
  if (typeof value.lastSeq !== "number") return "缺少必填字段 lastSeq（number）";
  if (typeof value.startedAt !== "string") return "缺少必填字段 startedAt（string）";
  if (value.budget !== undefined && !isPlainObject(value.budget)) {
    return "字段 budget 必须为 object";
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
