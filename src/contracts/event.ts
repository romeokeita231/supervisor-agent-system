import type { CommandSpec, EvidenceRef } from "./diagnostic";
import type { Autonomy, FilePath, IsoTimestamp, PatchId, RunId, TaskId } from "./ids";
import type { ArtifactRef } from "./patch";
import type { PolicyHit } from "./policy";
import type { RunCounts, RunStatus, StopReason } from "./state";
import type { TaskStatus, TaskStopReason } from "./task";
import type { Verdict } from "./verdict";

export interface EventBase {
  seq: number;
  runId: RunId;
  at: IsoTimestamp;
  usage?: EventUsage;
}

export interface EventUsage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  estimated?: boolean;
}

export interface RunStartedEvent extends EventBase {
  kind: "run.started";
  autonomy: Autonomy;
  repoRoot: string;
  command: CommandSpec;
  taskCount: number;
}

export interface RunResumedEvent extends EventBase {
  kind: "run.resumed";
  taskId: TaskId | null;
  attemptNo: number;
  skippedTasks: number;
}

export interface TaskStartedEvent extends EventBase {
  kind: "task.started";
  taskId: TaskId;
  attemptNo: number;
  files: FilePath[];
  targetErrorCount: number;
}

export interface VerdictEvent extends EventBase {
  kind: "verdict.recorded";
  taskId: TaskId;
  attemptNo: number;
  passed: boolean;
  verdict: Verdict | null;
  violations: PolicyHit[];
  errorSummary: string;
  changedFiles: FilePath[];
  feedbackToWorker: string | null;
  evidenceRefs: EvidenceRef[];
}

export interface TaskFinishedEvent extends EventBase {
  kind: "task.finished";
  taskId: TaskId;
  status: TaskStatus;
  attempts: number;
  taskStopReason: TaskStopReason | null;
  acceptedPatchIds: PatchId[];
}

export interface RunStoppedEvent extends EventBase {
  kind: "run.stopped";
  status: RunStatus;
  stopReason: StopReason;
  counts: RunCounts;
  totalAttempts: number;
  finalCheck: {
    ran: boolean;
    ok: boolean;
    errorCount: number;
  };
  acceptedPatchIds: PatchId[];
  artifact: ArtifactRef | null;
  budget?: { limit: number | null; used: number; estimated: boolean };
}

export interface BudgetEvent extends EventBase {
  kind: "budget.recorded";
  taskId: TaskId;
  attemptNo: number;
  source: "worker" | "intent";
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  estimated: boolean;
  usedTokens: number;
}

export type Event =
  | RunStartedEvent
  | RunResumedEvent
  | TaskStartedEvent
  | VerdictEvent
  | TaskFinishedEvent
  | RunStoppedEvent
  | BudgetEvent;
