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

export function parseScriptedPlan(raw: string): ScriptedPlan {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || !Array.isArray(parsed.responses)) {
    throw new Error("plan 必须是 { \"responses\": [...] }");
  }

  const responses: ScriptedResponse[] = parsed.responses.map((item: unknown) => {
    if (!isRecord(item) || typeof item.taskId !== "string" || typeof item.attemptNo !== "number") {
      throw new Error("plan.responses 的每一项必须包含 taskId 与 attemptNo");
    }
    const response = item.response;
    if (!isRecord(response)) {
      throw new Error(`任务 ${item.taskId} 的 response 缺失`);
    }
    if (response.kind === "blocked") {
      if (typeof response.reason !== "string") {
        throw new Error(`任务 ${item.taskId} 的 blocked 响应缺少 reason`);
      }
      return {
        taskId: item.taskId,
        attemptNo: item.attemptNo,
        response: { kind: "blocked", reason: response.reason },
      };
    }
    if (response.kind === "patch") {
      if (typeof response.diff !== "string" || !Array.isArray(response.changedFiles)) {
        throw new Error(`任务 ${item.taskId} 的 patch 响应缺少 diff 或 changedFiles`);
      }
      return {
        taskId: item.taskId,
        attemptNo: item.attemptNo,
        response: {
          kind: "patch",
          diff: response.diff,
          changedFiles: response.changedFiles.filter(
            (file: unknown): file is string => typeof file === "string",
          ),
        },
      };
    }
    throw new Error(`任务 ${item.taskId} 的 response.kind 必须是 patch 或 blocked`);
  });

  return { responses };
}
