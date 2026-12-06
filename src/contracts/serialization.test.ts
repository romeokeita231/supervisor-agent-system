import { describe, expect, it } from "vitest";
import type { Diagnostic } from "./diagnostic";
import type {
  Event,
  RunStartedEvent,
  RunStoppedEvent,
  TaskFinishedEvent,
  TaskStartedEvent,
  VerdictEvent,
} from "./event";
import type { Patch } from "./patch";
import type { GuardResult, PolicyHit } from "./policy";
import type { RunState, TaskState } from "./state";
import type { Verdict, VerdictReason } from "./verdict";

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

const policyHit: PolicyHit = {
  policyId: "no-new-any",
  version: "1",
  message: "diff introduces a new `any`",
  evidenceRef: { kind: "diff", path: "patches/sha256-def.diff", hash: "sha256:def" },
};

const guardResult: GuardResult = { passed: false, violations: [policyHit] };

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
  startedAt: at,
  finishedAt: at,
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

const events: Event[] = [
  runStarted,
  taskStarted,
  verdictRecorded,
  taskFinished,
  runStopped,
];

const samples: Array<{ name: string; value: unknown }> = [
  { name: "Diagnostic", value: diagnostic },
  { name: "VerdictReason", value: verdictReason },
  { name: "Verdict", value: verdict },
  { name: "PolicyHit", value: policyHit },
  { name: "GuardResult", value: guardResult },
  { name: "Patch", value: patch },
  { name: "TaskState", value: taskState },
  { name: "RunState", value: runState },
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
});
