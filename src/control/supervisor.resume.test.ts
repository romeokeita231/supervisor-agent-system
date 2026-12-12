import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CommandSpec } from "../contracts/diagnostic";
import type { Event, EventUsage } from "../contracts/event";
import type { Patch } from "../contracts/patch";
import type { PolicyHit } from "../contracts/policy";
import type {
  CommandResult,
  CommandRunner,
  WorkerPort,
  WorkerRequest,
  WorkerResponse,
  WorkspaceError,
  WorkspaceHandle,
  WorkspacePort,
} from "../contracts/ports";
import type { Result } from "../contracts/result";
import type {
  BudgetState,
  RunState,
  RunStatus,
  StateStore,
  StateStoreError,
  StopReason,
  TaskState,
} from "../contracts/state";
import type { TaskPlan } from "../contracts/task";
import type { Verdict, VerdictLayer, VerdictReason, VerifierOutcome } from "../contracts/verdict";
import { createFileStateStore } from "./state";
import type { VerifyRequest, Verifier, VerifierError } from "./verifier-mech";
import { runSupervisor, type SupervisorConfig, type SupervisorDeps } from "./supervisor";

const RUN_ID = "run-1";
const TASK_A = "src/a.ts";
const TASK_B = "src/b.ts";

let repoRoot: string;
let worktreeRoot: string;
const storeDirs: string[] = [];

beforeAll(async () => {
  repoRoot = await mkdtemp(join(tmpdir(), "supervisor-resume-"));
  worktreeRoot = join(repoRoot, "worktree");
});

afterAll(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(storeDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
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
  };
}

function planFor(taskId: string): TaskPlan {
  return {
    taskId,
    files: [taskId],
    targetDiagnostics: [
      { file: taskId, line: 1, column: 10, code: "TS2322", message: "类型不匹配" },
    ],
  };
}

function taskState(taskId: string, overrides: Partial<TaskState> = {}): TaskState {
  return {
    id: taskId,
    plan: planFor(taskId),
    status: "pending",
    attemptCount: 0,
    consecutiveSameErrorCount: 0,
    lastErrorSignature: null,
    acceptedPatchIds: [],
    taskStopReason: null,
    feedback: [],
    ...overrides,
  };
}

interface SnapshotOptions {
  tasks?: TaskState[];
  status?: RunStatus;
  stopReason?: StopReason | null;
  lastSeq?: number;
  budget?: BudgetState;
}

function snapshot(options: SnapshotOptions = {}): RunState {
  const list = options.tasks ?? [taskState(TASK_A)];
  const tasks: Record<string, TaskState> = {};
  for (const task of list) {
    tasks[task.id] = task;
  }
  return {
    runId: RUN_ID,
    status: options.status ?? "running",
    autonomy: "L3",
    repoRoot,
    command: command(),
    baseline: { diagnostics: planFor(TASK_A).targetDiagnostics, errorCodes: ["TS2322"] },
    taskOrder: list.map((task) => task.id),
    tasks,
    currentTaskId: null,
    totalAttempts: 0,
    stopReason: options.stopReason ?? null,
    budget: options.budget ?? { limit: null, usedTokens: 0, estimated: false },
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: null,
    lastSeq: options.lastSeq ?? 0,
  };
}

interface StoreOptions {
  failWritesAt?: number[];
  failEvents?: (event: Event) => boolean;
}

class InjectableStore implements StateStore {
  events: Event[] = [];
  writes = 0;

  constructor(
    private readonly inner: StateStore,
    private readonly options: StoreOptions = {},
  ) {}

  read(): Promise<Result<RunState, StateStoreError>> {
    return this.inner.read();
  }

  async write(next: RunState): Promise<Result<void, StateStoreError>> {
    this.writes += 1;
    if ((this.options.failWritesAt ?? []).includes(this.writes)) {
      return { ok: false, error: { code: "write_failed", message: `快照写入失败 #${this.writes}` } };
    }
    return this.inner.write(next);
  }

  async appendEvent(event: Event): Promise<Result<void, StateStoreError>> {
    if (this.options.failEvents?.(event) === true) {
      return { ok: false, error: { code: "event_append_failed", message: "事件写入失败" } };
    }
    const appended = await this.inner.appendEvent(event);
    if (appended.ok) this.events.push(clone(event));
    return appended;
  }
}

async function fileStore(
  seed?: RunState,
  options: StoreOptions = {},
): Promise<InjectableStore> {
  const dir = await mkdtemp(join(tmpdir(), "supervisor-resume-store-"));
  storeDirs.push(dir);
  const inner = createFileStateStore({
    runsRoot: join(dir, "runs"),
    eventLogPath: join(dir, "events.jsonl"),
    runId: RUN_ID,
  });
  if (seed !== undefined) {
    const written = await inner.write(seed);
    if (!written.ok) throw new Error(`预置快照失败: ${written.error.message}`);
  }
  return new InjectableStore(inner, options);
}

async function snapshotOf(store: StateStore): Promise<RunState> {
  const read = await store.read();
  if (!read.ok) throw new Error(`读取快照失败: ${read.error.message}`);
  return read.value;
}

// 文件 store 在加载校验里就会拒绝缺 budget 的快照，这里用内存端口触达 supervisor 的二次防御分支。
class BudgetlessStore implements StateStore {
  events: Event[] = [];

  async read(): Promise<Result<RunState, StateStoreError>> {
    const state = snapshot();
    delete state.budget;
    return { ok: true, value: state };
  }

  async write(): Promise<Result<void, StateStoreError>> {
    throw new Error("拒绝恢复时不应写快照");
  }

  async appendEvent(event: Event): Promise<Result<void, StateStoreError>> {
    this.events.push(clone(event));
    return { ok: true, value: undefined };
  }
}

class ResumeWorkspace implements WorkspacePort {
  readonly handle: WorkspaceHandle = { worktreeRoot, branch: `supervisor/${RUN_ID}` };
  openCalls = 0;
  resetCalls = 0;
  applyCalls = 0;
  acceptCalls = 0;
  produceCalls = 0;
  closeCalls = 0;

  async open(): Promise<Result<WorkspaceHandle, WorkspaceError>> {
    this.openCalls += 1;
    return { ok: true, value: this.handle };
  }

  async resetToAccepted(): Promise<Result<void, WorkspaceError>> {
    this.resetCalls += 1;
    return { ok: true, value: undefined };
  }

  async applyPatch(): Promise<Result<void, WorkspaceError>> {
    this.applyCalls += 1;
    return { ok: true, value: undefined };
  }

  async acceptPatch(
    _handle: WorkspaceHandle,
    patch: Patch,
  ): Promise<Result<{ patchId: string; commit: string }, WorkspaceError>> {
    this.acceptCalls += 1;
    return { ok: true, value: { patchId: patch.patchId, commit: "commit-1" } };
  }

  async produce(): Promise<Result<{ kind: "branch"; ref: string }, WorkspaceError>> {
    this.produceCalls += 1;
    return { ok: true, value: { kind: "branch", ref: this.handle.branch } };
  }

  async close(): Promise<Result<void, WorkspaceError>> {
    this.closeCalls += 1;
    return { ok: true, value: undefined };
  }
}

class ResumeWorker implements WorkerPort {
  requests: WorkerRequest[] = [];

  constructor(private readonly respond: (req: WorkerRequest) => WorkerResponse) {}

  async propose(req: WorkerRequest): Promise<Result<WorkerResponse, never>> {
    this.requests.push(clone(req));
    return { ok: true, value: this.respond(req) };
  }
}

class RecordingRunner implements CommandRunner {
  specs: CommandSpec[] = [];

  async run(spec: CommandSpec): Promise<Result<CommandResult, never>> {
    this.specs.push({ ...spec });
    return { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } };
  }
}

type Respond = (req: VerifyRequest, index: number) => Result<VerifierOutcome, VerifierError>;

class FakeVerifier implements Verifier {
  private calls = 0;

  constructor(
    readonly layer: VerdictLayer,
    private readonly respond: Respond,
  ) {}

  async verify(req: VerifyRequest): Promise<Result<VerifierOutcome, VerifierError>> {
    const index = this.calls;
    this.calls += 1;
    return this.respond(req, index);
  }
}

function makeVerdict(
  layer: VerdictLayer,
  taskId: string,
  attemptNo: number,
  result: "pass" | "fail",
  reasons: VerdictReason[],
): Verdict {
  return {
    layer,
    outcome: result,
    taskId,
    attemptNo,
    patchId: "sha256:placeholder",
    reasons,
    evidenceRefs: [{ kind: "diff", path: "sha256:placeholder" }],
    at: "2026-01-01T00:00:00.000Z",
  };
}

function outcome(
  req: VerifyRequest,
  layer: VerdictLayer,
  result: "pass" | "fail",
  options: { reasons?: VerdictReason[]; violations?: PolicyHit[]; usage?: EventUsage } = {},
): Result<VerifierOutcome, VerifierError> {
  return {
    ok: true,
    value: {
      verdict: makeVerdict(layer, req.taskId, req.attemptNo, result, options.reasons ?? []),
      violations: options.violations ?? [],
      ...(options.usage === undefined ? {} : { usage: options.usage }),
    },
  };
}

function pass(layer: VerdictLayer): Respond {
  return (req) => outcome(req, layer, "pass");
}

function remaining(file: string, code = "TS2322"): VerdictReason {
  return { code: "target_diagnostic_remaining", detail: `残留目标错误: ${file}:${code}` };
}

function chain(
  mec: Respond = pass("mec"),
  scope: Respond = pass("scope"),
  intent: Respond = pass("intent"),
): Verifier[] {
  return [new FakeVerifier("mec", mec), new FakeVerifier("scope", scope), new FakeVerifier("intent", intent)];
}

function diffFor(taskId: string, content: string): string {
  return [
    `diff --git a/${taskId} b/${taskId}`,
    `--- a/${taskId}`,
    `+++ b/${taskId}`,
    "@@ -1 +1 @@",
    '-export const a: number = "bad";',
    `+${content}`,
    "",
  ].join("\n");
}

function patchIdFor(taskId: string, content = "export const a: number = 1;"): string {
  return `sha256:${createHash("sha256").update(diffFor(taskId, content)).digest("hex")}`;
}

function patchResponse(taskId: string, usage?: EventUsage): WorkerResponse {
  return {
    kind: "patch",
    diff: diffFor(taskId, "export const a: number = 1;"),
    changedFiles: [taskId],
    ...(usage === undefined ? {} : { usage }),
  };
}

function deps(overrides: Partial<SupervisorDeps> = {}): SupervisorDeps {
  return {
    stateStore: new BudgetlessStore(),
    workspace: new ResumeWorkspace(),
    worker: new ResumeWorker(() => patchResponse(TASK_A)),
    runner: new RecordingRunner(),
    verifiers: chain(),
    config: config(),
    ...overrides,
  };
}

function resumeInput() {
  return { runId: RUN_ID, repoRoot, baseRef: "HEAD", resume: true };
}

type TaskStartedEvent = Extract<Event, { kind: "task.started" }>;
type TaskFinishedEvent = Extract<Event, { kind: "task.finished" }>;
type BudgetEvent = Extract<Event, { kind: "budget.recorded" }>;
type RunStoppedEvent = Extract<Event, { kind: "run.stopped" }>;
type RunResumedEvent = Extract<Event, { kind: "run.resumed" }>;

function resumedEvent(store: { events: Event[] }): RunResumedEvent | undefined {
  return store.events.find((event): event is RunResumedEvent => event.kind === "run.resumed");
}

function taskStartedEvents(store: { events: Event[] }): TaskStartedEvent[] {
  return store.events.filter((event): event is TaskStartedEvent => event.kind === "task.started");
}

function taskFinishedEvents(store: { events: Event[] }): TaskFinishedEvent[] {
  return store.events.filter((event): event is TaskFinishedEvent => event.kind === "task.finished");
}

function budgetEvents(store: { events: Event[] }): BudgetEvent[] {
  return store.events.filter((event): event is BudgetEvent => event.kind === "budget.recorded");
}

function runStoppedEvent(store: { events: Event[] }): RunStoppedEvent | undefined {
  return store.events.find((event): event is RunStoppedEvent => event.kind === "run.stopped");
}

describe("supervisor 恢复: 快照校验", () => {
  it("读快照失败 → state_store_failed，零事件且不打开工作区", async () => {
    const store = await fileStore();
    const workspace = new ResumeWorkspace();
    const runner = new RecordingRunner();

    const result = await runSupervisor(deps({ stateStore: store, workspace, runner }), resumeInput());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("state_store_failed");
    expect(result.error.message).toContain("读取快照失败");
    expect(store.events).toEqual([]);
    expect(workspace.openCalls).toBe(0);
    expect(workspace.closeCalls).toBe(0);
    expect(runner.specs).toEqual([]);
  });

  it("快照已 succeeded → 拒绝恢复且不打开也不关闭工作区", async () => {
    const store = await fileStore(
      snapshot({
        status: "succeeded",
        tasks: [
          taskState(TASK_A, {
            status: "succeeded",
            attemptCount: 1,
            acceptedPatchIds: [patchIdFor(TASK_A)],
          }),
        ],
      }),
    );
    const workspace = new ResumeWorkspace();

    const result = await runSupervisor(deps({ stateStore: store, workspace }), resumeInput());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("state_store_failed");
    expect(result.error.message).toContain("succeeded");
    expect(store.events).toEqual([]);
    expect(workspace.openCalls).toBe(0);
    expect(workspace.closeCalls).toBe(0);
  });

  it("快照 stopReason 非 null → 拒绝恢复", async () => {
    const store = await fileStore(snapshot({ stopReason: "queue_empty" }));
    const workspace = new ResumeWorkspace();

    const result = await runSupervisor(deps({ stateStore: store, workspace }), resumeInput());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("state_store_failed");
    expect(result.error.message).toContain("queue_empty");
    expect(store.events).toEqual([]);
    expect(workspace.openCalls).toBe(0);
    expect(workspace.closeCalls).toBe(0);
  });

  it("快照缺少预算记录时拒绝恢复 → state_store_failed，零事件且不打开工作区", async () => {
    const store = new BudgetlessStore();
    const workspace = new ResumeWorkspace();

    const result = await runSupervisor(
      deps({ stateStore: store, workspace, config: { ...config(), budgetTokens: 10 } }),
      resumeInput(),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({
      code: "state_store_failed",
      message: "快照缺少预算记录，无法恢复",
    });
    expect(store.events).toEqual([]);
    expect(workspace.openCalls).toBe(0);
    expect(workspace.closeCalls).toBe(0);
  });
});

describe("supervisor 恢复: 接续运行", () => {
  it("跳过已终态任务，run.resumed 报告接续任务、尝试号与跳过数", async () => {
    const store = await fileStore(
      snapshot({
        lastSeq: 10,
        tasks: [
          taskState(TASK_A, {
            status: "succeeded",
            attemptCount: 1,
            acceptedPatchIds: [patchIdFor(TASK_A)],
          }),
          taskState(TASK_B),
        ],
      }),
    );
    const workspace = new ResumeWorkspace();
    const worker = new ResumeWorker(() => patchResponse(TASK_B));

    const result = await runSupervisor(
      deps({ stateStore: store, workspace, worker }),
      resumeInput(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resumed).toEqual({ taskId: TASK_B, attemptNo: 1, skippedTasks: 1 });
    expect(resumedEvent(store)).toMatchObject({
      seq: 11,
      runId: RUN_ID,
      taskId: TASK_B,
      attemptNo: 1,
      skippedTasks: 1,
    });
    expect(taskStartedEvents(store).map((event) => event.taskId)).toEqual([TASK_B]);
    expect(worker.requests.map((req) => req.taskId)).toEqual([TASK_B]);
    expect(store.events.map((event) => event.kind)).toEqual([
      "run.resumed",
      "task.started",
      "verdict.recorded",
      "verdict.recorded",
      "verdict.recorded",
      "task.finished",
      "run.stopped",
    ]);
    expect(result.value.counts).toEqual({ succeeded: 2, failed: 0, needsHuman: 0, pending: 0 });
  });

  it("全部任务已终态时 run.resumed 的 taskId 为 null、attemptNo 为 0", async () => {
    const store = await fileStore(
      snapshot({
        lastSeq: 5,
        tasks: [
          taskState(TASK_A, {
            status: "succeeded",
            attemptCount: 1,
            acceptedPatchIds: [patchIdFor(TASK_A)],
          }),
          taskState(TASK_B, { status: "failed", attemptCount: 3, taskStopReason: "max_attempts" }),
        ],
      }),
    );
    const workspace = new ResumeWorkspace();

    const result = await runSupervisor(deps({ stateStore: store, workspace }), resumeInput());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resumed).toEqual({ taskId: null, attemptNo: 0, skippedTasks: 2 });
    expect(resumedEvent(store)).toMatchObject({ seq: 6, taskId: null, attemptNo: 0, skippedTasks: 2 });
    expect(taskStartedEvents(store)).toEqual([]);
    expect(workspace.openCalls).toBe(1);
  });

  it("崩溃任务退回 pending：尝试号续接，归位由循环里的 resetToAccepted 完成", async () => {
    const store = await fileStore(
      snapshot({ tasks: [taskState(TASK_A, { status: "running", attemptCount: 1 })] }),
    );
    const workspace = new ResumeWorkspace();

    const result = await runSupervisor(deps({ stateStore: store, workspace }), resumeInput());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(resumedEvent(store)).toMatchObject({ taskId: TASK_A, attemptNo: 2, skippedTasks: 0 });
    expect(taskStartedEvents(store)[0]!.attemptNo).toBe(2);
    expect(workspace.resetCalls).toBe(2);
    expect((await snapshotOf(store)).tasks[TASK_A]!.attemptCount).toBe(2);
    expect(taskFinishedEvents(store)[0]).toMatchObject({ status: "succeeded", attempts: 2 });
  });

  it("同错签名与计数接续：恢复后再次同签名直接 same_error_twice", async () => {
    const signature = "mec|reason:target_diagnostic_remaining|target:src/a.ts:TS2322";
    const store = await fileStore(
      snapshot({
        tasks: [
          taskState(TASK_A, {
            attemptCount: 1,
            lastErrorSignature: signature,
            consecutiveSameErrorCount: 1,
          }),
        ],
      }),
    );
    const verifiers = chain((req) => outcome(req, "mec", "fail", { reasons: [remaining(TASK_A)] }));

    const result = await runSupervisor(deps({ stateStore: store, verifiers }), resumeInput());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(taskFinishedEvents(store)[0]).toMatchObject({
      status: "failed",
      taskStopReason: "same_error_twice",
      attempts: 2,
    });
    expect((await snapshotOf(store)).tasks[TASK_A]!.consecutiveSameErrorCount).toBe(2);
  });

  it("退回意见取快照 feedback 交给执行方", async () => {
    const store = await fileStore(
      snapshot({
        tasks: [
          taskState(TASK_A, { attemptCount: 1, feedback: ["mec: 残留目标错误 src/a.ts:TS2322"] }),
        ],
      }),
    );
    const worker = new ResumeWorker(() => patchResponse(TASK_A));

    await runSupervisor(deps({ stateStore: store, worker }), resumeInput());

    expect(worker.requests[0]!.feedback).toEqual(["mec: 残留目标错误 src/a.ts:TS2322"]);
    expect(worker.requests[0]!.attemptNo).toBe(2);
  });

  it("重试时退回意见写回快照", async () => {
    const store = await fileStore(snapshot());
    const verifiers = chain((req, index) =>
      index === 0
        ? outcome(req, "mec", "fail", { reasons: [remaining(TASK_A)] })
        : outcome(req, "mec", "pass"),
    );
    const worker = new ResumeWorker(() => patchResponse(TASK_A));

    const result = await runSupervisor(deps({ stateStore: store, verifiers, worker }), resumeInput());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(worker.requests[1]!.feedback).toEqual([`target_diagnostic_remaining: 残留目标错误: ${TASK_A}:TS2322`]);
    expect((await snapshotOf(store)).tasks[TASK_A]!.feedback).toEqual([
      `target_diagnostic_remaining: 残留目标错误: ${TASK_A}:TS2322`,
    ]);
  });

  it("预算按快照累计：40 + 20 超过 50 上限，补丁先验收再停机", async () => {
    const store = await fileStore(
      snapshot({
        tasks: [taskState(TASK_A)],
        budget: { limit: 50, usedTokens: 40, estimated: false },
      }),
    );
    const workspace = new ResumeWorkspace();
    const worker = new ResumeWorker(() =>
      patchResponse(TASK_A, { inputTokens: 15, outputTokens: 5 }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, workspace, worker }),
      resumeInput(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(budgetEvents(store).map((event) => event.usedTokens)).toEqual([60]);
    expect(workspace.acceptCalls).toBe(1);
    expect(taskFinishedEvents(store)[0]).toMatchObject({
      status: "needs_human",
      taskStopReason: "budget_exhausted",
    });
    expect(result.value.stopReason).toBe("budget_exhausted");
    expect(result.value.budget).toEqual({ limit: 50, usedTokens: 60, estimated: false });
    expect((await snapshotOf(store)).budget).toEqual({ limit: 50, usedTokens: 60, estimated: false });
  });

  it("快照 budget.limit 为 null 时按快照恢复为无上限，不被 --budget-tokens 改写", async () => {
    const store = await fileStore(
      snapshot({ budget: { limit: null, usedTokens: 40, estimated: false } }),
    );
    const workspace = new ResumeWorkspace();
    const worker = new ResumeWorker(() =>
      patchResponse(TASK_A, { inputTokens: 30, outputTokens: 10 }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, workspace, worker, config: { ...config(), budgetTokens: 10 } }),
      resumeInput(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(workspace.acceptCalls).toBe(1);
    expect(taskFinishedEvents(store)[0]).toMatchObject({
      status: "succeeded",
      taskStopReason: null,
    });
    expect(result.value.status).toBe("succeeded");
    expect(result.value.budget).toEqual({ limit: null, usedTokens: 80, estimated: false });
    expect((await snapshotOf(store)).budget).toEqual({ limit: null, usedTokens: 80, estimated: false });
  });

  it("事件序号从 lastSeq 接续并单调递增", async () => {
    const store = await fileStore(snapshot({ lastSeq: 10 }));

    await runSupervisor(deps({ stateStore: store }), resumeInput());

    expect(store.events.map((event) => event.seq)).toEqual([11, 12, 13, 14, 15, 16, 17]);
    expect((await snapshotOf(store)).lastSeq).toBe(17);
  });

  it("已验收补丁跳过提交：acceptPatch 不调用，任务照常成功", async () => {
    const store = await fileStore(
      snapshot({
        tasks: [taskState(TASK_A, { attemptCount: 1, acceptedPatchIds: [patchIdFor(TASK_A)] })],
      }),
    );
    const workspace = new ResumeWorkspace();
    const worker = new ResumeWorker(() => patchResponse(TASK_A));

    const result = await runSupervisor(
      deps({ stateStore: store, workspace, worker }),
      resumeInput(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(workspace.acceptCalls).toBe(0);
    expect(taskFinishedEvents(store)[0]).toMatchObject({
      status: "succeeded",
      acceptedPatchIds: [patchIdFor(TASK_A)],
    });
    expect(result.value.status).toBe("succeeded");
  });

  it("恢复不跑基线扫描，终检照常", async () => {
    const store = await fileStore(snapshot());
    const runner = new RecordingRunner();

    await runSupervisor(deps({ stateStore: store, runner }), resumeInput());

    expect(runner.specs.map((spec) => spec.cwd)).toEqual([worktreeRoot]);
    expect(runStoppedEvent(store)?.finalCheck).toEqual({ ran: true, ok: true, errorCount: 0 });
  });
});

describe("supervisor 恢复: 基础设施错误", () => {
  function expectInfrastructureStop(
    store: { events: Event[] },
    result: Awaited<ReturnType<typeof runSupervisor>>,
  ): void {
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("infrastructure_error");
    expect(taskFinishedEvents(store)[0]).toMatchObject({
      status: "needs_human",
      taskStopReason: "infrastructure_error",
    });
    expect(runStoppedEvent(store)).toMatchObject({
      status: "needs_human",
      stopReason: "infrastructure_error",
      finalCheck: { ran: false, ok: true, errorCount: 0 },
    });
  }

  it("run.resumed 写入失败 → state_store_failed 并关闭工作区", async () => {
    const store = await fileStore(snapshot(), {
      failEvents: (event) => event.kind === "run.resumed",
    });
    const workspace = new ResumeWorkspace();

    const result = await runSupervisor(deps({ stateStore: store, workspace }), resumeInput());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({
      code: "state_store_failed",
      message: "无法写入 run.resumed 事件",
    });
    expect(store.events).toEqual([]);
    expect(workspace.closeCalls).toBe(1);
  });

  it("run.resumed 后的快照写入失败 → state_store_failed 并关闭工作区", async () => {
    const store = await fileStore(snapshot(), { failWritesAt: [1] });
    const workspace = new ResumeWorkspace();

    const result = await runSupervisor(deps({ stateStore: store, workspace }), resumeInput());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ code: "state_store_failed", message: "快照写入失败 #1" });
    expect(workspace.closeCalls).toBe(1);
  });

  it("预算记帐落盘失败 → needs_human + infrastructure_error", async () => {
    const store = await fileStore(snapshot(), { failWritesAt: [3] });
    const worker = new ResumeWorker(() =>
      patchResponse(TASK_A, { inputTokens: 10, outputTokens: 2 }),
    );

    const result = await runSupervisor(deps({ stateStore: store, worker }), resumeInput());

    expectInfrastructureStop(store, result);
  });

  it("判定记录落盘失败 → needs_human + infrastructure_error，后续判定事件不再写入", async () => {
    const store = await fileStore(snapshot(), { failWritesAt: [4] });

    const result = await runSupervisor(deps({ stateStore: store }), resumeInput());

    expectInfrastructureStop(store, result);
    expect(store.events.filter((event) => event.kind === "verdict.recorded")).toHaveLength(2);
  });

  it("接受补丁后立即落盘失败 → needs_human + infrastructure_error", async () => {
    const store = await fileStore(snapshot(), { failWritesAt: [6] });

    const result = await runSupervisor(deps({ stateStore: store }), resumeInput());

    expectInfrastructureStop(store, result);
    expect(taskFinishedEvents(store)[0]!.acceptedPatchIds).toEqual([patchIdFor(TASK_A)]);
  });

  it("任务结束落盘失败 → needs_human + infrastructure_error", async () => {
    const store = await fileStore(snapshot(), { failWritesAt: [7] });

    const result = await runSupervisor(deps({ stateStore: store }), resumeInput());

    expectInfrastructureStop(store, result);
  });
});

describe("supervisor 恢复: 结果形状", () => {
  it("新运行时 resumed 为 null", async () => {
    const store = await fileStore();

    const result = await runSupervisor(
      deps({ stateStore: store }),
      { runId: RUN_ID, repoRoot, baseRef: "HEAD", resume: false },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resumed).toBeNull();
  });

  it("终态由快照里的任务状态统计", async () => {
    const store = await fileStore(
      snapshot({
        tasks: [
          taskState(TASK_A, { status: "needs_human", attemptCount: 2, taskStopReason: "worker_blocked" }),
          taskState(TASK_B, { status: "succeeded", attemptCount: 1 }),
        ],
      }),
    );

    const result = await runSupervisor(deps({ stateStore: store }), resumeInput());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.counts).toEqual({ succeeded: 1, failed: 0, needsHuman: 1, pending: 0 });
    expect(result.value.status).toBe("needs_human");
  });
});
