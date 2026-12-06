import type { Diagnostic } from "./diagnostic";
import type { FilePath, TaskId } from "./ids";

export type TaskStatus = "pending" | "running" | "succeeded" | "failed" | "needs_human";

export type TaskStopReason =
  | "max_attempts"
  | "same_error_twice"
  | "global_attempt_cap"
  | "worker_blocked"
  | "out_of_scope_change"
  | "infrastructure_error";

export interface TaskPlan {
  taskId: TaskId;
  files: FilePath[];
  targetDiagnostics: Diagnostic[];
}
