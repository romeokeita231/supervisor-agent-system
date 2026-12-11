import type { CommandSpec } from "./diagnostic";
import type { EventUsage } from "./event";
import type { FilePath, RunId, TaskId } from "./ids";
import type { AcceptedPatch, ArtifactRef, Patch } from "./patch";
import type { Result } from "./result";
import type { TaskPlan } from "./task";

export interface WorkerPort {
  propose(req: WorkerRequest): Promise<Result<WorkerResponse, WorkerError>>;
}

export interface WorkerRequest {
  taskId: TaskId;
  attemptNo: number;
  plan: TaskPlan;
  feedback: string[];
  cwd: string;
}

export type WorkerResponse =
  | { kind: "patch"; diff: string; changedFiles: FilePath[]; usage?: EventUsage }
  | { kind: "blocked"; reason: string; usage?: EventUsage };

export type WorkerError = {
  code: "unavailable" | "invalid_output";
  message: string;
};

export interface CommandRunner {
  run(spec: CommandSpec): Promise<Result<CommandResult, CommandError>>;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandError = {
  code: "spawn_failed" | "timeout";
  message: string;
};

export interface WorkspaceOpenInput {
  runId: RunId;
  repoRoot: string;
  baseRef: string;
}

export interface WorkspaceHandle {
  worktreeRoot: string;
  branch: string;
}

export interface WorkspacePort {
  open(input: WorkspaceOpenInput): Promise<Result<WorkspaceHandle, WorkspaceError>>;
  resetToAccepted(handle: WorkspaceHandle): Promise<Result<void, WorkspaceError>>;
  applyPatch(handle: WorkspaceHandle, patch: Patch): Promise<Result<void, WorkspaceError>>;
  acceptPatch(handle: WorkspaceHandle, patch: Patch): Promise<Result<AcceptedPatch, WorkspaceError>>;
  produce(handle: WorkspaceHandle): Promise<Result<ArtifactRef, WorkspaceError>>;
  close(handle: WorkspaceHandle): Promise<Result<void, WorkspaceError>>;
}

export type WorkspaceError = {
  code:
    | "open_failed"
    | "reset_failed"
    | "apply_failed"
    | "accept_failed"
    | "produce_failed"
    | "close_failed";
  message: string;
};
