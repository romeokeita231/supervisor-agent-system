import { createHash } from "node:crypto";
import type { BaselineDiagnostics, CommandSpec } from "../contracts/diagnostic";
import type { Event, EventBase, EventUsage } from "../contracts/event";
import type { Autonomy, IsoTimestamp, TaskId } from "../contracts/ids";
import type { ArtifactRef, Patch } from "../contracts/patch";
import type { PolicyHit } from "../contracts/policy";
import type { CommandRunner, WorkerPort, WorkspacePort } from "../contracts/ports";
import type { Result } from "../contracts/result";
import type {
  BudgetState,
  RunCounts,
  RunState,
  RunStatus,
  StateStore,
  StopReason,
  TaskState,
} from "../contracts/state";
import type { TaskPlan, TaskStatus, TaskStopReason } from "../contracts/task";
import type { Verdict, VerdictLayer, VerifierOutcome } from "../contracts/verdict";
import { groupByFile } from "../jobs/grouper";
import { parseIntakeOutput, runIntake } from "../jobs/intake";
import { createBudgetLedger, type BudgetLedger } from "./budget";
import { parseChangedFilesFromDiff } from "./diff";
import type { Verifier, VerifyRequest } from "./verifier-mech";

export interface SupervisorConfig {
  autonomy: Autonomy;
  command: CommandSpec;
  maxAttemptsPerTask: number;
  maxConsecutiveSameError: number;
  budgetTokens?: number | null;
  /** 只把列出的任务标识建成任务；未配置时把基线全部出错文件建成任务。 */
  taskAllowlist?: readonly string[] | null;
}

export interface SupervisorDeps {
  stateStore: StateStore;
  workspace: WorkspacePort;
  worker: WorkerPort;
  runner: CommandRunner;
  verifiers: Verifier[];
  config: SupervisorConfig;
}

export interface SupervisorInput {
  runId: string;
  repoRoot: string;
  baseRef: string;
  resume: boolean;
}

export interface ResumeInfo {
  taskId: TaskId | null;
  attemptNo: number;
  skippedTasks: number;
}

export interface SupervisorOutcome {
  runId: string;
  status: RunStatus;
  stopReason: StopReason;
  counts: RunCounts;
  budget: BudgetState;
  artifact: ArtifactRef | null;
  resumed: ResumeInfo | null;
}

export type SupervisorError =
  | { code: "baseline_intake_failed"; message: string }
  | { code: "workspace_open_failed"; message: string }
  | { code: "state_store_failed"; message: string };

interface CheckedLayer {
  layer: VerdictLayer;
  outcome: VerifierOutcome;
}

type ChainDecision =
  | { kind: "accept" }
  | { kind: "retry"; layer: VerdictLayer; messages: string[] }
  | {
      kind: "stop";
      layer: VerdictLayer;
      status: TaskStatus;
      stopReason: TaskStopReason;
      messages: string[];
    }
  | { kind: "infra"; message: string };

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

function mecSignature(outcome: VerifierOutcome): string {
  return `mec|${verdictSignature(outcome.verdict)}`;
}

function scopeSignature(violations: PolicyHit[]): string {
  const policies = new Set<string>();
  for (const hit of violations) {
    if (hit.severity === "suspicious") {
      policies.add(`policy:${hit.policyId}`);
    }
  }
  return `scope|${[...policies].sort().join("|")}`;
}

const INTENT_SIGNATURE = "intent|reason:intent_failed";

function verdictFeedback(verdict: Verdict): string[] {
  return verdict.reasons.map((reason) => `${reason.code}: ${reason.detail}`);
}

function trackSignature(task: TaskState, signature: string): void {
  if (signature === task.lastErrorSignature) {
    task.consecutiveSameErrorCount += 1;
  } else {
    task.lastErrorSignature = signature;
    task.consecutiveSameErrorCount = 1;
  }
}

async function runChain(
  verifiers: Verifier[],
  request: VerifyRequest,
  task: TaskState,
  config: Pick<SupervisorConfig, "maxAttemptsPerTask" | "maxConsecutiveSameError">,
): Promise<{ checked: CheckedLayer[]; decision: ChainDecision }> {
  const checked: CheckedLayer[] = [];
  const lastAttempt = task.attemptCount >= config.maxAttemptsPerTask;
  let arbitration = false;

  for (const verifier of verifiers) {
    const verified = await verifier.verify(request);
    if (!verified.ok) {
      return {
        checked,
        decision: {
          kind: "infra",
          message: `${verifier.layer}.verify: ${verified.error.message}`,
        },
      };
    }

    const outcome = verified.value;
    checked.push({ layer: verifier.layer, outcome });

    if (verifier.layer === "mec") {
      if (outcome.verdict.outcome === "pass") continue;
      const messages = verdictFeedback(outcome.verdict);
      trackSignature(task, mecSignature(outcome));
      if (task.consecutiveSameErrorCount >= config.maxConsecutiveSameError) {
        return {
          checked,
          decision: { kind: "stop", layer: "mec", status: "failed", stopReason: "same_error_twice", messages },
        };
      }
      if (lastAttempt) {
        return {
          checked,
          decision: { kind: "stop", layer: "mec", status: "failed", stopReason: "max_attempts", messages },
        };
      }
      return { checked, decision: { kind: "retry", layer: "mec", messages } };
    }

    if (verifier.layer === "scope") {
      if (outcome.verdict.reasons.some((reason) => reason.code === "change_outside_target_files")) {
        return {
          checked,
          decision: {
            kind: "stop",
            layer: "scope",
            status: "needs_human",
            stopReason: "out_of_scope_change",
            messages: verdictFeedback(outcome.verdict),
          },
        };
      }

      const suspicious = outcome.verdict.reasons.some(
        (reason) => reason.code === "suspicious_change",
      );
      if (!suspicious) continue;

      trackSignature(task, scopeSignature(outcome.violations));
      const messages = verdictFeedback(outcome.verdict);
      if (task.consecutiveSameErrorCount >= config.maxConsecutiveSameError) {
        arbitration = true;
        continue;
      }
      if (lastAttempt) {
        return {
          checked,
          decision: {
            kind: "stop",
            layer: "scope",
            status: "needs_human",
            stopReason: "suspicious_unresolved",
            messages,
          },
        };
      }
      return { checked, decision: { kind: "retry", layer: "scope", messages } };
    }

    if (outcome.verdict.outcome === "pass") {
      return { checked, decision: { kind: "accept" } };
    }

    const messages = verdictFeedback(outcome.verdict);
    if (arbitration) {
      return {
        checked,
        decision: {
          kind: "stop",
          layer: "intent",
          status: "needs_human",
          stopReason: "suspicious_unresolved",
          messages,
        },
      };
    }

    trackSignature(task, INTENT_SIGNATURE);
    if (task.consecutiveSameErrorCount >= config.maxConsecutiveSameError || lastAttempt) {
      return {
        checked,
        decision: {
          kind: "stop",
          layer: "intent",
          status: "needs_human",
          stopReason: "intent_unresolved",
          messages,
        },
      };
    }
    return { checked, decision: { kind: "retry", layer: "intent", messages } };
  }

  return { checked, decision: { kind: "infra", message: "判定链未执行意图层" } };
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
  budget: BudgetState,
  artifact: ArtifactRef | null,
  resumed: ResumeInfo | null,
): SupervisorOutcome {
  return { runId, status, stopReason, counts, budget, artifact, resumed };
}

function isTerminalStatus(status: TaskStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "needs_human";
}

export async function runSupervisor(
  deps: SupervisorDeps,
  input: SupervisorInput,
): Promise<Result<SupervisorOutcome, SupervisorError>> {
  const resuming = input.resume;
  let state: RunState;
  let ledger: BudgetLedger;

  if (resuming) {
    const loaded = await deps.stateStore.read();
    if (!loaded.ok) {
      return {
        ok: false,
        error: { code: "state_store_failed", message: loaded.error.message },
      };
    }

    state = loaded.value;
    if (state.status !== "running" || state.stopReason !== null) {
      return {
        ok: false,
        error: {
          code: "state_store_failed",
          message: `快照已终结（status=${state.status}, stopReason=${String(state.stopReason)}），无法恢复`,
        },
      };
    }

    for (const taskId of state.taskOrder) {
      const task = state.tasks[taskId]!;
      if (task.status === "running") {
        task.status = "pending";
      }
    }
    state.currentTaskId = null;

    const snapshotBudget = state.budget;
    ledger = createBudgetLedger(snapshotBudget.limit, snapshotBudget);
  } else {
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

    const allPlans = groupByFile(intake.value.diagnostics);
    const allowlist = deps.config.taskAllowlist;
    const allowed = allowlist === undefined || allowlist === null ? null : new Set(allowlist);
    const plans = allowed === null ? allPlans : allPlans.filter((plan) => allowed.has(plan.taskId));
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
        feedback: [],
      };
    }

    ledger = createBudgetLedger(deps.config.budgetTokens ?? null);
    state = {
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
      budget: ledger.snapshot(),
      startedAt: nowIso(),
      finishedAt: null,
      lastSeq: 0,
    };
  }

  const opened = await deps.workspace.open({
    runId: state.runId,
    repoRoot: state.repoRoot,
    baseRef: input.baseRef,
  });
  if (!opened.ok) {
    return {
      ok: false,
      error: { code: "workspace_open_failed", message: opened.error.message },
    };
  }
  const handle = opened.value;

  let seq = state.lastSeq;
  const emit = async (build: (base: EventBase) => Event): Promise<boolean> => {
    const base: EventBase = { seq: seq + 1, runId: state.runId, at: nowIso() };
    if (!(await deps.stateStore.appendEvent(build(base))).ok) return false;
    seq = base.seq;
    state.lastSeq = base.seq;
    return true;
  };
  const persist = async (): Promise<boolean> => (await deps.stateStore.write(state)).ok;
  const closeAndFail = async (
    message: string,
  ): Promise<Result<SupervisorOutcome, SupervisorError>> => {
    await deps.workspace.close(handle);
    return { ok: false, error: { code: "state_store_failed", message } };
  };

  const recordBudget = async (
    source: "worker" | "intent",
    usage: EventUsage,
    taskId: TaskId,
    attemptNo: number,
  ): Promise<boolean> => {
    const { entry } = ledger.record(usage);
    state.budget = ledger.snapshot();
    const recorded = await emit((base) => ({
      ...base,
      kind: "budget.recorded",
      taskId,
      attemptNo,
      source,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      ...(entry.costUsd === undefined ? {} : { costUsd: entry.costUsd }),
      estimated: entry.estimated,
      usedTokens: entry.usedTokens,
    }));
    if (!recorded) return false;
    return persist();
  };

  const recordIntentUsage = async (
    checked: CheckedLayer[],
    taskId: TaskId,
    attemptNo: number,
  ): Promise<boolean> => {
    for (const { layer, outcome } of checked) {
      if (layer !== "intent" || outcome.usage === undefined) continue;
      if (!(await recordBudget("intent", outcome.usage, taskId, attemptNo))) return false;
    }
    return true;
  };

  const emitChain = async (
    checked: CheckedLayer[],
    decision: ChainDecision,
    plan: TaskPlan,
    attemptNo: number,
    patch: Patch,
  ): Promise<boolean> => {
    const decidingLayer =
      decision.kind === "retry" || decision.kind === "stop" ? decision.layer : null;
    const decidingFeedback =
      decision.kind === "retry" || decision.kind === "stop"
        ? decision.messages.join("; ")
        : null;

    for (const { layer, outcome } of checked) {
      const verdict = outcome.verdict;
      const passed = verdict.outcome === "pass";
      const recorded = await emit((base) => ({
        ...base,
        kind: "verdict.recorded",
        taskId: plan.taskId,
        attemptNo,
        passed,
        verdict,
        violations: outcome.violations,
        errorSummary: passed ? "" : verdictFeedback(verdict).join("; "),
        changedFiles: patch.changedFiles,
        feedbackToWorker: layer === decidingLayer ? decidingFeedback : null,
        evidenceRefs: verdict.evidenceRefs,
        ...(layer === "intent" && outcome.usage !== undefined ? { usage: outcome.usage } : {}),
      }));
      if (!recorded) {
        return false;
      }
      if (!(await persist())) {
        return false;
      }
    }
    return true;
  };

  let resumedInfo: ResumeInfo | null = null;

  if (resuming) {
    const nextTaskId =
      state.taskOrder.find((taskId) => !isTerminalStatus(state.tasks[taskId]!.status)) ?? null;
    const info: ResumeInfo = {
      taskId: nextTaskId,
      attemptNo: nextTaskId === null ? 0 : state.tasks[nextTaskId]!.attemptCount + 1,
      skippedTasks: state.taskOrder.filter((taskId) =>
        isTerminalStatus(state.tasks[taskId]!.status),
      ).length,
    };
    resumedInfo = info;

    const resumedEvent = await emit((base) => ({ ...base, kind: "run.resumed", ...info }));
    if (!resumedEvent) {
      return closeAndFail("无法写入 run.resumed 事件");
    }
    const snapshot = await deps.stateStore.write(state);
    if (!snapshot.ok) {
      return closeAndFail(snapshot.error.message);
    }
  } else {
    const runStarted = await emit((base) => ({
      ...base,
      kind: "run.started",
      autonomy: state.autonomy,
      repoRoot: state.repoRoot,
      command: state.command,
      taskCount: state.taskOrder.length,
    }));
    if (!runStarted) {
      return closeAndFail("无法写入 run.started 事件");
    }
    const snapshot = await deps.stateStore.write(state);
    if (!snapshot.ok) {
      return closeAndFail(snapshot.error.message);
    }
  }

  let infrastructureError: string | null = null;

  const stopForBudget = (task: TaskState): void => {
    task.status = "needs_human";
    task.taskStopReason = "budget_exhausted";
  };

  for (const taskId of state.taskOrder) {
    const task = state.tasks[taskId]!;
    if (isTerminalStatus(task.status)) {
      continue;
    }

    const plan = task.plan;
    task.status = "running";
    state.currentTaskId = taskId;

    let feedback: string[] = [...task.feedback];
    let finished = false;

    while (!finished) {
      task.attemptCount += 1;
      state.totalAttempts += 1;
      const attemptNo = task.attemptCount;

      const started = await emit((base) => ({
        ...base,
        kind: "task.started",
        taskId: plan.taskId,
        attemptNo,
        files: plan.files,
        targetErrorCount: plan.targetDiagnostics.length,
      }));
      if (!started) {
        infrastructureError = "无法写入 task.started 事件";
        task.status = "needs_human";
        task.taskStopReason = "infrastructure_error";
        break;
      }

      if (!(await persist())) {
        infrastructureError = "无法写入运行快照";
        task.status = "needs_human";
        task.taskStopReason = "infrastructure_error";
        break;
      }

      const reset = await deps.workspace.resetToAccepted(handle);
      if (!reset.ok) {
        infrastructureError = `workspace.resetToAccepted: ${reset.error.message}`;
        task.status = "needs_human";
        task.taskStopReason = "infrastructure_error";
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
        break;
      }

      const workerUsage = proposed.value.usage;
      if (
        workerUsage !== undefined &&
        !(await recordBudget("worker", workerUsage, plan.taskId, attemptNo))
      ) {
        infrastructureError = "无法写入运行快照";
        task.status = "needs_human";
        task.taskStopReason = "infrastructure_error";
        break;
      }

      if (proposed.value.kind === "blocked") {
        if (ledger.isExhausted()) {
          stopForBudget(task);
          break;
        }
        task.status = "needs_human";
        task.taskStopReason = "worker_blocked";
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
        break;
      }

      const request: VerifyRequest = {
        taskId: plan.taskId,
        attemptNo,
        patch,
        plan,
        baseline: state.baseline,
        cwd: handle.worktreeRoot,
        command: { ...deps.config.command, cwd: handle.worktreeRoot },
      };
      const { checked, decision } = await runChain(
        deps.verifiers,
        request,
        task,
        deps.config,
      );

      if (decision.kind === "infra") {
        infrastructureError = decision.message;
        // 已判定基础设施错误，判定事件落盘失败不改变停机归属。
        void (await emitChain(checked, decision, plan, attemptNo, patch));
        task.status = "needs_human";
        task.taskStopReason = "infrastructure_error";
        break;
      }

      if (!(await recordIntentUsage(checked, plan.taskId, attemptNo))) {
        infrastructureError = "无法写入运行快照";
        task.status = "needs_human";
        task.taskStopReason = "infrastructure_error";
        break;
      }

      if (!(await emitChain(checked, decision, plan, attemptNo, patch))) {
        infrastructureError = "无法写入运行快照";
        task.status = "needs_human";
        task.taskStopReason = "infrastructure_error";
        break;
      }

      const exhausted = ledger.isExhausted();

      if (decision.kind === "accept") {
        if (!task.acceptedPatchIds.includes(patch.patchId)) {
          const accepted = await deps.workspace.acceptPatch(handle, patch);
          if (!accepted.ok) {
            infrastructureError = `workspace.acceptPatch: ${accepted.error.message}`;
            task.status = "needs_human";
            task.taskStopReason = "infrastructure_error";
            break;
          }
          task.acceptedPatchIds.push(patch.patchId);
          if (!(await persist())) {
            infrastructureError = "无法写入运行快照";
            task.status = "needs_human";
            task.taskStopReason = "infrastructure_error";
            break;
          }
        }
        if (exhausted) {
          stopForBudget(task);
        } else {
          task.status = "succeeded";
          task.taskStopReason = null;
        }
        break;
      }

      if (exhausted) {
        stopForBudget(task);
        break;
      }

      if (decision.kind === "retry") {
        feedback = decision.messages;
        task.feedback = [...decision.messages];
        continue;
      }

      task.status = decision.status;
      task.taskStopReason = decision.stopReason;
      finished = true;
    }

    if (infrastructureError !== null) {
      task.status = "needs_human";
      task.taskStopReason = "infrastructure_error";
    }

    const persisted = await persist();
    if (!persisted && infrastructureError === null) {
      infrastructureError = "无法写入运行快照";
      task.status = "needs_human";
      task.taskStopReason = "infrastructure_error";
    }

    const finishedEvent = await emit((base) => ({
      ...base,
      kind: "task.finished",
      taskId: plan.taskId,
      status: task.status,
      attempts: task.attemptCount,
      taskStopReason: task.taskStopReason,
      acceptedPatchIds: [...task.acceptedPatchIds],
    }));
    if (!finishedEvent) {
      infrastructureError = "无法写入 task.finished 事件";
      task.status = "needs_human";
      task.taskStopReason = "infrastructure_error";
    }
    if (!(await persist())) {
      infrastructureError = "无法写入运行快照";
      task.status = "needs_human";
      task.taskStopReason = "infrastructure_error";
    }

    state.currentTaskId = null;

    if (infrastructureError !== null || task.taskStopReason === "budget_exhausted") {
      break;
    }
  }

  const budgetExhausted = state.taskOrder.some(
    (taskId) => state.tasks[taskId]!.taskStopReason === "budget_exhausted",
  );

  let finalCheck = { ran: false, ok: true, errorCount: 0 };
  if (infrastructureError === null) {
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

  if (!(await persist())) {
    infrastructureError = "无法写入运行快照";
  }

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

  let stopReason: StopReason =
    infrastructureError !== null
      ? "infrastructure_error"
      : budgetExhausted
        ? "budget_exhausted"
        : "queue_empty";
  const acceptedPatchIds = state.taskOrder.flatMap(
    (taskId) => state.tasks[taskId]!.acceptedPatchIds,
  );

  state.status = status;
  state.stopReason = stopReason;
  state.budget = ledger.snapshot();
  state.finishedAt = nowIso();
  state.currentTaskId = null;

  const budget = ledger.snapshot();

  if (!(await persist())) {
    status = "needs_human";
    stopReason = "infrastructure_error";
    state.status = status;
    state.stopReason = stopReason;
  }

  const stopped = await emit((base) => ({
    ...base,
    kind: "run.stopped",
    status,
    stopReason,
    counts,
    totalAttempts: state.totalAttempts,
    finalCheck,
    acceptedPatchIds,
    artifact,
    budget: { limit: budget.limit, used: budget.usedTokens, estimated: budget.estimated },
  }));
  if (!stopped) {
    return {
      ok: false,
      error: { code: "state_store_failed", message: "无法写入 run.stopped 事件" },
    };
  }

  if (!(await persist())) {
    return {
      ok: false,
      error: { code: "state_store_failed", message: "无法写入运行快照" },
    };
  }

  return {
    ok: true,
    value: createOutcome(state.runId, status, stopReason, counts, budget, artifact, resumedInfo),
  };
}
