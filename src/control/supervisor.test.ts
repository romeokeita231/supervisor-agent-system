import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CommandSpec } from "../contracts/diagnostic";
import type { Event } from "../contracts/event";
import type { Patch } from "../contracts/patch";
import type { PolicyHit } from "../contracts/policy";
import type { CommandRunner, CommandResult, CommandError, WorkerError, WorkerPort, WorkerRequest, WorkerResponse, WorkspaceError, WorkspaceHandle, WorkspacePort } from "../contracts/ports";
import type { Result } from "../contracts/result";
import type { RunState, StateStore, StateStoreError } from "../contracts/state";
import type { Verdict, VerdictReason } from "../contracts/verdict";
import type { Guard, GuardRequest } from "./guard";
import { createVerifierMech } from "./verifier-mech";
import type { VerifyRequest, Verifier, VerifierError } from "./verifier-mech";
import { runSupervisor, type SupervisorConfig, type SupervisorDeps } from "./supervisor";

const RUN_ID = "run-1";
const TASK_ID = "src/a.ts";

let repoRoot: string;
let worktreeRoot: string;

beforeAll(async () => {
  repoRoot = await mkdtemp(join(tmpdir(), "supervisor-repo-"));
  worktreeRoot = join(repoRoot, "worktree");
});

afterAll(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

const BASELINE_OUTPUT =
  "src/a.ts(1,10): error TS2322: Type 'string' is not assignable to type 'number'.\n";

function emptyState(): RunState {
  return {
    runId: RUN_ID,
    status: "running",
    autonomy: "L3",
    repoRoot,
    command: command(),
    baseline: { diagnostics: [], errorCodes: [] },
    taskOrder: [],
    tasks: {},
    currentTaskId: null,
    totalAttempts: 0,
    stopReason: null,
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: null,
  };
}

function command(): CommandSpec {
  return { command: "npx", args: ["tsc", "--noEmit"], cwd: repoRoot };
}

function config(): SupervisorConfig {
  return {
    autonomy: "L3",
    command: command(),
    maxAttemptsPerTask: 3,
    maxConsecutiveSameError: 2,
    globalAttemptMultiplier: 3,
  };
}

class FakeStore implements StateStore {
  current: RunState = emptyState();
  events: Event[] = [];

  async read(): Promise<Result<RunState, never>> {
    return { ok: true, value: JSON.parse(JSON.stringify(this.current)) as RunState };
  }

  async write(next: RunState): Promise<Result<void, never>> {
    this.current = JSON.parse(JSON.stringify(next)) as RunState;
    return { ok: true, value: undefined };
  }

  async appendEvent(event: Event): Promise<Result<void, never>> {
    this.events.push(JSON.parse(JSON.stringify(event)) as Event);
    return { ok: true, value: undefined };
  }
}

class FakeRunner implements CommandRunner {
  constructor(
    private readonly respond: (
      spec: CommandSpec,
    ) => Result<CommandResult, CommandError> = (spec) =>
      spec.cwd === repoRoot
        ? { ok: true, value: { exitCode: 1, stdout: BASELINE_OUTPUT, stderr: "" } }
        : { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } },
  ) {}

  async run(spec: CommandSpec): Promise<Result<CommandResult, CommandError>> {
    return this.respond(spec);
  }
}

class FakeWorkspace implements WorkspacePort {
  readonly handle: WorkspaceHandle = { worktreeRoot, branch: `supervisor/${RUN_ID}` };
  resetCalls = 0;
  applyCalls = 0;
  acceptCalls = 0;
  produceCalls = 0;
  closeCalls = 0;

  async open(): Promise<Result<WorkspaceHandle, never>> {
    return { ok: true, value: this.handle };
  }

  async resetToAccepted(): Promise<Result<void, never>> {
    this.resetCalls += 1;
    return { ok: true, value: undefined };
  }

  async applyPatch(_handle: WorkspaceHandle, _patch: Patch): Promise<Result<void, never>> {
    this.applyCalls += 1;
    return { ok: true, value: undefined };
  }

  async acceptPatch(_handle: WorkspaceHandle, patch: Patch) {
    this.acceptCalls += 1;
    return { ok: true as const, value: { patchId: patch.patchId, commit: "commit-1" } };
  }

  async produce() {
    this.produceCalls += 1;
    return { ok: true as const, value: { kind: "branch" as const, ref: this.handle.branch } };
  }

  async close(): Promise<Result<void, never>> {
    this.closeCalls += 1;
    return { ok: true, value: undefined };
  }
}

class FakeWorker implements WorkerPort {
  requests: WorkerRequest[] = [];

  constructor(private readonly respond: (req: WorkerRequest) => WorkerResponse) {}

  async propose(req: WorkerRequest): Promise<Result<WorkerResponse, never>> {
    this.requests.push(JSON.parse(JSON.stringify(req)) as WorkerRequest);
    return { ok: true, value: this.respond(req) };
  }
}

function diffFor(content: string): string {
  return [
    `diff --git a/${TASK_ID} b/${TASK_ID}`,
    `--- a/${TASK_ID}`,
    `+++ b/${TASK_ID}`,
    "@@ -1 +1 @@",
    "-export const a: number = \"bad\";",
    `+${content}`,
    "",
  ].join("\n");
}

function patchResponse(content = "export const a: number = 1;"): WorkerResponse {
  return { kind: "patch", diff: diffFor(content), changedFiles: [TASK_ID] };
}

class FakeGuard implements Guard {
  calls = 0;

  constructor(private readonly result: (req: GuardRequest) => Result<{ passed: boolean; violations: PolicyHit[] }, never>) {}

  async check(req: GuardRequest) {
    this.calls += 1;
    return this.result(req);
  }
}

class FakeVerifier implements Verifier {
  readonly layer = "mec" as const;
  calls = 0;

  constructor(
    private readonly respond: (req: VerifyRequest, index: number) => Result<Verdict, VerifierError>,
  ) {}

  async verify(req: VerifyRequest) {
    this.calls += 1;
    return this.respond(req, this.calls - 1);
  }
}

function verdict(
  attemptNo: number,
  outcome: "pass" | "fail",
  reasons: VerdictReason[] = [],
): Verdict {
  return {
    layer: "mec",
    outcome,
    taskId: TASK_ID,
    attemptNo,
    patchId: "sha256:placeholder",
    reasons,
    evidenceRefs: [{ kind: "diff", path: "sha256:placeholder" }],
    at: "2026-01-01T00:00:00.000Z",
  };
}

function remaining(code: string): VerdictReason {
  return {
    code: "target_diagnostic_remaining",
    detail: `残留目标错误: ${TASK_ID}:${code}`,
  };
}

function passVerdict(req: VerifyRequest): Result<Verdict, VerifierError> {
  return { ok: true, value: verdict(req.attemptNo, "pass") };
}

function failVerdict(req: VerifyRequest, reasons: VerdictReason[]): Result<Verdict, VerifierError> {
  return { ok: true, value: verdict(req.attemptNo, "fail", reasons) };
}

function guardPass(): Result<{ passed: boolean; violations: PolicyHit[] }, never> {
  return { ok: true, value: { passed: true, violations: [] } };
}

function deps(overrides: Partial<SupervisorDeps> = {}): SupervisorDeps {
  return {
    stateStore: new FakeStore(),
    workspace: new FakeWorkspace(),
    worker: new FakeWorker(() => patchResponse()),
    runner: new FakeRunner(),
    guard: new FakeGuard(guardPass),
    verifier: new FakeVerifier(passVerdict),
    config: config(),
    ...overrides,
  };
}

function input() {
  return { runId: RUN_ID, repoRoot, baseRef: "HEAD" };
}

const EXPECTED_PATCH_ID = `sha256:${createHash("sha256").update(diffFor("export const a: number = 1;")).digest("hex")}`;

describe("supervisor: 首轮通过", () => {
  it("任务成功、验收一次，五类事件按序且 seq 单调递增", async () => {
    const store = new FakeStore();
    const workspace = new FakeWorkspace();
    const worker = new FakeWorker(() => patchResponse());
    const verifier = new FakeVerifier(passVerdict);

    const result = await runSupervisor(
      deps({ stateStore: store, workspace, worker, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(result.value.stopReason).toBe("queue_empty");
    expect(result.value.counts).toEqual({ succeeded: 1, failed: 0, needsHuman: 0, pending: 0 });
    expect(result.value.artifact).toEqual({ kind: "branch", ref: `supervisor/${RUN_ID}` });
    expect(workspace.acceptCalls).toBe(1);
    expect(workspace.closeCalls).toBe(1);

    expect(store.events.map((event) => event.kind)).toEqual([
      "run.started",
      "task.started",
      "verdict.recorded",
      "task.finished",
      "run.stopped",
    ]);
    expect(store.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);

    const finished = store.events[3];
    expect(finished.kind).toBe("task.finished");
    if (finished.kind === "task.finished") {
      expect(finished.status).toBe("succeeded");
      expect(finished.taskStopReason).toBeNull();
      expect(finished.acceptedPatchIds).toEqual([EXPECTED_PATCH_ID]);
    }
  });
});

describe("supervisor: 失败带反馈重试", () => {
  it("首轮失败次轮通过：第二轮收到上轮反馈，每轮都归位", async () => {
    const workspace = new FakeWorkspace();
    const worker = new FakeWorker(() => patchResponse());
    const verifier = new FakeVerifier((req, index) =>
      index === 0 ? failVerdict(req, [remaining("TS2322")]) : passVerdict(req),
    );

    const result = await runSupervisor(
      deps({ stateStore: new FakeStore(), workspace, worker, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(workspace.resetCalls).toBe(3);
    expect(worker.requests).toHaveLength(2);
    expect(worker.requests[0]!.feedback).toEqual([]);
    expect(worker.requests[1]!.feedback.join(" ")).toContain("target_diagnostic_remaining");
  });
});

describe("supervisor: 放弃判断", () => {
  it("同错连续两次按 same_error_twice 放弃", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchResponse());
    const verifier = new FakeVerifier((req) => failVerdict(req, [remaining("TS2322")]));

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("failed");
    expect(result.value.counts).toEqual({ succeeded: 0, failed: 1, needsHuman: 0, pending: 0 });
    expect(worker.requests).toHaveLength(2);

    const finished = store.events.find((event) => event.kind === "task.finished");
    expect(finished).toBeDefined();
    if (finished?.kind === "task.finished") {
      expect(finished.status).toBe("failed");
      expect(finished.taskStopReason).toBe("same_error_twice");
      expect(finished.attempts).toBe(2);
    }
  });

  it("连续三次不同错误按 max_attempts 放弃", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchResponse());
    const codes = ["TS2322", "TS2345", "TS7006"];
    const verifier = new FakeVerifier((req, index) =>
      failVerdict(req, [remaining(codes[index]!)]),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("failed");
    expect(worker.requests).toHaveLength(3);

    const finished = store.events.find((event) => event.kind === "task.finished");
    if (finished?.kind === "task.finished") {
      expect(finished.taskStopReason).toBe("max_attempts");
      expect(finished.attempts).toBe(3);
    }
  });
});

describe("supervisor: 路由", () => {
  it("worker 返回 blocked 时任务 needs_human/worker_blocked", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => ({ kind: "blocked", reason: "需要人确认接口契约" }));
    const verifier = new FakeVerifier(passVerdict);

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.counts.needsHuman).toBe(1);
    expect(worker.requests).toHaveLength(1);
    expect(verifier.calls).toBe(0);

    const finished = store.events.find((event) => event.kind === "task.finished");
    if (finished?.kind === "task.finished") {
      expect(finished.taskStopReason).toBe("worker_blocked");
    }
  });

  it("guard 命中时本轮 verdict 为 null，不调用 verifier", async () => {
    const store = new FakeStore();
    const verifier = new FakeVerifier(passVerdict);
    const guard = new FakeGuard(() => ({
      ok: true,
      value: {
        passed: false,
        violations: [
          {
            policyId: "no-new-any",
            version: "1",
            message: "新增了类型位置的 any（src/a.ts）",
            evidenceRef: { kind: "diff", path: EXPECTED_PATCH_ID },
          },
        ],
      },
    }));

    const result = await runSupervisor(
      deps({ stateStore: store, worker: new FakeWorker(() => patchResponse()), guard, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(verifier.calls).toBe(0);
    expect(result.value.status).toBe("failed");

    const verdicts = store.events.filter((event) => event.kind === "verdict.recorded");
    expect(verdicts).toHaveLength(2);
    for (const event of verdicts) {
      if (event.kind !== "verdict.recorded") continue;
      expect(event.passed).toBe(false);
      expect(event.verdict).toBeNull();
      expect(event.violations).toHaveLength(1);
      expect(event.feedbackToWorker).toContain("any");
    }
  });

  it("verdict 含 change_outside_target_files 时转 needs_human/out_of_scope_change 且不重试", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchResponse());
    const verifier = new FakeVerifier((req) =>
      failVerdict(req, [
        { code: "change_outside_target_files", detail: "目标文件外有改动: src/b.ts" },
      ]),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(worker.requests).toHaveLength(1);

    const finished = store.events.find((event) => event.kind === "task.finished");
    if (finished?.kind === "task.finished") {
      expect(finished.taskStopReason).toBe("out_of_scope_change");
      expect(finished.attempts).toBe(1);
    }
  });
});

describe("supervisor: 以 diff 为准的改动文件", () => {
  it("worker 自报只改目标文件、diff 实际改动目标外文件时判 change_outside_target_files 且不验收", async () => {
    const store = new FakeStore();
    const workspace = new FakeWorkspace();
    const diff = [
      `diff --git a/${TASK_ID} b/${TASK_ID}`,
      `--- a/${TASK_ID}`,
      `+++ b/${TASK_ID}`,
      "@@ -1 +1 @@",
      '-export const a: number = "bad";',
      "+export const a: number = 1;",
      "diff --git a/src/other.ts b/src/other.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/other.ts",
      "@@ -0,0 +1 @@",
      "+export const other = 1;",
    ].join("\n");
    const worker = new FakeWorker(() => ({ kind: "patch", diff, changedFiles: [TASK_ID] }));
    const verifier = createVerifierMech({ runner: new FakeRunner() });

    const result = await runSupervisor(
      deps({ stateStore: store, workspace, worker, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(workspace.acceptCalls).toBe(0);
    expect(worker.requests).toHaveLength(1);

    const recorded = store.events.find((event) => event.kind === "verdict.recorded");
    expect(recorded).toMatchObject({
      kind: "verdict.recorded",
      changedFiles: [TASK_ID, "src/other.ts"],
    });
    if (recorded?.kind === "verdict.recorded") {
      expect(recorded.verdict?.reasons.map((reason) => reason.code)).toContain(
        "change_outside_target_files",
      );
    }

    const finished = store.events.find((event) => event.kind === "task.finished");
    if (finished?.kind === "task.finished") {
      expect(finished.taskStopReason).toBe("out_of_scope_change");
      expect(finished.acceptedPatchIds).toEqual([]);
    }
  });
});

function baselineFor(files: string[]): string {
  return `${files
    .map(
      (file, index) =>
        `${file}(1,${10 + index}): error TS2322: Type 'string' is not assignable to type 'number'.`,
    )
    .join("\n")}\n`;
}

function patchFor(taskId: string, content = "export const a: number = 1;"): WorkerResponse {
  const diff = [
    `diff --git a/${taskId} b/${taskId}`,
    `--- a/${taskId}`,
    `+++ b/${taskId}`,
    "@@ -1 +1 @@",
    '-export const a: number = "bad";',
    `+${content}`,
    "",
  ].join("\n");
  return { kind: "patch", diff, changedFiles: [taskId] };
}

function remainingFor(taskId: string, code: string): VerdictReason {
  return {
    code: "target_diagnostic_remaining",
    detail: `残留目标错误: ${taskId}:${code}`,
  };
}

function taskVerdict(
  taskId: string,
  attemptNo: number,
  outcome: "pass" | "fail",
  reasons: VerdictReason[] = [],
): Verdict {
  return {
    layer: "mec",
    outcome,
    taskId,
    attemptNo,
    patchId: "sha256:placeholder",
    reasons,
    evidenceRefs: [{ kind: "diff", path: "sha256:placeholder" }],
    at: "2026-01-01T00:00:00.000Z",
  };
}

function passTaskVerdict(req: VerifyRequest): Result<Verdict, VerifierError> {
  return { ok: true, value: taskVerdict(req.taskId, req.attemptNo, "pass") };
}

function failTaskVerdict(
  req: VerifyRequest,
  reasons: VerdictReason[],
): Result<Verdict, VerifierError> {
  return { ok: true, value: taskVerdict(req.taskId, req.attemptNo, "fail", reasons) };
}

function baselineRunner(files: string[]): FakeRunner {
  return new FakeRunner((spec) =>
    spec.cwd === repoRoot
      ? { ok: true, value: { exitCode: 1, stdout: baselineFor(files), stderr: "" } }
      : { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } },
  );
}

type TaskStartedEvent = Extract<Event, { kind: "task.started" }>;
type TaskFinishedEvent = Extract<Event, { kind: "task.finished" }>;
type RunStoppedEvent = Extract<Event, { kind: "run.stopped" }>;

function taskStartedEvents(store: FakeStore): TaskStartedEvent[] {
  return store.events.filter((event): event is TaskStartedEvent => event.kind === "task.started");
}

function taskFinishedEvents(store: FakeStore): TaskFinishedEvent[] {
  return store.events.filter(
    (event): event is TaskFinishedEvent => event.kind === "task.finished",
  );
}

function runStoppedEvent(store: FakeStore): RunStoppedEvent | undefined {
  return store.events.find((event): event is RunStoppedEvent => event.kind === "run.stopped");
}

describe("supervisor: 多任务串行", () => {
  it("按 taskOrder 顺序逐个处理三个任务，每个任务首轮通过", async () => {
    const store = new FakeStore();
    const files = ["src/a.ts", "src/b.ts", "src/c.ts"];
    const runner = baselineRunner(files);
    const worker = new FakeWorker((req) => patchFor(req.taskId));
    const verifier = new FakeVerifier(passTaskVerdict);

    const result = await runSupervisor(
      deps({ stateStore: store, runner, worker, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(result.value.counts).toEqual({ succeeded: 3, failed: 0, needsHuman: 0, pending: 0 });

    expect(worker.requests.map((req) => req.taskId)).toEqual(files);
    expect(taskStartedEvents(store).map((event) => event.taskId)).toEqual(files);
    expect(taskFinishedEvents(store).map((event) => event.taskId)).toEqual(files);
    expect(store.events.map((event) => event.seq)).toEqual(
      store.events.map((_, index) => index + 1),
    );

    const stopped = runStoppedEvent(store);
    expect(stopped?.status).toBe("succeeded");
    expect(stopped?.stopReason).toBe("queue_empty");
    expect(stopped?.finalCheck).toEqual({ ran: true, ok: true, errorCount: 0 });
  });

  it("中间任务失败不阻塞后续任务，后续任务成功且已验收补丁保留", async () => {
    const store = new FakeStore();
    const files = ["src/a.ts", "src/b.ts", "src/c.ts"];
    const runner = baselineRunner(files);
    const worker = new FakeWorker((req) => patchFor(req.taskId));
    const verifier = new FakeVerifier((req) =>
      req.taskId === "src/b.ts"
        ? failTaskVerdict(req, [remainingFor(req.taskId, "TS2322")])
        : passTaskVerdict(req),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, runner, worker, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("failed");
    expect(result.value.counts).toEqual({ succeeded: 2, failed: 1, needsHuman: 0, pending: 0 });

    // src/b.ts 同错连续两次放弃，但 src/c.ts 仍被执行。
    expect(worker.requests.map((req) => req.taskId)).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/b.ts",
      "src/c.ts",
    ]);
    expect(taskFinishedEvents(store).map((event) => [event.taskId, event.status])).toEqual([
      ["src/a.ts", "succeeded"],
      ["src/b.ts", "failed"],
      ["src/c.ts", "succeeded"],
    ]);

    const stopped = runStoppedEvent(store);
    expect(stopped?.status).toBe("failed");
    expect(stopped?.stopReason).toBe("queue_empty");
    expect(stopped?.acceptedPatchIds).toHaveLength(2);
  });
});

describe("supervisor: 终检兜底", () => {
  it("残留诊断使 run 判 failed，finalCheck.ok=false 且 stopReason 仍 queue_empty", async () => {
    const store = new FakeStore();
    const runner = new FakeRunner((spec) =>
      spec.cwd === repoRoot
        ? { ok: true, value: { exitCode: 1, stdout: BASELINE_OUTPUT, stderr: "" } }
        : {
            ok: true,
            value: {
              exitCode: 1,
              stdout:
                "src/a.ts(1,10): error TS2322: Type 'string' is not assignable to type 'number'.\n" +
                "src/a.ts(5,3): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.\n",
              stderr: "",
            },
          },
    );
    const verifier = new FakeVerifier(passVerdict);

    const result = await runSupervisor(
      deps({ stateStore: store, runner, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("failed");
    expect(result.value.stopReason).toBe("queue_empty");
    expect(result.value.counts.succeeded).toBe(1);

    const stopped = runStoppedEvent(store);
    expect(stopped?.finalCheck).toEqual({ ran: true, ok: false, errorCount: 2 });
    expect(stopped?.status).toBe("failed");
  });

  it("终检 runner 故障时 needs_human + infrastructure_error", async () => {
    const store = new FakeStore();
    const runner = new FakeRunner((spec) =>
      spec.cwd === repoRoot
        ? { ok: true, value: { exitCode: 1, stdout: BASELINE_OUTPUT, stderr: "" } }
        : { ok: false, error: { code: "spawn_failed", message: "tsc 起不来" } },
    );
    const verifier = new FakeVerifier(passVerdict);

    const result = await runSupervisor(
      deps({ stateStore: store, runner, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("infrastructure_error");

    const stopped = runStoppedEvent(store);
    expect(stopped?.status).toBe("needs_human");
    expect(stopped?.stopReason).toBe("infrastructure_error");
    expect(stopped?.finalCheck.ran).toBe(false);
  });
});

describe("supervisor: 聚合优先级", () => {
  it("needs_human 与 failed 并存时取 needs_human", async () => {
    const files = ["src/a.ts", "src/b.ts"];
    const worker = new FakeWorker((req) =>
      req.taskId === "src/a.ts" ? { kind: "blocked", reason: "需要人确认" } : patchFor(req.taskId),
    );
    const verifier = new FakeVerifier((req) =>
      req.taskId === "src/b.ts"
        ? failTaskVerdict(req, [remainingFor(req.taskId, "TS2322")])
        : passTaskVerdict(req),
    );

    const result = await runSupervisor(
      deps({ stateStore: new FakeStore(), runner: baselineRunner(files), worker, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.counts).toEqual({ succeeded: 0, failed: 1, needsHuman: 1, pending: 0 });
  });

  it("needs_human 与 succeeded 并存时取 needs_human", async () => {
    const files = ["src/a.ts", "src/b.ts"];
    const worker = new FakeWorker((req) =>
      req.taskId === "src/a.ts" ? { kind: "blocked", reason: "需要人确认" } : patchFor(req.taskId),
    );
    const verifier = new FakeVerifier(passTaskVerdict);

    const result = await runSupervisor(
      deps({ stateStore: new FakeStore(), runner: baselineRunner(files), worker, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.counts).toEqual({ succeeded: 1, failed: 0, needsHuman: 1, pending: 0 });
  });

  it("failed 与 succeeded 并存时取 failed", async () => {
    const files = ["src/a.ts", "src/b.ts"];
    const worker = new FakeWorker((req) => patchFor(req.taskId));
    const verifier = new FakeVerifier((req) =>
      req.taskId === "src/a.ts"
        ? failTaskVerdict(req, [remainingFor(req.taskId, "TS2322")])
        : passTaskVerdict(req),
    );

    const result = await runSupervisor(
      deps({ stateStore: new FakeStore(), runner: baselineRunner(files), worker, verifier }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("failed");
    expect(result.value.counts).toEqual({ succeeded: 1, failed: 1, needsHuman: 0, pending: 0 });
  });
});

class FailingWorker implements WorkerPort {
  calls = 0;

  async propose(): Promise<Result<WorkerResponse, WorkerError>> {
    this.calls += 1;
    return { ok: false, error: { code: "unavailable", message: "worker 不可用" } };
  }
}

class FailingResetWorkspace implements WorkspacePort {
  readonly handle: WorkspaceHandle = { worktreeRoot, branch: `supervisor/${RUN_ID}` };

  async open(): Promise<Result<WorkspaceHandle, WorkspaceError>> {
    return { ok: true, value: this.handle };
  }

  async resetToAccepted(): Promise<Result<void, WorkspaceError>> {
    return { ok: false, error: { code: "reset_failed", message: "归位失败" } };
  }

  async applyPatch(): Promise<Result<void, WorkspaceError>> {
    return { ok: true, value: undefined };
  }

  async acceptPatch(
    _handle: WorkspaceHandle,
    patch: Patch,
  ): Promise<Result<{ patchId: string; commit: string }, WorkspaceError>> {
    return { ok: true, value: { patchId: patch.patchId, commit: "commit-1" } };
  }

  async produce(): Promise<Result<{ kind: "branch"; ref: string }, WorkspaceError>> {
    return { ok: true, value: { kind: "branch", ref: this.handle.branch } };
  }

  async close(): Promise<Result<void, WorkspaceError>> {
    return { ok: true, value: undefined };
  }
}

class FailingEventStore implements StateStore {
  events: Event[] = [];

  constructor(private readonly failOn: (event: Event) => boolean = () => true) {}

  async read(): Promise<Result<RunState, StateStoreError>> {
    return { ok: true, value: emptyState() };
  }

  async write(): Promise<Result<void, StateStoreError>> {
    return { ok: true, value: undefined };
  }

  async appendEvent(event: Event): Promise<Result<void, StateStoreError>> {
    if (this.failOn(event)) {
      return { ok: false, error: { code: "event_append_failed", message: "事件写入失败" } };
    }
    this.events.push(JSON.parse(JSON.stringify(event)) as Event);
    return { ok: true, value: undefined };
  }
}

describe("supervisor: 基础设施错误", () => {
  function expectInfrastructureStop(store: { events: Event[] }, result: Awaited<ReturnType<typeof runSupervisor>>): void {
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("infrastructure_error");

    const finished = store.events.find((event) => event.kind === "task.finished");
    expect(finished).toMatchObject({ status: "needs_human", taskStopReason: "infrastructure_error" });

    const stopped = store.events.find((event) => event.kind === "run.stopped");
    expect(stopped).toMatchObject({
      status: "needs_human",
      stopReason: "infrastructure_error",
      finalCheck: { ran: false, ok: true, errorCount: 0 },
    });
  }

  it("worker.propose 出错 → needs_human/infrastructure_error，run 停机", async () => {
    const store = new FakeStore();
    const worker = new FailingWorker();

    const result = await runSupervisor(deps({ stateStore: store, worker }), input());

    expectInfrastructureStop(store, result);
    expect(worker.calls).toBe(1);
  });

  it("workspace.resetToAccepted 出错 → needs_human/infrastructure_error，run 停机", async () => {
    const store = new FakeStore();

    const result = await runSupervisor(
      deps({ stateStore: store, workspace: new FailingResetWorkspace() }),
      input(),
    );

    expectInfrastructureStop(store, result);
  });

  it("verifier.verify 出错 → needs_human/infrastructure_error，run 停机", async () => {
    const store = new FakeStore();
    const verifier = new FakeVerifier(() => ({
      ok: false,
      error: { code: "check_unavailable", message: "tsc 不可用" },
    }));

    const result = await runSupervisor(deps({ stateStore: store, verifier }), input());

    expectInfrastructureStop(store, result);
  });

  it("事件写入失败 → needs_human/infrastructure_error，run 停机", async () => {
    const store = new FailingEventStore((event) => event.kind === "task.started");

    const result = await runSupervisor(deps({ stateStore: store }), input());

    expectInfrastructureStop(store, result);
  });
});

describe("supervisor: 全局尝试预算", () => {
  it("尝试总数达任务数×倍数时当前任务 failed/global_attempt_cap，run 停机 attempt_budget_exhausted，后续任务 pending 且跳过终检", async () => {
    const store = new FakeStore();
    const files = ["src/a.ts", "src/b.ts"];
    const worker = new FakeWorker((req) => patchFor(req.taskId));
    const codes = ["TS2322", "TS2345"];
    const verifier = new FakeVerifier((req, index) =>
      failTaskVerdict(req, [remainingFor(req.taskId, codes[index % 2]!)]),
    );

    const result = await runSupervisor(
      deps({
        stateStore: store,
        runner: baselineRunner(files),
        worker,
        verifier,
        config: { ...config(), globalAttemptMultiplier: 1 },
      }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("failed");
    expect(result.value.stopReason).toBe("attempt_budget_exhausted");
    expect(result.value.counts).toEqual({ succeeded: 0, failed: 1, needsHuman: 0, pending: 1 });

    expect(worker.requests.map((req) => req.taskId)).toEqual(["src/a.ts", "src/a.ts"]);
    expect(taskFinishedEvents(store)).toHaveLength(1);
    expect(taskFinishedEvents(store)[0]).toMatchObject({
      taskId: "src/a.ts",
      status: "failed",
      taskStopReason: "global_attempt_cap",
      attempts: 2,
    });

    const stopped = runStoppedEvent(store);
    expect(stopped).toMatchObject({
      status: "failed",
      stopReason: "attempt_budget_exhausted",
      totalAttempts: 2,
      finalCheck: { ran: false, ok: true, errorCount: 0 },
    });
    expect(store.current.tasks["src/b.ts"]?.status).toBe("pending");
  });

  it("预算耗尽时已有 needs_human 则 run 判 needs_human", async () => {
    const store = new FakeStore();
    const files = ["src/a.ts", "src/b.ts", "src/c.ts"];
    const worker = new FakeWorker((req) =>
      req.taskId === "src/a.ts" ? { kind: "blocked", reason: "需要人确认" } : patchFor(req.taskId),
    );
    const codes = ["TS2322", "TS2345"];
    const verifier = new FakeVerifier((req, index) =>
      failTaskVerdict(req, [remainingFor(req.taskId, codes[index % 2]!)]),
    );

    const result = await runSupervisor(
      deps({
        stateStore: store,
        runner: baselineRunner(files),
        worker,
        verifier,
        config: { ...config(), globalAttemptMultiplier: 1 },
      }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("attempt_budget_exhausted");
    expect(result.value.counts).toEqual({ succeeded: 0, failed: 1, needsHuman: 1, pending: 1 });
    expect(store.current.tasks["src/c.ts"]?.status).toBe("pending");
    expect(runStoppedEvent(store)?.finalCheck.ran).toBe(false);
  });
});


