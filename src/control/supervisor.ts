import { createHash } from "node:crypto";
import type { BaselineDiagnostics, CommandSpec } from "../contracts/diagnostic";
import type { Event } from "../contracts/event";
import type { Autonomy, IsoTimestamp } from "../contracts/ids";
import type { ArtifactRef, Patch } from "../contracts/patch";
import type { PolicyHit } from "../contracts/policy";
import type { CommandRunner, WorkerPort, WorkspacePort } from "../contracts/ports";
import type { Result } from "../contracts/result";
import type {
  RunCounts,
  RunState,
  RunStatus,
  StateStore,
  StopReason,
  TaskState,
} from "../contracts/state";
import type { Verdict } from "../contracts/verdict";
import { groupByFile } from "../jobs/grouper";
import { parseIntakeOutput, runIntake } from "../jobs/intake";
import { parseChangedFilesFromDiff, type Guard } from "./guard";
import type { Verifier } from "./verifier-mech";

export interface SupervisorConfig {
  autonomy: Autonomy;
  command: CommandSpec;
  maxAttemptsPerTask: number;
  maxConsecutiveSameError: number;
  globalAttemptMultiplier: number;
}

export interface SupervisorDeps {
  stateStore: StateStore;
  workspace: WorkspacePort;
  worker: WorkerPort;
  runner: CommandRunner;
  guard: Guard;
  verifier: Verifier;
  config: SupervisorConfig;
}

export interface SupervisorInput {
  runId: string;
  repoRoot: string;
  baseRef: string;
}

export interface SupervisorOutcome {
  runId: string;
  status: RunStatus;
  stopReason: StopReason;
  counts: RunCounts;
  artifact: ArtifactRef | null;
}

export type SupervisorError =
  | { code: "baseline_intake_failed"; message: string }
  | { code: "workspace_open_failed"; message: string }
  | { code: "state_store_failed"; message: string };

function nowIso(): IsoTimestamp {
  return new Date().toISOString();
}

function hashDiff(diff: string): string {
  return `sha256:${createHash("sha256").update(diff).digest("hex")}`;
}

const TARGET_TOKEN = /[^\s,]+:TS\d+/g;

function verdictSignature(verdict: Verdict): string {
  const parts = new Set<string>();
  for (const reason of verdict.reasons) {
    parts.add(`reason:${reason.code}`);
    if (reason.code === "target_diagnostic_remaining") {
      for (const match of reason.detail.match(TARGET_TOKEN) ?? []) {
        parts.add(`target:${match}`);
      }
    }
  }
  return [...parts].sort().join("|");
}

function guardSignature(violations: PolicyHit[]): string {
  return [...new Set(violations.map((hit) => `policy:${hit.policyId}`))].sort().join("|");
}

function verdictFeedback(verdict: Verdict): string[] {
  return verdict.reasons.map((reason) => `${reason.code}: ${reason.detail}`);
}

function buildBaseline(diagnostics: BaselineDiagnostics["diagnostics"]): BaselineDiagnostics {
  const errorCodes = [...new Set(diagnostics.map((item) => item.code))].sort();
  return { diagnostics, errorCodes };
}

function createOutcome(
  runId: string,
  status: RunStatus,
  stopReason: StopReason,
  counts: RunCounts,
  artifact: ArtifactRef | null,
): SupervisorOutcome {
  return { runId, status, stopReason, counts, artifact };
}

export async function runSupervisor(
  deps: SupervisorDeps,
  input: SupervisorInput,
): Promise<Result<SupervisorOutcome, SupervisorError>> {
  const intake = await runIntake(
    { runner: deps.runner },
    { cwd: input.repoRoot, command: deps.config.command },
  );
  if (!intake.ok) {
    return {
      ok: false,
      error: { code: "baseline_intake_failed", message: intake.error.message },
    };
  }

  const plans = groupByFile(intake.value.diagnostics);
  const startedAt = nowIso();

  const opened = await deps.workspace.open({
    runId: input.runId,
    repoRoot: input.repoRoot,
    baseRef: input.baseRef,
  });
  if (!opened.ok) {
    return {
      ok: false,
      error: { code: "workspace_open_failed", message: opened.error.message },
    };
  }
  const handle = opened.value;

  const tasks: Record<string, TaskState> = {};
  for (const plan of plans) {
    tasks[plan.taskId] = {
      id: plan.taskId,
      plan,
      status: "pending",
      attemptCount: 0,
      consecutiveSameErrorCount: 0,
      lastErrorSignature: null,
      acceptedPatchIds: [],
      taskStopReason: null,
    };
  }

  const state: RunState = {
    runId: input.runId,
    status: "running",
    autonomy: deps.config.autonomy,
    repoRoot: input.repoRoot,
    command: deps.config.command,
    baseline: buildBaseline(intake.value.diagnostics),
    taskOrder: plans.map((plan) => plan.taskId),
    tasks,
    currentTaskId: null,
    totalAttempts: 0,
    stopReason: null,
    startedAt,
    finishedAt: null,
  };

  const initialWrite = await deps.stateStore.write(state);
  if (!initialWrite.ok) {
    await deps.workspace.close(handle);
    return {
      ok: false,
      error: { code: "state_store_failed", message: initialWrite.error.message },
    };
  }

  let seq = 0;
  const nextBase = () => ({ seq: (seq += 1), runId: input.runId, at: nowIso() });
  const emit = async (event: Event): Promise<boolean> => (await deps.stateStore.appendEvent(event)).ok;
  const persist = async (): Promise<boolean> => (await deps.stateStore.write(state)).ok;

  const runStarted: Event = {
    ...nextBase(),
    kind: "run.started",
    autonomy: state.autonomy,
    repoRoot: state.repoRoot,
    command: state.command,
    taskCount: plans.length,
  };
  if (!(await emit(runStarted))) {
    await deps.workspace.close(handle);
    return {
      ok: false,
      error: { code: "state_store_failed", message: "无法写入 run.started 事件" },
    };
  }

  let infrastructureError: string | null = null;
  let budgetExhausted = false;

  for (const plan of plans) {
    const task = state.tasks[plan.taskId]!;
    task.status = "running";
    state.currentTaskId = plan.taskId;

    let feedback: string[] = [];
    let finished = false;

    while (!finished) {
      task.attemptCount += 1;
      state.totalAttempts += 1;
      const attemptNo = task.attemptCount;

      const taskStarted: Event = {
        ...nextBase(),
        kind: "task.started",
        taskId: plan.taskId,
        attemptNo,
        files: plan.files,
        targetErrorCount: plan.targetDiagnostics.length,
      };
      if (!(await emit(taskStarted))) {
        infrastructureError = "无法写入 task.started 事件";
        task.status = "needs_human";
        task.taskStopReason = "infrastructure_error";
        finished = true;
        break;
      }

      const reset = await deps.workspace.resetToAccepted(handle);
      if (!reset.ok) {
        infrastructureError = `workspace.resetToAccepted: ${reset.error.message}`;
        task.status = "needs_human";
        task.taskStopReason = "infrastructure_error";
        finished = true;
        break;
      }

      const proposed = await deps.worker.propose({
        taskId: plan.taskId,
        attemptNo,
        plan,
        feedback,
        cwd: handle.worktreeRoot,
      });
      if (!proposed.ok) {
        infrastructureError = `worker.propose: ${proposed.error.message}`;
        task.status = "needs_human";
        task.taskStopReason = "infrastructure_error";
        finished = true;
        break;
      }

      if (proposed.value.kind === "blocked") {
        feedback = [proposed.value.reason];
        task.status = "needs_human";
        task.taskStopReason = "worker_blocked";
        finished = true;
        break;
      }

      const diffChangedFiles = parseChangedFilesFromDiff(proposed.value.diff);
      const patch: Patch = {
        patchId: hashDiff(proposed.value.diff),
        taskId: plan.taskId,
        attemptNo,
        diff: proposed.value.diff,
        changedFiles: diffChangedFiles ?? proposed.value.changedFiles,
      };

      const applied = await deps.workspace.applyPatch(handle, patch);
      if (!applied.ok) {
        infrastructureError = `workspace.applyPatch: ${applied.error.message}`;
        task.status = "needs_human";
        task.taskStopReason = "infrastructure_error";
        finished = true;
        break;
      }

      const guarded = await deps.guard.check({ taskId: plan.taskId, attemptNo, patch, plan });
      if (!guarded.ok) {
        infrastructureError = `guard.check: ${guarded.error.message}`;
        task.status = "needs_human";
        task.taskStopReason = "infrastructure_error";
        finished = true;
        break;
      }

      let passed = false;
      let violations: PolicyHit[] = guarded.value.violations;
      let verdict: Verdict | null = null;
      let failureMessages: string[] = [];
      let signature = "";

      if (!guarded.value.passed) {
        failureMessages = violations.map((hit) => hit.message);
        signature = guardSignature(violations);
      } else {
        const verified = await deps.verifier.verify({
          taskId: plan.taskId,
          attemptNo,
          patch,
          plan,
          baseline: state.baseline,
          cwd: handle.worktreeRoot,
          command: { ...deps.config.command, cwd: handle.worktreeRoot },
        });
        if (!verified.ok) {
          infrastructureError = `verifier.verify: ${verified.error.message}`;
          task.status = "needs_human";
          task.taskStopReason = "infrastructure_error";
          finished = true;
          break;
        }
        violations = [];
        verdict = verified.value;
        passed = verdict.outcome === "pass";
        if (!passed) {
          failureMessages = verdictFeedback(verdict);
          signature = verdictSignature(verdict);
        }
      }

      const feedbackToWorker = passed ? null : failureMessages.join("; ");
      const verdictEvent: Event = {
        ...nextBase(),
        kind: "verdict.recorded",
        taskId: plan.taskId,
        attemptNo,
        passed,
        verdict,
        violations,
        errorSummary: passed ? "" : failureMessages.join("; "),
        changedFiles: patch.changedFiles,
        feedbackToWorker,
        evidenceRefs: verdict === null ? violations.map((hit) => hit.evidenceRef) : verdict.evidenceRefs,
      };
      if (!(await emit(verdictEvent))) {
        infrastructureError = "无法写入 verdict.recorded 事件";
        task.status = "needs_human";
        task.taskStopReason = "infrastructure_error";
        finished = true;
        break;
      }

      if (passed) {
        const accepted = await deps.workspace.acceptPatch(handle, patch);
        if (!accepted.ok) {
          infrastructureError = `workspace.acceptPatch: ${accepted.error.message}`;
          task.status = "needs_human";
          task.taskStopReason = "infrastructure_error";
          finished = true;
          break;
        }
        task.acceptedPatchIds.push(patch.patchId);
        task.status = "succeeded";
        task.taskStopReason = null;
        finished = true;
        break;
      }

      if (signature === task.lastErrorSignature) {
        task.consecutiveSameErrorCount += 1;
      } else {
        task.lastErrorSignature = signature;
        task.consecutiveSameErrorCount = 1;
      }

      const outOfScope = verdict?.reasons.some(
        (reason) => reason.code === "change_outside_target_files",
      );
      if (outOfScope === true) {
        task.status = "needs_human";
        task.taskStopReason = "out_of_scope_change";
        finished = true;
      } else if (task.consecutiveSameErrorCount >= deps.config.maxConsecutiveSameError) {
        task.status = "failed";
        task.taskStopReason = "same_error_twice";
        finished = true;
      } else if (task.attemptCount >= deps.config.maxAttemptsPerTask) {
        task.status = "failed";
        task.taskStopReason = "max_attempts";
        finished = true;
      } else if (
        state.totalAttempts >=
        plans.length * deps.config.globalAttemptMultiplier
      ) {
        task.status = "failed";
        task.taskStopReason = "global_attempt_cap";
        budgetExhausted = true;
        finished = true;
      } else {
        feedback = failureMessages;
      }
    }

    if (infrastructureError !== null) {
      task.status = "needs_human";
      task.taskStopReason = "infrastructure_error";
    }

    const persisted = await persist();
    if (!persisted && infrastructureError === null) {
      infrastructureError = "无法写入 run 状态";
      task.status = "needs_human";
      task.taskStopReason = "infrastructure_error";
    }

    const taskFinished: Event = {
      ...nextBase(),
      kind: "task.finished",
      taskId: plan.taskId,
      status: task.status,
      attempts: task.attemptCount,
      taskStopReason: task.taskStopReason,
      acceptedPatchIds: [...task.acceptedPatchIds],
    };
    await emit(taskFinished);

    state.currentTaskId = null;

    if (infrastructureError !== null || budgetExhausted) {
      break;
    }
  }

  let finalCheck = { ran: false, ok: true, errorCount: 0 };
  if (infrastructureError === null && !budgetExhausted) {
    const normalized = await deps.workspace.resetToAccepted(handle);
    if (!normalized.ok) {
      infrastructureError = `workspace.resetToAccepted(final): ${normalized.error.message}`;
    } else {
      const checked = await deps.runner.run({
        ...deps.config.command,
        cwd: handle.worktreeRoot,
      });
      if (!checked.ok) {
        infrastructureError = `final check: ${checked.error.message}`;
      } else {
        const diagnostics = parseIntakeOutput(
          `${checked.value.stdout}${checked.value.stderr}`,
          handle.worktreeRoot,
        );
        finalCheck = {
          ran: true,
          ok: diagnostics.length === 0,
          errorCount: diagnostics.length,
        };
      }
    }
  }

  const produced = await deps.workspace.produce(handle);
  const artifact: ArtifactRef | null = produced.ok ? produced.value : null;
  await deps.workspace.close(handle);

  const counts: RunCounts = { succeeded: 0, failed: 0, needsHuman: 0, pending: 0 };
  for (const taskId of state.taskOrder) {
    const task = state.tasks[taskId]!;
    if (task.status === "succeeded") counts.succeeded += 1;
    else if (task.status === "failed") counts.failed += 1;
    else if (task.status === "needs_human") counts.needsHuman += 1;
    else counts.pending += 1;
  }

  let status: RunStatus;
  if (infrastructureError !== null || counts.needsHuman > 0) {
    status = "needs_human";
  } else if (counts.failed > 0 || !finalCheck.ok) {
    status = "failed";
  } else {
    status = "succeeded";
  }

  const stopReason: StopReason = budgetExhausted
    ? "attempt_budget_exhausted"
    : infrastructureError !== null
      ? "infrastructure_error"
      : "queue_empty";
  const acceptedPatchIds = state.taskOrder.flatMap(
    (taskId) => state.tasks[taskId]!.acceptedPatchIds,
  );

  state.status = status;
  state.stopReason = stopReason;
  state.finishedAt = nowIso();
  state.currentTaskId = null;

  const runStopped: Event = {
    ...nextBase(),
    kind: "run.stopped",
    status,
    stopReason,
    counts,
    totalAttempts: state.totalAttempts,
    finalCheck,
    acceptedPatchIds,
    artifact,
  };

  await persist();
  await emit(runStopped);

  return { ok: true, value: createOutcome(input.runId, status, stopReason, counts, artifact) };
}
