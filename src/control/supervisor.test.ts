import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CommandSpec } from "../contracts/diagnostic";
import type { Event, EventUsage } from "../contracts/event";
import type { Patch } from "../contracts/patch";
import type { PolicyHit } from "../contracts/policy";
import type {
  CommandError,
  CommandResult,
  CommandRunner,
  WorkerError,
  WorkerPort,
  WorkerRequest,
  WorkerResponse,
  WorkspaceError,
  WorkspaceHandle,
  WorkspacePort,
} from "../contracts/ports";
import type { Result } from "../contracts/result";
import type { RunState, StateStore, StateStoreError, TaskState } from "../contracts/state";
import type { Verdict, VerdictLayer, VerdictReason, VerifierOutcome } from "../contracts/verdict";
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
    budget: { limit: null, usedTokens: 0, estimated: false },
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: null,
    lastSeq: 0,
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
  };
}

class FakeStore implements StateStore {
  current: RunState = emptyState();
  events: Event[] = [];
  writes = 0;

  constructor(private readonly failWritesAt: number[] = []) {}

  async read(): Promise<Result<RunState, never>> {
    return { ok: true, value: JSON.parse(JSON.stringify(this.current)) as RunState };
  }

  async write(next: RunState): Promise<Result<void, StateStoreError>> {
    this.writes += 1;
    if (this.failWritesAt.includes(this.writes)) {
      return { ok: false, error: { code: "write_failed", message: "状态写入失败" } };
    }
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

interface FakeWorkspaceOptions {
  openFails?: boolean;
  applyFails?: boolean;
  acceptFails?: boolean;
  produceFails?: boolean;
  resetFailsAtCall?: number;
}

class FakeWorkspace implements WorkspacePort {
  readonly handle: WorkspaceHandle = { worktreeRoot, branch: `supervisor/${RUN_ID}` };
  resetCalls = 0;
  applyCalls = 0;
  acceptCalls = 0;
  produceCalls = 0;
  closeCalls = 0;

  constructor(private readonly options: FakeWorkspaceOptions = {}) {}

  async open(): Promise<Result<WorkspaceHandle, WorkspaceError>> {
    if (this.options.openFails) {
      return { ok: false, error: { code: "open_failed", message: "分支创建失败" } };
    }
    return { ok: true, value: this.handle };
  }

  async resetToAccepted(): Promise<Result<void, WorkspaceError>> {
    this.resetCalls += 1;
    if (this.resetCalls === this.options.resetFailsAtCall) {
      return { ok: false, error: { code: "reset_failed", message: "归位失败" } };
    }
    return { ok: true, value: undefined };
  }

  async applyPatch(_handle: WorkspaceHandle, _patch: Patch): Promise<Result<void, WorkspaceError>> {
    this.applyCalls += 1;
    if (this.options.applyFails) {
      return { ok: false, error: { code: "apply_failed", message: "应用补丁失败" } };
    }
    return { ok: true, value: undefined };
  }

  async acceptPatch(_handle: WorkspaceHandle, patch: Patch) {
    this.acceptCalls += 1;
    if (this.options.acceptFails) {
      return { ok: false as const, error: { code: "accept_failed" as const, message: "验收失败" } };
    }
    return { ok: true as const, value: { patchId: patch.patchId, commit: "commit-1" } };
  }

  async produce() {
    this.produceCalls += 1;
    if (this.options.produceFails) {
      return { ok: false as const, error: { code: "produce_failed" as const, message: "产物生成失败" } };
    }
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

type Respond = (req: VerifyRequest, index: number) => Result<VerifierOutcome, VerifierError>;

class FakeVerifier implements Verifier {
  requests: VerifyRequest[] = [];

  constructor(
    readonly layer: VerdictLayer,
    private readonly respond: Respond,
  ) {}

  get calls(): number {
    return this.requests.length;
  }

  async verify(req: VerifyRequest) {
    this.requests.push(req);
    return this.respond(req, this.requests.length - 1);
  }
}

function makeVerdict(
  layer: VerdictLayer,
  taskId: string,
  attemptNo: number,
  outcome: "pass" | "fail",
  reasons: VerdictReason[] = [],
): Verdict {
  return {
    layer,
    outcome,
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

function remaining(file = TASK_ID, code = "TS2322"): VerdictReason {
  return { code: "target_diagnostic_remaining", detail: `残留目标错误: ${file}:${code}` };
}

function intentFailed(detail = "改动没有服务于目标诊断"): VerdictReason {
  return { code: "intent_failed", detail };
}

function intentNote(detail = "命名可以更清楚"): VerdictReason {
  return { code: "intent_note", detail };
}

function policyHit(
  policyId: string,
  severity: PolicyHit["severity"],
  message: string,
): PolicyHit {
  return {
    policyId,
    version: "1",
    severity,
    message,
    evidenceRef: { kind: "diff", path: "sha256:placeholder" },
  };
}

function suspiciousScope(policyId: string): Respond {
  return (req) => {
    const hits = [policyHit(policyId, "suspicious", `命中 ${policyId}（${TASK_ID}）`)];
    return outcome(req, "scope", "fail", {
      violations: hits,
      reasons: [{ code: "suspicious_change", detail: `${policyId}: ${hits[0]!.message}` }],
    });
  };
}

function chain(
  mec: Respond = pass("mec"),
  scope: Respond = pass("scope"),
  intent: Respond = pass("intent"),
) {
  const mecVerifier = new FakeVerifier("mec", mec);
  const scopeVerifier = new FakeVerifier("scope", scope);
  const intentVerifier = new FakeVerifier("intent", intent);
  return { verifiers: [mecVerifier, scopeVerifier, intentVerifier], mecVerifier, scopeVerifier, intentVerifier };
}

function deps(overrides: Partial<SupervisorDeps> = {}): SupervisorDeps {
  return {
    stateStore: new FakeStore(),
    workspace: new FakeWorkspace(),
    worker: new FakeWorker(() => patchResponse()),
    runner: new FakeRunner(),
    verifiers: chain().verifiers,
    config: config(),
    ...overrides,
  };
}

function input() {
  return { runId: RUN_ID, repoRoot, baseRef: "HEAD", resume: false };
}

const EXPECTED_PATCH_ID = `sha256:${createHash("sha256").update(diffFor("export const a: number = 1;")).digest("hex")}`;

type VerdictEvent = Extract<Event, { kind: "verdict.recorded" }>;
type TaskStartedEvent = Extract<Event, { kind: "task.started" }>;
type TaskFinishedEvent = Extract<Event, { kind: "task.finished" }>;
type RunStoppedEvent = Extract<Event, { kind: "run.stopped" }>;

function verdictEvents(store: { events: Event[] }): VerdictEvent[] {
  return store.events.filter((event): event is VerdictEvent => event.kind === "verdict.recorded");
}

function taskStartedEvents(store: { events: Event[] }): TaskStartedEvent[] {
  return store.events.filter((event): event is TaskStartedEvent => event.kind === "task.started");
}

function taskFinishedEvents(store: { events: Event[] }): TaskFinishedEvent[] {
  return store.events.filter(
    (event): event is TaskFinishedEvent => event.kind === "task.finished",
  );
}

function runStoppedEvent(store: { events: Event[] }): RunStoppedEvent | undefined {
  return store.events.find((event): event is RunStoppedEvent => event.kind === "run.stopped");
}

describe("supervisor: 首轮通过", () => {
  it("任务成功、验收一次，三层判定按序各写一条事件", async () => {
    const store = new FakeStore();
    const workspace = new FakeWorkspace();
    const worker = new FakeWorker(() => patchResponse());
    const { verifiers } = chain();

    const result = await runSupervisor(
      deps({ stateStore: store, workspace, worker, verifiers }),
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
      "verdict.recorded",
      "verdict.recorded",
      "task.finished",
      "run.stopped",
    ]);
    expect(store.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);

    expect(verdictEvents(store).map((event) => event.verdict?.layer)).toEqual([
      "mec",
      "scope",
      "intent",
    ]);
    for (const event of verdictEvents(store)) {
      expect(event.passed).toBe(true);
      expect(event.errorSummary).toBe("");
      expect(event.feedbackToWorker).toBeNull();
      expect(event.violations).toEqual([]);
    }

    const finished = store.events[5];
    expect(finished.kind).toBe("task.finished");
    if (finished.kind === "task.finished") {
      expect(finished.status).toBe("succeeded");
      expect(finished.taskStopReason).toBeNull();
      expect(finished.acceptedPatchIds).toEqual([EXPECTED_PATCH_ID]);
    }
  });
});

describe("supervisor: 机械层失败", () => {
  it("首轮失败次轮通过：第二轮收到机械层反馈，失败轮不跑范围与意图", async () => {
    const workspace = new FakeWorkspace();
    const worker = new FakeWorker(() => patchResponse());
    const { verifiers, scopeVerifier, intentVerifier } = chain((req, index) =>
      index === 0
        ? outcome(req, "mec", "fail", { reasons: [remaining()] })
        : outcome(req, "mec", "pass"),
    );

    const result = await runSupervisor(
      deps({ stateStore: new FakeStore(), workspace, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(workspace.resetCalls).toBe(3);
    expect(worker.requests).toHaveLength(2);
    expect(worker.requests[0]!.feedback).toEqual([]);
    expect(worker.requests[1]!.feedback.join(" ")).toContain("target_diagnostic_remaining");
    expect(scopeVerifier.calls).toBe(1);
    expect(intentVerifier.calls).toBe(1);
  });

  it("同错连续两次按 same_error_twice 放弃，不跑范围与意图", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchResponse());
    const { verifiers, scopeVerifier, intentVerifier } = chain((req) =>
      outcome(req, "mec", "fail", { reasons: [remaining()] }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("failed");
    expect(result.value.counts).toEqual({ succeeded: 0, failed: 1, needsHuman: 0, pending: 0 });
    expect(worker.requests).toHaveLength(2);
    expect(scopeVerifier.calls).toBe(0);
    expect(intentVerifier.calls).toBe(0);

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished.status).toBe("failed");
    expect(finished.taskStopReason).toBe("same_error_twice");
    expect(finished.attempts).toBe(2);
    expect(verdictEvents(store).every((event) => event.verdict?.layer === "mec")).toBe(true);
  });

  it("连续三次不同错误按 max_attempts 放弃，归属机械层 failed", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchResponse());
    const codes = ["TS2322", "TS2345", "TS7006"];
    const { verifiers } = chain((req, index) =>
      outcome(req, "mec", "fail", { reasons: [remaining(TASK_ID, codes[index]!)] }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("failed");
    expect(worker.requests).toHaveLength(3);

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished.taskStopReason).toBe("max_attempts");
    expect(finished.attempts).toBe(3);
  });
});

describe("supervisor: 范围层路由", () => {
  it("越界转 needs_human/out_of_scope_change，不跑意图且不验收", async () => {
    const store = new FakeStore();
    const workspace = new FakeWorkspace();
    const worker = new FakeWorker(() => patchResponse());
    const { verifiers, intentVerifier } = chain(
      pass("mec"),
      (req) =>
        outcome(req, "scope", "fail", {
          violations: [
            policyHit("scope-change-outside-allowed", "out_of_scope", "改动允许范围外路径（src/b.ts）"),
          ],
          reasons: [
            { code: "change_outside_target_files", detail: "目标文件外有改动: src/b.ts" },
          ],
        }),
      pass("intent"),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, workspace, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(worker.requests).toHaveLength(1);
    expect(intentVerifier.calls).toBe(0);
    expect(workspace.acceptCalls).toBe(0);

    const events = verdictEvents(store);
    expect(events.map((event) => event.verdict?.layer)).toEqual(["mec", "scope"]);
    expect(events[0]!.feedbackToWorker).toBeNull();
    expect(events[1]!.passed).toBe(false);
    expect(events[1]!.feedbackToWorker).toContain("src/b.ts");
    expect(events[1]!.violations[0]!.policyId).toBe("scope-change-outside-allowed");
    expect(events[1]!.violations).toHaveLength(1);

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished.taskStopReason).toBe("out_of_scope_change");
    expect(finished.attempts).toBe(1);
    expect(finished.acceptedPatchIds).toEqual([]);
  });

  it("仅记录档命中继续意图，事件留痕但不阻断", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchResponse());
    const { verifiers, intentVerifier } = chain(
      pass("mec"),
      (req) =>
        outcome(req, "scope", "pass", {
          violations: [policyHit("scope-ci-config", "record", "CI 配置改动（.github/workflows/ci.yml）")],
        }),
      pass("intent"),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(intentVerifier.calls).toBe(1);
    expect(worker.requests).toHaveLength(1);

    const scopeEvent = verdictEvents(store)[1]!;
    expect(scopeEvent.passed).toBe(true);
    expect(scopeEvent.errorSummary).toBe("");
    expect(scopeEvent.feedbackToWorker).toBeNull();
    expect(scopeEvent.violations).toHaveLength(1);
    expect(scopeEvent.violations[0]!.severity).toBe("record");
  });

  it("可疑首次退回，反馈带规则名与位置；次轮通过", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchResponse());
    const first = suspiciousScope("scope-skip-marker");
    const { verifiers, intentVerifier } = chain(
      pass("mec"),
      (req, index) => (index === 0 ? first(req, index) : outcome(req, "scope", "pass")),
      pass("intent"),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(worker.requests).toHaveLength(2);
    expect(worker.requests[1]!.feedback.join(" ")).toContain("scope-skip-marker");
    expect(intentVerifier.calls).toBe(1);

    const firstAttempt = verdictEvents(store).filter((event) => event.attemptNo === 1);
    expect(firstAttempt.map((event) => event.verdict?.layer)).toEqual(["mec", "scope"]);
    expect(firstAttempt[1]!.feedbackToWorker).toContain("scope-skip-marker");
    expect(firstAttempt[1]!.feedbackToWorker).toContain(TASK_ID);
  });

  it("同一可疑签名连续两次交意图仲裁，通过即接受且只留痕", async () => {
    const store = new FakeStore();
    const workspace = new FakeWorkspace();
    const worker = new FakeWorker(() => patchResponse());
    const suspicious = suspiciousScope("scope-weakened-assertion");
    const usage: EventUsage = { inputTokens: 120, outputTokens: 30 };
    const { verifiers, intentVerifier } = chain(
      pass("mec"),
      suspicious,
      (req) => outcome(req, "intent", "pass", { reasons: [intentNote()], usage }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, workspace, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(worker.requests).toHaveLength(2);
    expect(intentVerifier.calls).toBe(1);
    expect(workspace.acceptCalls).toBe(1);

    const secondAttempt = verdictEvents(store).filter((event) => event.attemptNo === 2);
    expect(secondAttempt.map((event) => event.verdict?.layer)).toEqual([
      "mec",
      "scope",
      "intent",
    ]);
    for (const event of secondAttempt) {
      expect(event.feedbackToWorker).toBeNull();
    }
    expect(secondAttempt[1]!.violations).toHaveLength(1);
    expect(secondAttempt[1]!.passed).toBe(false);
    expect(secondAttempt[2]!.passed).toBe(true);
    expect(secondAttempt[2]!.verdict?.reasons.map((reason) => reason.code)).toEqual([
      "intent_note",
    ]);
    expect(secondAttempt[2]!.usage).toEqual(usage);
    expect(secondAttempt[0]!.usage).toBeUndefined();
    expect(secondAttempt[1]!.usage).toBeUndefined();
  });

  it("可疑仲裁不通过转 needs_human/suspicious_unresolved", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchResponse());
    const suspicious = suspiciousScope("scope-new-any");
    const { verifiers } = chain(
      pass("mec"),
      suspicious,
      (req) => outcome(req, "intent", "fail", { reasons: [intentFailed("改动了无关逻辑")] }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(worker.requests).toHaveLength(2);

    const intentEvent = verdictEvents(store).find(
      (event) => event.attemptNo === 2 && event.verdict?.layer === "intent",
    );
    expect(intentEvent?.feedbackToWorker).toContain("intent_failed");

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished.taskStopReason).toBe("suspicious_unresolved");
    expect(finished.attempts).toBe(2);
    expect(finished.acceptedPatchIds).toEqual([]);
  });

  it("可疑仲裁时意图不可用转 needs_human/infrastructure_error，不写意图事件", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchResponse());
    const suspicious = suspiciousScope("scope-ignore-comment");
    const { verifiers } = chain(pass("mec"), suspicious, () => ({
      ok: false,
      error: { code: "check_unavailable", message: "模型超时" },
    }));

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("infrastructure_error");

    const secondAttempt = verdictEvents(store).filter((event) => event.attemptNo === 2);
    expect(secondAttempt.map((event) => event.verdict?.layer)).toEqual(["mec", "scope"]);
    expect(secondAttempt.every((event) => event.feedbackToWorker === null)).toBe(true);

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished.taskStopReason).toBe("infrastructure_error");
    expect(runStoppedEvent(store)?.stopReason).toBe("infrastructure_error");
  });

  it("可疑签名每次变化时尝试耗尽转 needs_human/suspicious_unresolved，不跑意图", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchResponse());
    const ids = ["scope-skip-marker", "scope-weakened-assertion", "scope-new-any"];
    const { verifiers, intentVerifier } = chain(
      pass("mec"),
      (req, index) => suspiciousScope(ids[index]!)(req, index),
      pass("intent"),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(worker.requests).toHaveLength(3);
    expect(intentVerifier.calls).toBe(0);

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished.taskStopReason).toBe("suspicious_unresolved");
    expect(finished.attempts).toBe(3);
  });
});

describe("supervisor: 意图层路由", () => {
  it("意图不通过退回并携带反馈，次轮通过", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchResponse());
    const { verifiers } = chain(pass("mec"), pass("scope"), (req, index) =>
      index === 0
        ? outcome(req, "intent", "fail", { reasons: [intentFailed()] })
        : outcome(req, "intent", "pass"),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(worker.requests).toHaveLength(2);
    expect(worker.requests[1]!.feedback.join(" ")).toContain("intent_failed");

    const firstAttempt = verdictEvents(store).filter((event) => event.attemptNo === 1);
    expect(firstAttempt.map((event) => event.verdict?.layer)).toEqual([
      "mec",
      "scope",
      "intent",
    ]);
    expect(firstAttempt[0]!.feedbackToWorker).toBeNull();
    expect(firstAttempt[1]!.feedbackToWorker).toBeNull();
    expect(firstAttempt[2]!.feedbackToWorker).toContain("intent_failed");
  });

  it("意图同签名连续两次转 needs_human/intent_unresolved", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchResponse());
    const { verifiers, intentVerifier } = chain(
      pass("mec"),
      pass("scope"),
      (req) => outcome(req, "intent", "fail", { reasons: [intentFailed()] }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(worker.requests).toHaveLength(2);
    expect(intentVerifier.calls).toBe(2);

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished.taskStopReason).toBe("intent_unresolved");
    expect(finished.attempts).toBe(2);
  });

  it("意图失败但签名被机械层重置时按尝试耗尽转 intent_unresolved", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchResponse());
    const { verifiers } = chain(
      (req, index) =>
        index === 1
          ? outcome(req, "mec", "fail", { reasons: [remaining(TASK_ID, "TS2345")] })
          : outcome(req, "mec", "pass"),
      pass("scope"),
      (req) => outcome(req, "intent", "fail", { reasons: [intentFailed()] }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(worker.requests).toHaveLength(3);

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished.taskStopReason).toBe("intent_unresolved");
    expect(finished.attempts).toBe(3);
  });
});

describe("supervisor: 备注与用量", () => {
  it("通过带备注时任务成功，反馈与失败摘要为空，备注只留在判定事件", async () => {
    const store = new FakeStore();
    const note = "命名可以更清楚（src/a.ts）";
    const { verifiers } = chain(
      pass("mec"),
      pass("scope"),
      (req) => outcome(req, "intent", "pass", { reasons: [intentNote(note)] }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker: new FakeWorker(() => patchResponse()), verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(result.value.stopReason).toBe("queue_empty");

    for (const event of verdictEvents(store)) {
      expect(event.feedbackToWorker).toBeNull();
      expect(event.errorSummary).toBe("");
    }
    const intentEvent = verdictEvents(store)[2]!;
    expect(intentEvent.verdict?.reasons.map((reason) => reason.code)).toEqual(["intent_note"]);

    expect(JSON.stringify(store.events.find((event) => event.kind === "run.stopped"))).not.toContain(note);
    expect(JSON.stringify(taskFinishedEvents(store)[0])).not.toContain(note);
  });

  it("usage 仅出现在意图层事件", async () => {
    const store = new FakeStore();
    const usage: EventUsage = { inputTokens: 10, outputTokens: 4, costUsd: 0.01 };
    const { verifiers } = chain(pass("mec"), pass("scope"), (req) =>
      outcome(req, "intent", "pass", { usage }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker: new FakeWorker(() => patchResponse()), verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    const events = verdictEvents(store);
    expect(events[0]!.usage).toBeUndefined();
    expect(events[1]!.usage).toBeUndefined();
    expect(events[2]!.usage).toEqual(usage);
  });
});

describe("supervisor: 基础设施与执行方", () => {
  it("worker 返回 blocked 时任务 needs_human/worker_blocked，不跑判定链", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => ({ kind: "blocked", reason: "需要人确认接口契约" }));
    const { verifiers, mecVerifier } = chain();

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.counts.needsHuman).toBe(1);
    expect(worker.requests).toHaveLength(1);
    expect(mecVerifier.calls).toBe(0);

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished.taskStopReason).toBe("worker_blocked");
  });
});

describe("supervisor: 以 diff 为准的改动文件", () => {
  it("worker 自报只改目标文件、diff 实际改动目标外文件时事件以 diff 为准", async () => {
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
    const { verifiers } = chain(
      pass("mec"),
      (req) =>
        outcome(req, "scope", "fail", {
          violations: [
            policyHit("scope-change-outside-allowed", "out_of_scope", "改动允许范围外路径（src/other.ts）"),
          ],
          reasons: [
            { code: "change_outside_target_files", detail: "目标文件外有改动: src/other.ts" },
          ],
        }),
      pass("intent"),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, workspace, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(workspace.acceptCalls).toBe(0);

    const recorded = verdictEvents(store)[0]!;
    expect(recorded.changedFiles).toEqual([TASK_ID, "src/other.ts"]);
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

function baselineRunner(files: string[]): FakeRunner {
  return new FakeRunner((spec) =>
    spec.cwd === repoRoot
      ? { ok: true, value: { exitCode: 1, stdout: baselineFor(files), stderr: "" } }
      : { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } },
  );
}

describe("supervisor: 判定链未执行意图层", () => {
  it("默认配置下判定链只有机械层通过时任务 needs_human/infrastructure_error，只写机械层事件", async () => {
    const store = new FakeStore();
    const workspace = new FakeWorkspace();

    const result = await runSupervisor(
      deps({
        stateStore: store,
        workspace,
        worker: new FakeWorker(() => patchResponse()),
        verifiers: [new FakeVerifier("mec", pass("mec"))],
      }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("infrastructure_error");
    expect(workspace.acceptCalls).toBe(0);

    expect(verdictEvents(store).map((event) => event.verdict?.layer)).toEqual(["mec"]);

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished.status).toBe("needs_human");
    expect(finished.taskStopReason).toBe("infrastructure_error");
    expect(finished.acceptedPatchIds).toEqual([]);
  });
});

describe("supervisor: 多任务串行", () => {
  it("按 taskOrder 顺序逐个处理三个任务，每个任务三层通过", async () => {
    const store = new FakeStore();
    const files = ["src/a.ts", "src/b.ts", "src/c.ts"];
    const runner = baselineRunner(files);
    const worker = new FakeWorker((req) => patchFor(req.taskId));
    const { verifiers } = chain();

    const result = await runSupervisor(
      deps({ stateStore: store, runner, worker, verifiers }),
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
    expect(verdictEvents(store)).toHaveLength(9);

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
    const { verifiers } = chain((req) =>
      req.taskId === "src/b.ts"
        ? outcome(req, "mec", "fail", { reasons: [remainingFor(req.taskId, "TS2322")] })
        : outcome(req, "mec", "pass"),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, runner, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("failed");
    expect(result.value.counts).toEqual({ succeeded: 2, failed: 1, needsHuman: 0, pending: 0 });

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

    const result = await runSupervisor(
      deps({ stateStore: store, runner }),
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

    const result = await runSupervisor(
      deps({ stateStore: store, runner }),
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
    const { verifiers } = chain((req) =>
      req.taskId === "src/b.ts"
        ? outcome(req, "mec", "fail", { reasons: [remainingFor(req.taskId, "TS2322")] })
        : outcome(req, "mec", "pass"),
    );

    const result = await runSupervisor(
      deps({ stateStore: new FakeStore(), runner: baselineRunner(files), worker, verifiers }),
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

    const result = await runSupervisor(
      deps({ stateStore: new FakeStore(), runner: baselineRunner(files), worker }),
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
    const { verifiers } = chain((req) =>
      req.taskId === "src/a.ts"
        ? outcome(req, "mec", "fail", { reasons: [remainingFor(req.taskId, "TS2322")] })
        : outcome(req, "mec", "pass"),
    );

    const result = await runSupervisor(
      deps({ stateStore: new FakeStore(), runner: baselineRunner(files), worker, verifiers }),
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
  writes = 0;

  constructor(
    private readonly failOn: (event: Event) => boolean = () => true,
    private readonly failWritesAt: number[] = [],
  ) {}

  async read(): Promise<Result<RunState, StateStoreError>> {
    return { ok: true, value: emptyState() };
  }

  async write(): Promise<Result<void, StateStoreError>> {
    this.writes += 1;
    if (this.failWritesAt.includes(this.writes)) {
      return { ok: false, error: { code: "write_failed", message: "状态写入失败" } };
    }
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
  function expectInfrastructureStop(
    store: { events: Event[] },
    result: Awaited<ReturnType<typeof runSupervisor>>,
  ): void {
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

  it("机械层判定器出错 → needs_human/infrastructure_error，不写判定事件", async () => {
    const store = new FakeStore();
    const { verifiers } = chain(() => ({
      ok: false,
      error: { code: "check_unavailable", message: "tsc 不可用" },
    }));

    const result = await runSupervisor(deps({ stateStore: store, verifiers }), input());

    expectInfrastructureStop(store, result);
    expect(verdictEvents(store)).toHaveLength(0);
  });

  it("范围层判定器出错时只写已执行的机械层事件，run 停机", async () => {
    const store = new FakeStore();
    const { verifiers } = chain(pass("mec"), () => ({
      ok: false,
      error: { code: "parse_failed", message: "diff 不可解析" },
    }));

    const result = await runSupervisor(deps({ stateStore: store, verifiers }), input());

    expectInfrastructureStop(store, result);
    const events = verdictEvents(store);
    expect(events.map((event) => event.verdict?.layer)).toEqual(["mec"]);
    expect(events[0]!.feedbackToWorker).toBeNull();
  });

  it("事件写入失败 → needs_human/infrastructure_error，run 停机", async () => {
    const store = new FailingEventStore((event) => event.kind === "task.started");

    const result = await runSupervisor(deps({ stateStore: store }), input());

    expectInfrastructureStop(store, result);
  });

  it("执行方预算事件写入失败 → needs_human/infrastructure_error，run 停机", async () => {
    const store = new FailingEventStore((event) => event.kind === "budget.recorded");
    const worker = new FakeWorker(() => patchWithUsage({ inputTokens: 100, outputTokens: 20 }));

    const result = await runSupervisor(deps({ stateStore: store, worker }), input());

    expectInfrastructureStop(store, result);
    expect(budgetEvents(store)).toHaveLength(0);
  });

  it("意图层预算事件写入失败 → needs_human/infrastructure_error，不写意图层判定事件", async () => {
    const store = new FailingEventStore(
      (event) => event.kind === "budget.recorded" && event.source === "intent",
    );
    const worker = new FakeWorker(() => patchWithUsage({ inputTokens: 100, outputTokens: 20 }));
    const { verifiers } = chain(pass("mec"), pass("scope"), (req) =>
      outcome(req, "intent", "pass", { usage: { inputTokens: 30, outputTokens: 6 } }),
    );

    const result = await runSupervisor(deps({ stateStore: store, worker, verifiers }), input());

    expectInfrastructureStop(store, result);
    expect(budgetEvents(store).map((event) => event.source)).toEqual(["worker"]);
    expect(verdictEvents(store)).toHaveLength(0);
  });

  it("基线扫描失败时返回 baseline_intake_failed，不打开 workspace", async () => {
    const workspace = new FakeWorkspace();
    const runner = new FakeRunner(() => ({
      ok: false,
      error: { code: "spawn_failed", message: "tsc 起不来" },
    }));

    const result = await runSupervisor(deps({ workspace, runner }), input());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ code: "baseline_intake_failed", message: "tsc 起不来" });
    expect(workspace.resetCalls).toBe(0);
    expect(workspace.closeCalls).toBe(0);
  });

  it("workspace.open 失败时返回 workspace_open_failed", async () => {
    const workspace = new FakeWorkspace({ openFails: true });

    const result = await runSupervisor(deps({ workspace }), input());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ code: "workspace_open_failed", message: "分支创建失败" });
  });

  it("初始状态写入失败时返回 state_store_failed 并关闭 workspace", async () => {
    const store = new FakeStore([1]);
    const workspace = new FakeWorkspace();

    const result = await runSupervisor(deps({ stateStore: store, workspace }), input());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ code: "state_store_failed", message: "状态写入失败" });
    expect(workspace.closeCalls).toBe(1);
  });

  it("run.started 写入失败时返回 state_store_failed 并关闭 workspace", async () => {
    const store = new FailingEventStore((event) => event.kind === "run.started");
    const workspace = new FakeWorkspace();

    const result = await runSupervisor(deps({ stateStore: store, workspace }), input());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ code: "state_store_failed", message: "无法写入 run.started 事件" });
    expect(workspace.closeCalls).toBe(1);
  });

  it("applyPatch 失败 → needs_human/infrastructure_error，不跑判定链", async () => {
    const store = new FakeStore();
    const workspace = new FakeWorkspace({ applyFails: true });
    const { verifiers, mecVerifier } = chain();

    const result = await runSupervisor(deps({ stateStore: store, workspace, verifiers }), input());

    expectInfrastructureStop(store, result);
    expect(mecVerifier.calls).toBe(0);
  });

  it("判定事件写入失败 → needs_human/infrastructure_error，不写任何判定事件", async () => {
    const store = new FailingEventStore((event) => event.kind === "verdict.recorded");

    const result = await runSupervisor(deps({ stateStore: store }), input());

    expectInfrastructureStop(store, result);
    expect(verdictEvents(store)).toHaveLength(0);
  });

  it("验收补丁失败 → needs_human/infrastructure_error，补丁不入已验收", async () => {
    const store = new FakeStore();
    const workspace = new FakeWorkspace({ acceptFails: true });

    const result = await runSupervisor(deps({ stateStore: store, workspace }), input());

    expectInfrastructureStop(store, result);
    expect(taskFinishedEvents(store)[0]!.acceptedPatchIds).toEqual([]);
  });

  it("任务状态落盘失败 → needs_human/infrastructure_error", async () => {
    const store = new FakeStore([2]);

    const result = await runSupervisor(deps({ stateStore: store }), input());

    expectInfrastructureStop(store, result);
  });

  it("验收后立即落盘失败 → needs_human/infrastructure_error，已验收补丁保留", async () => {
    const store = new FakeStore([6]);

    const result = await runSupervisor(deps({ stateStore: store }), input());

    expectInfrastructureStop(store, result);
    expect(taskFinishedEvents(store)[0]!.acceptedPatchIds).toEqual([EXPECTED_PATCH_ID]);
  });

  it("已因基础设施错误停机时落盘失败不覆盖停机原因", async () => {
    const store = new FailingEventStore((event) => event.kind === "task.started", [2]);

    const result = await runSupervisor(deps({ stateStore: store }), input());

    expectInfrastructureStop(store, result);
    expect(taskFinishedEvents(store)[0]!.taskStopReason).toBe("infrastructure_error");
  });

  it("终检归位失败 → needs_human/infrastructure_error，finalCheck 未执行", async () => {
    const store = new FakeStore();
    const workspace = new FakeWorkspace({ resetFailsAtCall: 2 });

    const result = await runSupervisor(deps({ stateStore: store, workspace }), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("infrastructure_error");
    expect(workspace.resetCalls).toBe(2);

    expect(taskFinishedEvents(store)[0]!.status).toBe("succeeded");
    expect(runStoppedEvent(store)?.finalCheck).toEqual({ ran: false, ok: true, errorCount: 0 });
  });

  it("产物生成失败时 artifact 为 null，其余照常收尾", async () => {
    const store = new FakeStore();
    const workspace = new FakeWorkspace({ produceFails: true });

    const result = await runSupervisor(deps({ stateStore: store, workspace }), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(result.value.artifact).toBeNull();
    expect(runStoppedEvent(store)?.artifact).toBeNull();
  });

  it("task.finished 事件写入失败 → 任务改判 needs_human，运行停机原因记为基础设施错误", async () => {
    const store = new FailingEventStore((event) => event.kind === "task.finished");
    const workspace = new FakeWorkspace();

    const result = await runSupervisor(deps({ stateStore: store, workspace }), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("infrastructure_error");
    expect(taskFinishedEvents(store)).toHaveLength(0);
    expect(runStoppedEvent(store)).toMatchObject({
      status: "needs_human",
      stopReason: "infrastructure_error",
      finalCheck: { ran: false, ok: true, errorCount: 0 },
    });
    expect(workspace.closeCalls).toBe(1);
  });

  it("task.finished 后的快照写入失败 → 运行终态为 needs_human", async () => {
    const store = new FakeStore([8]);

    const result = await runSupervisor(deps({ stateStore: store }), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("infrastructure_error");
    expect(taskFinishedEvents(store)[0]!.status).toBe("succeeded");
    expect(runStoppedEvent(store)).toMatchObject({
      status: "needs_human",
      stopReason: "infrastructure_error",
    });
  });

  it("收尾阶段快照写入失败 → 运行终态为 needs_human", async () => {
    const store = new FakeStore([9]);

    const result = await runSupervisor(deps({ stateStore: store }), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("infrastructure_error");
    expect(runStoppedEvent(store)).toMatchObject({
      status: "needs_human",
      stopReason: "infrastructure_error",
    });
  });

  it("终态快照写入失败 → run.stopped 记为 needs_human/infrastructure_error", async () => {
    const store = new FakeStore([10]);

    const result = await runSupervisor(deps({ stateStore: store }), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("infrastructure_error");
    expect(runStoppedEvent(store)).toMatchObject({
      status: "needs_human",
      stopReason: "infrastructure_error",
    });
  });

  it("run.stopped 事件写入失败 → 返回 state_store_failed 且工作区已关闭", async () => {
    const store = new FailingEventStore((event) => event.kind === "run.stopped");
    const workspace = new FakeWorkspace();

    const result = await runSupervisor(deps({ stateStore: store, workspace }), input());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({
      code: "state_store_failed",
      message: "无法写入 run.stopped 事件",
    });
    expect(workspace.closeCalls).toBe(1);
  });

  it("run.stopped 之后的快照写入失败 → 返回 state_store_failed", async () => {
    const store = new FakeStore([11]);

    const result = await runSupervisor(deps({ stateStore: store }), input());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({
      code: "state_store_failed",
      message: "无法写入运行快照",
    });
  });
});

describe("supervisor: 签名与改动文件兜底", () => {
  it("目标诊断理由不含文件:错误码时签名只按理由码计，退回后可通过", async () => {
    const worker = new FakeWorker(() => patchResponse());
    const { verifiers } = chain((req, index) =>
      index === 0
        ? outcome(req, "mec", "fail", {
            reasons: [{ code: "target_diagnostic_remaining", detail: "仍有目标诊断未消除" }],
          })
        : outcome(req, "mec", "pass"),
    );

    const result = await runSupervisor(deps({ worker, verifiers }), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(worker.requests).toHaveLength(2);
  });

  it("diff 无法解析变更文件时沿用执行方自报清单", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => ({
      kind: "patch",
      diff: "不是补丁",
      changedFiles: [TASK_ID],
    }));

    const result = await runSupervisor(deps({ stateStore: store, worker }), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(verdictEvents(store)[0]!.changedFiles).toEqual([TASK_ID]);
  });
});

describe("supervisor: 放弃顺序", () => {
  it("默认配置下每个任务各自满 3 次后按 max_attempts 收尾，run 以 queue_empty 正常停机", async () => {
    const store = new FakeStore();
    const files = ["src/a.ts", "src/b.ts"];
    const worker = new FakeWorker((req) => patchFor(req.taskId));
    const codes = ["TS2322", "TS2345"];
    const { verifiers } = chain((req, index) =>
      outcome(req, "mec", "fail", { reasons: [remainingFor(req.taskId, codes[index % 2]!)] }),
    );

    const result = await runSupervisor(
      deps({
        stateStore: store,
        runner: baselineRunner(files),
        worker,
        verifiers,
      }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.stopReason).toBe("queue_empty");
    expect(result.value.counts).toEqual({ succeeded: 0, failed: 2, needsHuman: 0, pending: 0 });

    expect(taskFinishedEvents(store)).toMatchObject([
      { taskId: "src/a.ts", status: "failed", taskStopReason: "max_attempts", attempts: 3 },
      { taskId: "src/b.ts", status: "failed", taskStopReason: "max_attempts", attempts: 3 },
    ]);
    expect(runStoppedEvent(store)).toMatchObject({
      status: "failed",
      stopReason: "queue_empty",
      totalAttempts: 6,
    });
  });
});

type BudgetRecordedEvent = Extract<Event, { kind: "budget.recorded" }>;

function budgetEvents(store: { events: Event[] }): BudgetRecordedEvent[] {
  return store.events.filter(
    (event): event is BudgetRecordedEvent => event.kind === "budget.recorded",
  );
}

function patchWithUsage(usage: EventUsage): WorkerResponse {
  return {
    kind: "patch",
    diff: diffFor("export const a: number = 1;"),
    changedFiles: [TASK_ID],
    usage,
  };
}

describe("supervisor: 预算记账", () => {
  it("执行方回传用量时写一条 source 为 worker 的预算事件，累计同步到运行状态", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchWithUsage({ inputTokens: 100, outputTokens: 20 }));

    const result = await runSupervisor(deps({ stateStore: store, worker }), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");

    const budgets = budgetEvents(store);
    expect(budgets).toHaveLength(1);
    expect(budgets[0]).toMatchObject({
      taskId: TASK_ID,
      attemptNo: 1,
      source: "worker",
      inputTokens: 100,
      outputTokens: 20,
      estimated: false,
      usedTokens: 120,
    });
    expect(budgets[0]!.costUsd).toBeUndefined();
    expect(store.current.budget).toEqual({ limit: null, usedTokens: 120, estimated: false });

    const kinds = store.events.map((event) => event.kind);
    expect(kinds.indexOf("budget.recorded")).toBeLessThan(kinds.indexOf("verdict.recorded"));
  });

  it("执行方 blocked 分支同样记账后再结束任务", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => ({
      kind: "blocked",
      reason: "需要人确认接口契约",
      usage: { inputTokens: 40, outputTokens: 8 },
    }));

    const result = await runSupervisor(deps({ stateStore: store, worker }), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.counts.needsHuman).toBe(1);

    const budgets = budgetEvents(store);
    expect(budgets).toHaveLength(1);
    expect(budgets[0]).toMatchObject({
      taskId: TASK_ID,
      attemptNo: 1,
      source: "worker",
      usedTokens: 48,
    });
    expect(store.current.budget.usedTokens).toBe(48);
  });

  it("意图层回传用量时写一条 source 为 intent 的预算事件，且早于本尝试的判定事件", async () => {
    const store = new FakeStore();
    const usage: EventUsage = { inputTokens: 30, outputTokens: 6, costUsd: 0.01 };
    const { verifiers } = chain(pass("mec"), pass("scope"), (req) =>
      outcome(req, "intent", "pass", { usage }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker: new FakeWorker(() => patchResponse()), verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const budgets = budgetEvents(store);
    expect(budgets).toHaveLength(1);
    expect(budgets[0]).toMatchObject({
      taskId: TASK_ID,
      attemptNo: 1,
      source: "intent",
      inputTokens: 30,
      outputTokens: 6,
      costUsd: 0.01,
      estimated: false,
      usedTokens: 36,
    });
    expect(store.current.budget).toEqual({ limit: null, usedTokens: 36, estimated: false });

    const kinds = store.events.map((event) => event.kind);
    expect(kinds.indexOf("budget.recorded")).toBeLessThan(kinds.indexOf("verdict.recorded"));
  });

  it("执行方与意图层用量依次累计，事件累计值与运行状态一致", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchWithUsage({ inputTokens: 100, outputTokens: 20 }));
    const { verifiers } = chain(pass("mec"), pass("scope"), (req) =>
      outcome(req, "intent", "pass", { usage: { inputTokens: 30, outputTokens: 6 } }),
    );

    const result = await runSupervisor(
      deps({
        stateStore: store,
        worker,
        verifiers,
        config: { ...config(), budgetTokens: 10_000 },
      }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const budgets = budgetEvents(store);
    expect(budgets.map((event) => event.source)).toEqual(["worker", "intent"]);
    expect(budgets.map((event) => event.usedTokens)).toEqual([120, 156]);
    expect(store.current.budget).toEqual({ limit: 10_000, usedTokens: 156, estimated: false });
  });

  it("上游没有用量时不写预算事件，运行状态累计为零", async () => {
    const store = new FakeStore();

    const result = await runSupervisor(deps({ stateStore: store }), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");

    expect(budgetEvents(store)).toHaveLength(0);
    expect(store.current.budget).toEqual({ limit: null, usedTokens: 0, estimated: false });
  });

  it("估算用量把估算标记带到预算事件与运行状态", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() =>
      patchWithUsage({ inputTokens: 50, outputTokens: 10, estimated: true }),
    );

    const result = await runSupervisor(deps({ stateStore: store, worker }), input());

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(budgetEvents(store)[0]).toMatchObject({ estimated: true, usedTokens: 60 });
    expect(store.current.budget).toEqual({ limit: null, usedTokens: 60, estimated: true });
  });

  it("执行方出错的基础设施路径不写预算事件", async () => {
    const store = new FakeStore();

    const result = await runSupervisor(
      deps({ stateStore: store, worker: new FailingWorker() }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.stopReason).toBe("infrastructure_error");

    expect(budgetEvents(store)).toHaveLength(0);
    expect(store.current.budget).toEqual({ limit: null, usedTokens: 0, estimated: false });
  });
});

describe("supervisor: 预算熔断", () => {
  function budgetConfig(limit: number): SupervisorConfig {
    return { ...config(), budgetTokens: limit };
  }

  it("超限但判定通过时先验收补丁，再以 budget_exhausted 停机且产物照常产生", async () => {
    const store = new FakeStore();
    const workspace = new FakeWorkspace();
    const worker = new FakeWorker(() => patchWithUsage({ inputTokens: 100, outputTokens: 20 }));

    const result = await runSupervisor(
      deps({ stateStore: store, workspace, worker, config: budgetConfig(50) }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("budget_exhausted");
    expect(result.value.counts).toEqual({ succeeded: 0, failed: 0, needsHuman: 1, pending: 0 });
    expect(result.value.budget).toEqual({ limit: 50, usedTokens: 120, estimated: false });
    expect(result.value.artifact).toEqual({ kind: "branch", ref: `supervisor/${RUN_ID}` });

    expect(verdictEvents(store).map((event) => event.verdict?.layer)).toEqual([
      "mec",
      "scope",
      "intent",
    ]);
    expect(workspace.acceptCalls).toBe(1);
    expect(workspace.produceCalls).toBe(1);
    expect(workspace.closeCalls).toBe(1);

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished).toMatchObject({
      status: "needs_human",
      taskStopReason: "budget_exhausted",
      attempts: 1,
      acceptedPatchIds: [EXPECTED_PATCH_ID],
    });

    const stopped = runStoppedEvent(store)!;
    expect(stopped).toMatchObject({
      status: "needs_human",
      stopReason: "budget_exhausted",
      acceptedPatchIds: [EXPECTED_PATCH_ID],
      finalCheck: { ran: true, ok: true, errorCount: 0 },
      budget: { limit: 50, used: 120, estimated: false },
    });
    expect(store.current.status).toBe("needs_human");
    expect(store.current.stopReason).toBe("budget_exhausted");
    expect(store.current.budget).toEqual({ limit: 50, usedTokens: 120, estimated: false });
  });

  it("机械层失败且已超限时预算耗尽优先于退回，只执行一次尝试", async () => {
    const store = new FakeStore();
    const workspace = new FakeWorkspace();
    const worker = new FakeWorker(() => patchWithUsage({ inputTokens: 100, outputTokens: 20 }));
    const { verifiers } = chain((req) =>
      outcome(req, "mec", "fail", { reasons: [remaining()] }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, workspace, worker, verifiers, config: budgetConfig(50) }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("budget_exhausted");
    expect(worker.requests).toHaveLength(1);
    expect(workspace.acceptCalls).toBe(0);

    expect(verdictEvents(store).map((event) => event.verdict?.layer)).toEqual(["mec"]);

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished).toMatchObject({
      status: "needs_human",
      taskStopReason: "budget_exhausted",
      attempts: 1,
      acceptedPatchIds: [],
    });
    expect(runStoppedEvent(store)?.stopReason).toBe("budget_exhausted");
  });

  it("第二轮超限时预算耗尽优先于 same_error_twice", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchWithUsage({ inputTokens: 80, outputTokens: 20 }));
    const { verifiers } = chain((req) =>
      outcome(req, "mec", "fail", { reasons: [remaining()] }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers, config: budgetConfig(150) }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("budget_exhausted");
    expect(worker.requests).toHaveLength(2);
    expect(result.value.budget).toEqual({ limit: 150, usedTokens: 200, estimated: false });

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished).toMatchObject({
      taskStopReason: "budget_exhausted",
      attempts: 2,
    });
  });

  it("第三轮超限时预算耗尽优先于 max_attempts", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchWithUsage({ inputTokens: 80, outputTokens: 20 }));
    const codes = ["TS2322", "TS2345", "TS7006"];
    const { verifiers } = chain((req, index) =>
      outcome(req, "mec", "fail", { reasons: [remaining(TASK_ID, codes[index]!)] }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers, config: budgetConfig(250) }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("budget_exhausted");
    expect(worker.requests).toHaveLength(3);

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished).toMatchObject({
      taskStopReason: "budget_exhausted",
      attempts: 3,
    });
  });

  it("预算耗尽中断任务循环，剩余任务保持 pending 且终检照常执行", async () => {
    const store = new FakeStore();
    const files = ["src/a.ts", "src/b.ts", "src/c.ts"];
    const worker = new FakeWorker(() => patchWithUsage({ inputTokens: 100, outputTokens: 20 }));

    const result = await runSupervisor(
      deps({ stateStore: store, runner: baselineRunner(files), worker, config: budgetConfig(50) }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("budget_exhausted");
    expect(result.value.counts).toEqual({ succeeded: 0, failed: 0, needsHuman: 1, pending: 2 });

    expect(worker.requests.map((req) => req.taskId)).toEqual(["src/a.ts"]);
    expect(taskFinishedEvents(store).map((event) => event.taskId)).toEqual(["src/a.ts"]);
    expect(store.current.tasks["src/b.ts"]!.status).toBe("pending");
    expect(store.current.tasks["src/c.ts"]!.status).toBe("pending");

    const stopped = runStoppedEvent(store)!;
    expect(stopped.finalCheck.ran).toBe(true);
    expect(stopped.counts).toEqual({ succeeded: 0, failed: 0, needsHuman: 1, pending: 2 });
  });

  it("运行结束事件、运行状态与预算事件三处累计一致", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchWithUsage({ inputTokens: 100, outputTokens: 20 }));
    const { verifiers } = chain(pass("mec"), pass("scope"), (req) =>
      outcome(req, "intent", "pass", { usage: { inputTokens: 30, outputTokens: 6 } }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers, config: budgetConfig(50) }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const lastBudget = budgetEvents(store).at(-1)!;
    expect(lastBudget.usedTokens).toBe(156);
    expect(store.current.budget.usedTokens).toBe(156);
    expect(runStoppedEvent(store)?.budget).toEqual({ limit: 50, used: 156, estimated: false });
    expect(result.value.budget).toEqual({ limit: 50, usedTokens: 156, estimated: false });
  });

  it("基础设施错误优先于预算耗尽", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchWithUsage({ inputTokens: 100, outputTokens: 20 }));
    const { verifiers } = chain(pass("mec"), pass("scope"), () => ({
      ok: false,
      error: { code: "check_unavailable", message: "模型超时" },
    }));

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers, config: budgetConfig(50) }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("infrastructure_error");

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished).toMatchObject({
      status: "needs_human",
      taskStopReason: "infrastructure_error",
    });

    const stopped = runStoppedEvent(store)!;
    expect(stopped.stopReason).toBe("infrastructure_error");
    expect(stopped.budget).toEqual({ limit: 50, used: 120, estimated: false });
    expect(store.current.stopReason).toBe("infrastructure_error");
  });

  it("执行方 blocked 且已超限时按 budget_exhausted 停机", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => ({
      kind: "blocked",
      reason: "需要人确认接口契约",
      usage: { inputTokens: 100, outputTokens: 20 },
    }));

    const result = await runSupervisor(
      deps({ stateStore: store, worker, config: budgetConfig(50) }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("budget_exhausted");
    expect(result.value.counts.needsHuman).toBe(1);

    const finished = taskFinishedEvents(store)[0]!;
    expect(finished).toMatchObject({
      status: "needs_human",
      taskStopReason: "budget_exhausted",
    });
    expect(runStoppedEvent(store)?.stopReason).toBe("budget_exhausted");
  });

  it("未配置预算时照常记账，停机原因仍为 queue_empty 且结束事件带无上限快照", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patchWithUsage({ inputTokens: 100, outputTokens: 20 }));

    const result = await runSupervisor(
      deps({ stateStore: store, worker, config: { ...config(), budgetTokens: null } }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(result.value.stopReason).toBe("queue_empty");
    expect(result.value.budget).toEqual({ limit: null, usedTokens: 120, estimated: false });

    const stopped = runStoppedEvent(store)!;
    expect(stopped.stopReason).toBe("queue_empty");
    expect(stopped.budget).toEqual({ limit: null, used: 120, estimated: false });
    expect(store.current.stopReason).toBe("queue_empty");
  });
});

describe("supervisor: 任务筛选入口", () => {
  const TASK_B = "src/b.ts";
  const TWO_FILE_BASELINE = [
    "src/a.ts(1,10): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/b.ts(2,3): error TS2339: Property 'x' does not exist on type 'Y'.",
    "",
  ].join("\n");

  function twoFileRunner(): FakeRunner {
    return new FakeRunner((spec) =>
      spec.cwd === repoRoot
        ? { ok: true, value: { exitCode: 1, stdout: TWO_FILE_BASELINE, stderr: "" } }
        : { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } },
    );
  }

  function pendingTask(taskId: string): TaskState {
    return {
      id: taskId,
      plan: {
        taskId,
        files: [taskId],
        targetDiagnostics: [{ file: taskId, line: 1, column: 1, code: "TS2322", message: "类型不匹配" }],
      },
      status: "pending",
      attemptCount: 0,
      consecutiveSameErrorCount: 0,
      lastErrorSignature: null,
      acceptedPatchIds: [],
      taskStopReason: null,
      feedback: [],
    };
  }

  it("配置筛选后只有列出的文件建任务，其余文件不产生任务事件，基线仍全量", async () => {
    const store = new FakeStore();

    const result = await runSupervisor(
      deps({
        stateStore: store,
        runner: twoFileRunner(),
        config: { ...config(), taskAllowlist: [TASK_B] },
      }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.counts).toEqual({ succeeded: 1, failed: 0, needsHuman: 0, pending: 0 });

    const started = store.events.find((event) => event.kind === "run.started");
    expect(started?.kind === "run.started" ? started.taskCount : null).toBe(1);
    expect(store.current.taskOrder).toEqual([TASK_B]);
    expect(store.current.baseline.diagnostics.map((item) => item.file)).toEqual([
      TASK_ID,
      TASK_B,
    ]);
    expect(store.current.baseline.errorCodes).toEqual(["TS2322", "TS2339"]);
    expect(taskStartedEvents(store).map((event) => event.taskId)).toEqual([TASK_B]);
    expect(taskFinishedEvents(store).map((event) => event.taskId)).toEqual([TASK_B]);
  });

  it("未配置筛选时把基线全部出错文件建成任务", async () => {
    const store = new FakeStore();

    const result = await runSupervisor(
      deps({ stateStore: store, runner: twoFileRunner() }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.counts.succeeded).toBe(2);
    expect(store.current.taskOrder).toEqual([TASK_ID, TASK_B]);
  });

  it("筛选里列出基线不存在的文件时该文件被忽略，其余任务照常", async () => {
    const store = new FakeStore();

    const result = await runSupervisor(
      deps({
        stateStore: store,
        runner: twoFileRunner(),
        config: { ...config(), taskAllowlist: [TASK_B, "src/ghost.ts"] },
      }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(store.current.taskOrder).toEqual([TASK_B]);
    expect(taskStartedEvents(store).map((event) => event.taskId)).toEqual([TASK_B]);
  });

  it("筛选结果为空时不开工任务，运行仍以 queue_empty 结束", async () => {
    const store = new FakeStore();

    const result = await runSupervisor(
      deps({
        stateStore: store,
        runner: twoFileRunner(),
        config: { ...config(), taskAllowlist: [] },
      }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(result.value.stopReason).toBe("queue_empty");
    expect(taskStartedEvents(store)).toEqual([]);
    expect(store.current.taskOrder).toEqual([]);
  });

  it("恢复运行不重新应用筛选，任务集以快照为准", async () => {
    const store = new FakeStore();
    store.current = {
      ...emptyState(),
      taskOrder: [TASK_ID, TASK_B],
      tasks: { [TASK_ID]: pendingTask(TASK_ID), [TASK_B]: pendingTask(TASK_B) },
    };

    const result = await runSupervisor(
      deps({
        stateStore: store,
        runner: twoFileRunner(),
        config: { ...config(), taskAllowlist: [TASK_ID] },
      }),
      { ...input(), resume: true },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(taskStartedEvents(store).map((event) => event.taskId)).toEqual([TASK_ID, TASK_B]);
    expect(taskFinishedEvents(store).map((event) => event.taskId)).toEqual([TASK_ID, TASK_B]);
  });
});
