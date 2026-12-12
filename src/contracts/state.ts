import type { BaselineDiagnostics, CommandSpec } from "./diagnostic";
import type { Event } from "./event";
import type { Autonomy, IsoTimestamp, PatchId, RunId, TaskId } from "./ids";
import type { Result } from "./result";
import type { TaskPlan, TaskStatus, TaskStopReason } from "./task";

export type RunStatus = "running" | "succeeded" | "failed" | "needs_human";

export type StopReason = "queue_empty" | "infrastructure_error" | "budget_exhausted";

export interface BudgetState {
  limit: number | null;
  usedTokens: number;
  estimated: boolean;
}

export interface RunCounts {
  succeeded: number;
  failed: number;
  needsHuman: number;
  pending: number;
}

export interface TaskState {
  id: TaskId;
  plan: TaskPlan;
  status: TaskStatus;
  attemptCount: number;
  consecutiveSameErrorCount: number;
  lastErrorSignature: string | null;
  acceptedPatchIds: PatchId[];
  taskStopReason: TaskStopReason | null;
  feedback: string[];
}

export interface RunState {
  runId: RunId;
  status: RunStatus;
  autonomy: Autonomy;
  repoRoot: string;
  command: CommandSpec;
  baseline: BaselineDiagnostics;
  taskOrder: TaskId[];
  tasks: Record<TaskId, TaskState>;
  currentTaskId: TaskId | null;
  totalAttempts: number;
  stopReason: StopReason | null;
  budget?: BudgetState;
  startedAt: IsoTimestamp;
  finishedAt: IsoTimestamp | null;
  lastSeq: number;
}

export interface StateStore {
  read(): Promise<Result<RunState, StateStoreError>>;
  write(next: RunState): Promise<Result<void, StateStoreError>>;
  appendEvent(event: Event): Promise<Result<void, StateStoreError>>;
}

export type StateStoreError = {
  code: "read_failed" | "write_failed" | "event_append_failed";
  message: string;
};
