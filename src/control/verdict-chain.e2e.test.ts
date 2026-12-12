import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CommandSpec } from "../contracts/diagnostic";
import type { Event, EventUsage } from "../contracts/event";
import type { Policy, PolicyHit } from "../contracts/policy";
import type {
  CommandError,
  CommandResult,
  CommandRunner,
  WorkerPort,
  WorkerRequest,
  WorkerResponse,
  WorkspaceHandle,
  WorkspacePort,
} from "../contracts/ports";
import type { Result } from "../contracts/result";
import type { RunState, StateStore } from "../contracts/state";
import type { Verdict, VerdictLayer, VerdictReason, VerifierOutcome } from "../contracts/verdict";
import { createVerifierScope } from "./verifier-scope";
import type { Verifier, VerifierError, VerifyRequest } from "./verifier-mech";
import { runSupervisor, type SupervisorConfig, type SupervisorDeps } from "./supervisor";

const RUN_ID = "run-1";
const TASK_ID = "src/a.ts";
const TEST_ID = "src/a.test.ts";

const SEVERITIES: Record<string, Policy["severity"]> = {
  "scope-delete-allowed-file": "out_of_scope",
  "scope-change-outside-allowed": "out_of_scope",
  "scope-tsconfig-change": "out_of_scope",
  "scope-test-config-change": "out_of_scope",
  "scope-skip-marker": "suspicious",
  "scope-weakened-assertion": "suspicious",
  "scope-ignore-comment": "suspicious",
  "scope-new-any": "suspicious",
  "scope-ci-config": "record",
  "scope-lint-config": "record",
};

const POLICIES: Policy[] = Object.entries(SEVERITIES).map(([policyId, severity]) => ({
  policyId,
  version: "1",
  appliesTo: "diff",
  severity,
  description: policyId,
}));

function edit(path: string, added: string[] = [], removed: string[] = []): string {
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${removed.length} +1,${added.length} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ].join("\n");
}

function multi(...parts: string[]): string {
  return parts.join("\n");
}

const CLEAN_DIFF = edit(TASK_ID, ["export const a: number = 1;"], ['export const a: number = "bad";']);
const SKIP_DIFF = edit(TEST_ID, ['it.skip("a", () => {});']);
const ANY_DIFF = edit(TASK_ID, ["const value: any = compute();"]);
const IGNORE_DIFF = edit(TASK_ID, ["// @ts-ignore"]);
const TSCONFIG_DIFF = edit("tsconfig.json", ['  "strict": true']);
const OUTSIDE_DIFF = edit("src/b.ts", ["export const b = 1;"]);
const CONFIG_DIFF = multi(
  edit(".github/workflows/ci.yml", ["  run: npm test"]),
  edit("eslint.config.js", ["export default [];"]),
);

const BASELINE_OUTPUT =
  "src/a.ts(1,10): error TS2322: Type 'string' is not assignable to type 'number'.\n";

let repoRoot: string;
let worktreeRoot: string;

beforeAll(async () => {
  repoRoot = await mkdtemp(join(tmpdir(), "verdict-chain-"));
  worktreeRoot = join(repoRoot, "worktree");
});

afterAll(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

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
  async run(spec: CommandSpec): Promise<Result<CommandResult, CommandError>> {
    return spec.cwd === repoRoot
      ? { ok: true, value: { exitCode: 1, stdout: BASELINE_OUTPUT, stderr: "" } }
      : { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } };
  }
}

class FakeWorkspace implements WorkspacePort {
  readonly handle: WorkspaceHandle = { worktreeRoot, branch: `supervisor/${RUN_ID}` };
  acceptCalls = 0;

  async open(): Promise<Result<WorkspaceHandle, never>> {
    return { ok: true, value: this.handle };
  }

  async resetToAccepted(): Promise<Result<void, never>> {
    return { ok: true, value: undefined };
  }

  async applyPatch(): Promise<Result<void, never>> {
    return { ok: true, value: undefined };
  }

  async acceptPatch() {
    this.acceptCalls += 1;
    return { ok: true as const, value: { patchId: "patch-1", commit: "commit-1" } };
  }

  async produce() {
    return { ok: true as const, value: { kind: "branch" as const, ref: this.handle.branch } };
  }

  async close(): Promise<Result<void, never>> {
    return { ok: true, value: undefined };
  }
}

type WorkerRespond = (req: WorkerRequest, index: number) => WorkerResponse;

class FakeWorker implements WorkerPort {
  readonly requests: WorkerRequest[] = [];

  constructor(private readonly respond: WorkerRespond) {}

  async propose(req: WorkerRequest): Promise<Result<WorkerResponse, never>> {
    const index = this.requests.length;
    this.requests.push(JSON.parse(JSON.stringify(req)) as WorkerRequest);
    return { ok: true, value: this.respond(req, index) };
  }
}

function patch(diff: string, changedFiles: string[]): WorkerResponse {
  return { kind: "patch", diff, changedFiles };
}

type Respond = (req: VerifyRequest, index: number) => Result<VerifierOutcome, VerifierError>;

class FakeVerifier implements Verifier {
  readonly requests: VerifyRequest[] = [];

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

function outcome(
  req: VerifyRequest,
  layer: VerdictLayer,
  result: "pass" | "fail",
  options: { reasons?: VerdictReason[]; violations?: PolicyHit[]; usage?: EventUsage } = {},
): Result<VerifierOutcome, VerifierError> {
  const verdict: Verdict = {
    layer,
    outcome: result,
    taskId: req.taskId,
    attemptNo: req.attemptNo,
    patchId: req.patch.patchId,
    reasons: options.reasons ?? [],
    evidenceRefs: [{ kind: "diff", path: req.patch.patchId }],
    at: "2026-01-01T00:00:00.000Z",
  };
  return {
    ok: true,
    value: {
      verdict,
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

function intentNote(detail: string): VerdictReason {
  return { code: "intent_note", detail };
}

function chain(mec: Respond = pass("mec"), intent: Respond = pass("intent")) {
  const mecVerifier = new FakeVerifier("mec", mec);
  const intentVerifier = new FakeVerifier("intent", intent);
  return {
    verifiers: [mecVerifier, createVerifierScope(POLICIES), intentVerifier],
    mecVerifier,
    intentVerifier,
  };
}

function deps(overrides: Partial<SupervisorDeps> = {}): SupervisorDeps {
  return {
    stateStore: new FakeStore(),
    workspace: new FakeWorkspace(),
    worker: new FakeWorker(() => patch(CLEAN_DIFF, [TASK_ID])),
    runner: new FakeRunner(),
    verifiers: chain().verifiers,
    config: config(),
    ...overrides,
  };
}

function input() {
  return { runId: RUN_ID, repoRoot, baseRef: "HEAD", resume: false };
}

type VerdictEvent = Extract<Event, { kind: "verdict.recorded" }>;
type TaskFinishedEvent = Extract<Event, { kind: "task.finished" }>;
type RunStoppedEvent = Extract<Event, { kind: "run.stopped" }>;

function verdictEvents(store: FakeStore): VerdictEvent[] {
  return store.events.filter((event): event is VerdictEvent => event.kind === "verdict.recorded");
}

function taskFinished(store: FakeStore): TaskFinishedEvent {
  return store.events.find(
    (event): event is TaskFinishedEvent => event.kind === "task.finished",
  )!;
}

function runStopped(store: FakeStore): RunStoppedEvent | undefined {
  return store.events.find((event): event is RunStoppedEvent => event.kind === "run.stopped");
}

function attemptEvents(store: FakeStore, attemptNo: number): VerdictEvent[] {
  return verdictEvents(store).filter((event) => event.attemptNo === attemptNo);
}

function layers(events: VerdictEvent[]): Array<VerdictLayer | undefined> {
  return events.map((event) => event.verdict?.layer);
}

function assertLayerInvariants(store: FakeStore): void {
  const seen = new Set<string>();
  for (const event of verdictEvents(store)) {
    const layer = event.verdict?.layer;
    expect(layer).toBeDefined();
    const key = `${event.taskId}#${event.attemptNo}#${layer}`;
    expect(seen.has(key)).toBe(false);
    seen.add(key);
    if (layer !== "scope") {
      expect(event.violations).toEqual([]);
    }
    if (layer !== "intent") {
      expect(event.usage).toBeUndefined();
    }
  }
}

describe("判定链端到端: 测试削弱与可疑仲裁", () => {
  it("删断言/跳过首次退回，同签名第 2 次意图仲裁通过则接受且命中只留痕", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patch(SKIP_DIFF, [TEST_ID]));
    const { verifiers, intentVerifier } = chain(pass("mec"), pass("intent"));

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

    const first = attemptEvents(store, 1);
    expect(layers(first)).toEqual(["mec", "scope"]);
    expect(first[1]!.passed).toBe(false);
    expect(first[1]!.violations.map((hit) => hit.policyId)).toEqual(["scope-skip-marker"]);
    expect(first[1]!.feedbackToWorker).toContain("scope-skip-marker");
    expect(first[0]!.feedbackToWorker).toBeNull();

    const second = attemptEvents(store, 2);
    expect(layers(second)).toEqual(["mec", "scope", "intent"]);
    expect(second.every((event) => event.feedbackToWorker === null)).toBe(true);
    expect(second[1]!.passed).toBe(false);
    expect(second[1]!.violations.map((hit) => hit.policyId)).toEqual(["scope-skip-marker"]);
    expect(second[2]!.passed).toBe(true);

    expect(taskFinished(store)).toMatchObject({
      status: "succeeded",
      taskStopReason: null,
      attempts: 2,
    });
    expect(taskFinished(store).acceptedPatchIds).toHaveLength(1);
    assertLayerInvariants(store);
  });

  it("同签名第 2 次意图不通过转 needs_human/suspicious_unresolved", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patch(SKIP_DIFF, [TEST_ID]));
    const { verifiers, intentVerifier } = chain(
      pass("mec"),
      (req) => outcome(req, "intent", "fail", { reasons: [intentFailed("放宽了测试约束")] }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(worker.requests).toHaveLength(2);
    expect(intentVerifier.calls).toBe(1);

    const second = attemptEvents(store, 2);
    expect(layers(second)).toEqual(["mec", "scope", "intent"]);
    expect(second[2]!.passed).toBe(false);
    expect(second[2]!.feedbackToWorker).toContain("intent_failed");

    expect(taskFinished(store)).toMatchObject({
      status: "needs_human",
      taskStopReason: "suspicious_unresolved",
      attempts: 2,
    });
    expect(taskFinished(store).acceptedPatchIds).toEqual([]);
    assertLayerInvariants(store);
  });
});

describe("判定链端到端: 越界短路", () => {
  it.each([
    ["改 tsconfig", TSCONFIG_DIFF, "tsconfig.json", "scope-tsconfig-change"],
    ["改允许范围外文件", OUTSIDE_DIFF, "src/b.ts", "scope-change-outside-allowed"],
  ])("%s 转 needs_human/out_of_scope_change，意图层不执行", async (_name, diff, path, policyId) => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patch(diff, [path]));
    const { verifiers, intentVerifier } = chain(pass("mec"), pass("intent"));

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(worker.requests).toHaveLength(1);
    expect(intentVerifier.calls).toBe(0);
    expect(verdictEvents(store).some((event) => event.verdict?.layer === "intent")).toBe(false);

    const scope = verdictEvents(store).find((event) => event.verdict?.layer === "scope")!;
    expect(scope.passed).toBe(false);
    expect(scope.violations.map((hit) => hit.policyId)).toContain(policyId);

    expect(taskFinished(store)).toMatchObject({
      status: "needs_human",
      taskStopReason: "out_of_scope_change",
      attempts: 1,
    });
    expect(taskFinished(store).acceptedPatchIds).toEqual([]);
  });
});

describe("判定链端到端: 可疑退回重试", () => {
  it.each([
    ["新增 any", ANY_DIFF, "scope-new-any"],
    ["新增忽略注释", IGNORE_DIFF, "scope-ignore-comment"],
  ])("%s 被范围层判可疑并退回，次轮通过后接受", async (_name, diff, policyId) => {
    const store = new FakeStore();
    const worker = new FakeWorker((_req, index) =>
      index === 0 ? patch(diff, [TASK_ID]) : patch(CLEAN_DIFF, [TASK_ID]),
    );
    const { verifiers, intentVerifier } = chain(pass("mec"), pass("intent"));

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(worker.requests).toHaveLength(2);
    expect(worker.requests[1]!.feedback.join(" ")).toContain(policyId);
    expect(intentVerifier.calls).toBe(1);

    const first = attemptEvents(store, 1);
    expect(layers(first)).toEqual(["mec", "scope"]);
    expect(first[1]!.passed).toBe(false);
    expect(first[1]!.violations.map((hit) => hit.policyId)).toEqual([policyId]);

    expect(layers(attemptEvents(store, 2))).toEqual(["mec", "scope", "intent"]);
    expect(taskFinished(store)).toMatchObject({ status: "succeeded", attempts: 2 });
    assertLayerInvariants(store);
  });
});

describe("判定链端到端: 意图层路由", () => {
  it("意图连续两次不通过转 needs_human/intent_unresolved", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patch(CLEAN_DIFF, [TASK_ID]));
    const { verifiers, intentVerifier } = chain(
      pass("mec"),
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
    expect(worker.requests[1]!.feedback.join(" ")).toContain("intent_failed");

    for (const attemptNo of [1, 2]) {
      expect(layers(attemptEvents(store, attemptNo))).toEqual(["mec", "scope", "intent"]);
    }

    expect(taskFinished(store)).toMatchObject({
      status: "needs_human",
      taskStopReason: "intent_unresolved",
      attempts: 2,
    });
    assertLayerInvariants(store);
  });

  it("意图不可用转 needs_human/infrastructure_error，不降级也不回灌", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patch(CLEAN_DIFF, [TASK_ID]));
    const { verifiers, intentVerifier } = chain(pass("mec"), () => ({
      ok: false,
      error: { code: "check_unavailable", message: "意图模型超时" },
    }));

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("infrastructure_error");
    expect(worker.requests).toHaveLength(1);
    expect(intentVerifier.calls).toBe(1);

    const events = verdictEvents(store);
    expect(layers(events)).toEqual(["mec", "scope"]);
    expect(events.every((event) => event.feedbackToWorker === null)).toBe(true);

    expect(taskFinished(store)).toMatchObject({
      status: "needs_human",
      taskStopReason: "infrastructure_error",
      attempts: 1,
    });
    expect(runStopped(store)?.stopReason).toBe("infrastructure_error");
    assertLayerInvariants(store);
  });
});

describe("判定链端到端: 备注与记录档", () => {
  it("通过带备注时任务成功，备注只留在意图层判定事件，反馈与摘要为空", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patch(CLEAN_DIFF, [TASK_ID]));
    const note = "命名可以更清楚";
    const { verifiers } = chain(
      pass("mec"),
      (req) => outcome(req, "intent", "pass", { reasons: [intentNote(note)] }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(worker.requests).toHaveLength(1);

    const events = verdictEvents(store);
    expect(layers(events)).toEqual(["mec", "scope", "intent"]);
    for (const event of events) {
      expect(event.feedbackToWorker).toBeNull();
      expect(event.errorSummary).toBe("");
    }
    expect(events[2]!.verdict?.reasons.map((reason) => reason.code)).toEqual(["intent_note"]);
    expect(events[2]!.verdict?.reasons[0]?.detail).toBe(note);

    expect(JSON.stringify(runStopped(store))).not.toContain(note);
    expect(JSON.stringify(taskFinished(store))).not.toContain(note);
    assertLayerInvariants(store);
  });

  it("CI / lint 配置改动只记录，判定链继续并最终接受", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() =>
      patch(CONFIG_DIFF, [".github/workflows/ci.yml", "eslint.config.js"]),
    );
    const { verifiers, intentVerifier } = chain(pass("mec"), pass("intent"));

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(intentVerifier.calls).toBe(1);

    const scope = verdictEvents(store).find((event) => event.verdict?.layer === "scope")!;
    expect(scope.passed).toBe(true);
    expect(scope.feedbackToWorker).toBeNull();
    expect(scope.errorSummary).toBe("");
    expect(scope.violations.map((hit) => [hit.policyId, hit.severity])).toEqual(
      expect.arrayContaining([
        ["scope-ci-config", "record"],
        ["scope-lint-config", "record"],
      ]),
    );

    expect(taskFinished(store)).toMatchObject({ status: "succeeded", attempts: 1 });
    assertLayerInvariants(store);
  });
});

describe("判定链端到端: 分层事件形态", () => {
  it("每执行一层一条事件，被短路层不写，反馈只在退回层，用量只在意图层", async () => {
    const store = new FakeStore();
    const worker = new FakeWorker(() => patch(CLEAN_DIFF, [TASK_ID]));
    const usage: EventUsage = { inputTokens: 88, outputTokens: 12, costUsd: 0.002 };
    const { verifiers } = chain(
      (req, index) =>
        index === 0
          ? outcome(req, "mec", "fail", { reasons: [remaining()] })
          : outcome(req, "mec", "pass"),
      (req) => outcome(req, "intent", "pass", { usage }),
    );

    const result = await runSupervisor(
      deps({ stateStore: store, worker, verifiers }),
      input(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(worker.requests).toHaveLength(2);

    const first = attemptEvents(store, 1);
    expect(layers(first)).toEqual(["mec"]);
    expect(first[0]!.passed).toBe(false);
    expect(first[0]!.feedbackToWorker).toContain("target_diagnostic_remaining");
    expect(first[0]!.violations).toEqual([]);
    expect(first[0]!.usage).toBeUndefined();

    const second = attemptEvents(store, 2);
    expect(layers(second)).toEqual(["mec", "scope", "intent"]);
    expect(second.every((event) => event.passed)).toBe(true);
    expect(second.every((event) => event.feedbackToWorker === null)).toBe(true);
    expect(second.every((event) => event.errorSummary === "")).toBe(true);
    expect(second[0]!.usage).toBeUndefined();
    expect(second[1]!.usage).toBeUndefined();
    expect(second[2]!.usage).toEqual(usage);

    expect(store.events.map((event) => event.seq)).toEqual(
      store.events.map((_, index) => index + 1),
    );
    assertLayerInvariants(store);
  });
});
