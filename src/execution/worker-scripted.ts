import type { EventUsage } from "../contracts/event";
import type { TaskId } from "../contracts/ids";
import type { Result } from "../contracts/result";
import type { WorkerError, WorkerPort, WorkerRequest, WorkerResponse } from "../contracts/ports";

export interface ScriptedResponse {
  taskId: TaskId;
  attemptNo: number;
  response: WorkerResponse;
}

export interface ScriptedPlan {
  responses: ScriptedResponse[];
}

export function createScriptedWorker(plan: ScriptedPlan): WorkerPort {
  return {
    async propose(req: WorkerRequest): Promise<Result<WorkerResponse, WorkerError>> {
      const entry = plan.responses.find(
        (item) => item.taskId === req.taskId && item.attemptNo === req.attemptNo,
      );
      if (entry === undefined) {
        return {
          ok: false,
          error: {
            code: "unavailable",
            message: `脚本化执行方没有为 (${req.taskId}, 第 ${req.attemptNo} 次) 提供响应`,
          },
        };
      }
      return { ok: true, value: entry.response };
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export type ScriptedPlanError = { code: "invalid_plan"; message: string };

function invalidPlan(message: string): Result<never, ScriptedPlanError> {
  return { ok: false, error: { code: "invalid_plan", message } };
}

function parseUsage(raw: unknown): EventUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const usage: EventUsage = {};
  if (typeof raw.inputTokens === "number") usage.inputTokens = raw.inputTokens;
  if (typeof raw.outputTokens === "number") usage.outputTokens = raw.outputTokens;
  if (typeof raw.costUsd === "number") usage.costUsd = raw.costUsd;
  if (typeof raw.estimated === "boolean") usage.estimated = raw.estimated;
  return Object.keys(usage).length === 0 ? undefined : usage;
}

export function parseScriptedPlan(raw: string): Result<ScriptedPlan, ScriptedPlanError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return invalidPlan(`plan 不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.responses)) {
    return invalidPlan('plan 必须是 { "responses": [...] }');
  }

  const responses: ScriptedResponse[] = [];
  for (const item of parsed.responses) {
    if (!isRecord(item) || typeof item.taskId !== "string" || typeof item.attemptNo !== "number") {
      return invalidPlan("plan.responses 的每一项必须包含 taskId 与 attemptNo");
    }
    const response = item.response;
    if (!isRecord(response)) {
      return invalidPlan(`任务 ${item.taskId} 的 response 缺失`);
    }
    if (response.kind === "blocked") {
      if (typeof response.reason !== "string") {
        return invalidPlan(`任务 ${item.taskId} 的 blocked 响应缺少 reason`);
      }
      const usage = parseUsage(response.usage);
      responses.push({
        taskId: item.taskId,
        attemptNo: item.attemptNo,
        response: {
          kind: "blocked",
          reason: response.reason,
          ...(usage === undefined ? {} : { usage }),
        },
      });
      continue;
    }
    if (response.kind === "patch") {
      if (typeof response.diff !== "string" || !Array.isArray(response.changedFiles)) {
        return invalidPlan(`任务 ${item.taskId} 的 patch 响应缺少 diff 或 changedFiles`);
      }
      const usage = parseUsage(response.usage);
      responses.push({
        taskId: item.taskId,
        attemptNo: item.attemptNo,
        response: {
          kind: "patch",
          diff: response.diff,
          changedFiles: response.changedFiles.filter(
            (file: unknown): file is string => typeof file === "string",
          ),
          ...(usage === undefined ? {} : { usage }),
        },
      });
      continue;
    }
    return invalidPlan(`任务 ${item.taskId} 的 response.kind 必须是 patch 或 blocked`);
  }

  return { ok: true, value: { responses } };
}
