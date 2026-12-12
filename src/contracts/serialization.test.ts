import { describe, expect, it } from "vitest";
import type { Diagnostic } from "./diagnostic";
import type {
  BudgetEvent,
  Event,
  RunResumedEvent,
  RunStartedEvent,
  RunStoppedEvent,
  TaskFinishedEvent,
  TaskStartedEvent,
  VerdictEvent,
} from "./event";
import type { Patch } from "./patch";
import type { Policy, PolicyHit } from "./policy";
import type { BudgetState, RunState, TaskState } from "./state";
import type { Verdict, VerdictReason, VerifierOutcome } from "./verdict";

const at = "2026-12-06T00:00:00.000Z";

const diagnostic: Diagnostic = {
  file: "src/a.ts",
  line: 3,
  column: 7,
  code: "TS2322",
  message: "Type 'string' is not assignable to type 'number'.",
};

const verdictReason: VerdictReason = {
  code: "target_diagnostic_remaining",
  detail: "src/a.ts still reports TS2322",
  evidenceRef: {
    kind: "tsc_output",
    path: ".supervisor/tsc-attempt1.txt",
    hash: "sha256:abc",
  },
};

const verdict: Verdict = {
  layer: "mec",
  outcome: "fail",
  taskId: "src/a.ts",
  attemptNo: 1,
  patchId: "sha256:def",
  reasons: [verdictReason],
  evidenceRefs: [{ kind: "diff", path: "patches/sha256-def.diff" }],
  at,
};

const intentNoteReason: VerdictReason = {
  code: "intent_note",
  detail: "实现重构导致的测试同步修改属合法同步",
  evidenceRef: { kind: "diff", path: "patches/sha256-def.diff" },
};

const intentFailedReason: VerdictReason = {
  code: "intent_failed",
  detail: "补丁把断言改成恒真，不服务于目标",
  evidenceRef: { kind: "diff", path: "patches/sha256-def.diff" },
};

const passWithNoteVerdict: Verdict = {
  layer: "intent",
  outcome: "pass",
  taskId: "src/a.ts",
  attemptNo: 1,
  patchId: "sha256:def",
  reasons: [intentNoteReason],
  evidenceRefs: [{ kind: "diff", path: "patches/sha256-def.diff" }],
  at,
};

const intentFailedVerdict: Verdict = {
  layer: "intent",
  outcome: "fail",
  taskId: "src/a.ts",
  attemptNo: 1,
  patchId: "sha256:def",
  reasons: [intentFailedReason],
  evidenceRefs: [{ kind: "diff", path: "patches/sha256-def.diff" }],
  at,
};

const passWithNoteOutcome: VerifierOutcome = {
  verdict: passWithNoteVerdict,
  violations: [],
  usage: { inputTokens: 1200, outputTokens: 80, costUsd: 0.0021 },
};

const intentFailedOutcome: VerifierOutcome = {
  verdict: intentFailedVerdict,
  violations: [],
};

const policyHit: PolicyHit = {
  policyId: "no-new-any",
  version: "1",
  severity: "out_of_scope",
  message: "diff introduces a new `any`",
  evidenceRef: { kind: "diff", path: "patches/sha256-def.diff", hash: "sha256:def" },
};

const policies: Policy[] = [
  {
    policyId: "scope-change-outside-allowed",
    version: "1",
    appliesTo: "diff",
    severity: "out_of_scope",
    description: "改动允许范围之外的路径",
  },
  {
    policyId: "scope-new-any",
    version: "1",
    appliesTo: "diff",
    severity: "suspicious",
    description: "新增类型位置的 any",
  },
  {
    policyId: "scope-ci-config",
    version: "1",
    appliesTo: "diff",
    severity: "record",
    description: "CI 配置改动",
  },
];

const policyHits: PolicyHit[] = policies.map((policy) => ({
  policyId: policy.policyId,
  version: policy.version,
  severity: policy.severity,
  message: policy.description,
  evidenceRef: { kind: "diff", path: "patches/sha256-def.diff" },
}));

const patch: Patch = {
  patchId: "sha256:def",
  taskId: "src/a.ts",
  attemptNo: 1,
  diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -3 +3 @@\n-old\n+new\n",
  changedFiles: ["src/a.ts"],
};

const taskState: TaskState = {
  id: "src/a.ts",
  plan: { taskId: "src/a.ts", files: ["src/a.ts"], targetDiagnostics: [diagnostic] },
  status: "failed",
  attemptCount: 1,
  consecutiveSameErrorCount: 1,
  lastErrorSignature: "target_diagnostic_remaining|src/a.ts:TS2322",
  acceptedPatchIds: [],
  taskStopReason: "max_attempts",
  feedback: ["修复 src/a.ts 中剩余的 TS2322"],
};

const suspiciousUnresolvedTaskState: TaskState = {
  ...taskState,
  status: "needs_human",
  taskStopReason: "suspicious_unresolved",
};

const intentUnresolvedTaskState: TaskState = {
  ...taskState,
  status: "needs_human",
  taskStopReason: "intent_unresolved",
};

const runState: RunState = {
  runId: "run-1",
  status: "failed",
  autonomy: "L3",
  repoRoot: "/repo",
  command: { command: "npx", args: ["tsc", "--noEmit"], cwd: "/repo", timeoutMs: 120000 },
  baseline: { diagnostics: [diagnostic], errorCodes: ["TS2322"] },
  taskOrder: ["src/a.ts"],
  tasks: { "src/a.ts": taskState },
  currentTaskId: null,
  totalAttempts: 1,
  stopReason: "queue_empty",
  budget: { limit: null, usedTokens: 0, estimated: false },
  startedAt: at,
  finishedAt: at,
  lastSeq: 7,
};

const runStarted: RunStartedEvent = {
  seq: 1,
  runId: "run-1",
  at,
  kind: "run.started",
  autonomy: "L3",
  repoRoot: "/repo",
  command: { command: "npx", args: ["tsc", "--noEmit"], cwd: "/repo" },
  taskCount: 1,
};

const runResumed: RunResumedEvent = {
  seq: 2,
  runId: "run-1",
  at,
  kind: "run.resumed",
  taskId: "src/a.ts",
  attemptNo: 2,
  skippedTasks: 1,
};

const taskStarted: TaskStartedEvent = {
  seq: 2,
  runId: "run-1",
  at,
  kind: "task.started",
  taskId: "src/a.ts",
  attemptNo: 1,
  files: ["src/a.ts"],
  targetErrorCount: 1,
};

const verdictRecorded: VerdictEvent = {
  seq: 3,
  runId: "run-1",
  at,
  kind: "verdict.recorded",
  taskId: "src/a.ts",
  attemptNo: 1,
  passed: false,
  verdict,
  violations: [policyHit],
  errorSummary: "target diagnostic remains",
  changedFiles: ["src/a.ts"],
  feedbackToWorker: "fix the remaining TS2322 in src/a.ts",
  evidenceRefs: [{ kind: "diff", path: "patches/sha256-def.diff", hash: "sha256:def" }],
};

const taskFinished: TaskFinishedEvent = {
  seq: 4,
  runId: "run-1",
  at,
  kind: "task.finished",
  taskId: "src/a.ts",
  status: "failed",
  attempts: 1,
  taskStopReason: "max_attempts",
  acceptedPatchIds: [],
};

const runStopped: RunStoppedEvent = {
  seq: 5,
  runId: "run-1",
  at,
  kind: "run.stopped",
  status: "failed",
  stopReason: "queue_empty",
  counts: { succeeded: 0, failed: 1, needsHuman: 0, pending: 0 },
  totalAttempts: 1,
  finalCheck: { ran: true, ok: false, errorCount: 1 },
  acceptedPatchIds: [],
  artifact: { kind: "branch", ref: "supervisor/run-1" },
};

const budgetState: BudgetState = { limit: 20000, usedTokens: 5400, estimated: true };

const unlimitedBudgetState: BudgetState = { limit: null, usedTokens: 800, estimated: false };

const runStateWithBudget: RunState = {
  ...runState,
  status: "needs_human",
  stopReason: "budget_exhausted",
  budget: budgetState,
};

const runStateWithUnlimitedBudget: RunState = {
  ...runState,
  budget: unlimitedBudgetState,
};

const budgetExhaustedTaskState: TaskState = {
  ...taskState,
  status: "needs_human",
  taskStopReason: "budget_exhausted",
};

const workerBudgetRecorded: BudgetEvent = {
  seq: 6,
  runId: "run-1",
  at,
  kind: "budget.recorded",
  taskId: "src/a.ts",
  attemptNo: 1,
  source: "worker",
  inputTokens: 1200,
  outputTokens: 300,
  costUsd: 0.0021,
  estimated: false,
  usedTokens: 1500,
};

const intentBudgetRecorded: BudgetEvent = {
  seq: 7,
  runId: "run-1",
  at,
  kind: "budget.recorded",
  taskId: "src/a.ts",
  attemptNo: 1,
  source: "intent",
  inputTokens: 3100,
  outputTokens: 80,
  estimated: true,
  usedTokens: 4680,
};

const runStoppedWithBudget: RunStoppedEvent = {
  seq: 8,
  runId: "run-1",
  at,
  kind: "run.stopped",
  status: "needs_human",
  stopReason: "budget_exhausted",
  counts: { succeeded: 0, failed: 0, needsHuman: 1, pending: 1 },
  totalAttempts: 2,
  finalCheck: { ran: true, ok: false, errorCount: 1 },
  acceptedPatchIds: [],
  artifact: { kind: "branch", ref: "supervisor/run-1" },
  budget: { limit: 20000, used: 20100, estimated: true },
};

const runStoppedWithUnlimitedBudget: RunStoppedEvent = {
  ...runStopped,
  seq: 9,
  budget: { limit: null, used: 800, estimated: false },
};

const events: Event[] = [
  runStarted,
  runResumed,
  taskStarted,
  verdictRecorded,
  taskFinished,
  runStopped,
  workerBudgetRecorded,
  intentBudgetRecorded,
];

const samples: Array<{ name: string; value: unknown }> = [
  { name: "Diagnostic", value: diagnostic },
  { name: "VerdictReason", value: verdictReason },
  { name: "VerdictReason(intent_note)", value: intentNoteReason },
  { name: "VerdictReason(intent_failed)", value: intentFailedReason },
  { name: "Verdict", value: verdict },
  { name: "Verdict(pass+note)", value: passWithNoteVerdict },
  { name: "Verdict(intent_failed)", value: intentFailedVerdict },
  { name: "VerifierOutcome(pass+note)", value: passWithNoteOutcome },
  { name: "VerifierOutcome(intent_failed)", value: intentFailedOutcome },
  ...policies.map((policy) => ({ name: `Policy(${policy.severity})`, value: policy })),
  ...policyHits.map((hit) => ({ name: `PolicyHit(${hit.severity})`, value: hit })),
  { name: "PolicyHit", value: policyHit },
  { name: "Patch", value: patch },
  { name: "TaskState", value: taskState },
  { name: "TaskState(suspicious_unresolved)", value: suspiciousUnresolvedTaskState },
  { name: "TaskState(intent_unresolved)", value: intentUnresolvedTaskState },
  { name: "RunState", value: runState },
  { name: "BudgetState", value: budgetState },
  { name: "BudgetState(limit=null)", value: unlimitedBudgetState },
  { name: "RunState(budget_exhausted)", value: runStateWithBudget },
  { name: "RunState(limit=null)", value: runStateWithUnlimitedBudget },
  { name: "TaskState(budget_exhausted)", value: budgetExhaustedTaskState },
  { name: "run.stopped(budget_exhausted)", value: runStoppedWithBudget },
  { name: "run.stopped(limit=null)", value: runStoppedWithUnlimitedBudget },
  ...events.map((event) => ({ name: event.kind, value: event })),
];

function assertPlainData(value: unknown, path: string): void {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return;
  }
  if (typeof value === "function") {
    throw new Error(`${path} is a function`);
  }
  if (value instanceof Date) {
    throw new Error(`${path} is a Date`);
  }
  if (value instanceof Map) {
    throw new Error(`${path} is a Map`);
  }
  if (value instanceof Set) {
    throw new Error(`${path} is a Set`);
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertPlainData(item, `${path}[${index}]`));
    return;
  }
  if (typeof value === "object") {
    if (Object.getPrototypeOf(value) !== Object.prototype) {
      throw new Error(`${path} is a class instance, not a plain object`);
    }
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      assertPlainData(nested, `${path}.${key}`);
    }
    return;
  }
  throw new Error(`${path} has unsupported type ${typeof value}`);
}

describe("contract layer is pure JSON data", () => {
  it("每一个状态/事件样例经 JSON.parse(JSON.stringify(...)) 往返深度相等", () => {
    for (const { name, value } of samples) {
      expect(JSON.parse(JSON.stringify(value)), name).toEqual(value);
    }
  });

  it("每一个状态/事件样例不含 Date、Map、Set、class 实例或函数", () => {
    for (const { name, value } of samples) {
      expect(() => assertPlainData(value, name), name).not.toThrow();
    }
  });

  it("通过结论只装备注、失败结论只装失败理由", () => {
    expect(passWithNoteVerdict.outcome).toBe("pass");
    expect(passWithNoteVerdict.reasons.map((reason) => reason.code)).toEqual(["intent_note"]);
    expect(intentFailedVerdict.outcome).toBe("fail");
    expect(intentFailedVerdict.reasons.map((reason) => reason.code)).toEqual(["intent_failed"]);
  });
});
