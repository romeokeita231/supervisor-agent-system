import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandSpec } from "../contracts/diagnostic";
import type { Event, EventUsage } from "../contracts/event";
import type { Patch } from "../contracts/patch";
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
import type { Verdict, VerdictLayer, VerifierOutcome } from "../contracts/verdict";
import { main, runCommand } from "../cli";
import type { Verifier, VerifierError, VerifyRequest } from "./verifier-mech";
import { runSupervisor, type SupervisorDeps } from "./supervisor";

const require = createRequire(import.meta.url);
const tscBin = require.resolve("typescript/bin/tsc");

const QUOTE = (value: string): string => `"${value}"`;

const TSC_COMMAND = `${QUOTE(process.execPath)} ${QUOTE(tscBin)} --noEmit`;

const created: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}

let stdout: string;
let stderr: string;

beforeEach(() => {
  stdout = "";
  stderr = "";
  vi.stubEnv("SUPERVISOR_INTENT_BASE_URL", "https://intent.example.com/v1");
  vi.stubEnv("SUPERVISOR_INTENT_API_KEY", "intent-key");
  vi.stubEnv("SUPERVISOR_INTENT_MODEL", "intent-model");
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const BROKEN_FILES: Record<string, string> = {
  "broken.ts": 'export const a: number = "not a number";\n',
  "broken-a.ts": 'export const a: number = "not a number";\n',
  "broken-b.ts": 'export const b: number = "also not a number";\n',
};

async function createRepo(files: string[]): Promise<string> {
  const root = await tempDir("supervisor-budget-e2e-");
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Supervisor Budget E2E"]);
  git(root, ["config", "user.email", "budget-e2e@example.com"]);
  git(root, ["config", "core.autocrlf", "false"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ["*.ts"],
      },
      null,
      2,
    ),
    "utf8",
  );
  for (const file of files) {
    await writeFile(join(root, file), BROKEN_FILES[file]!, "utf8");
  }
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "initial"]);
  return root;
}

const FIX_DIFF = [
  "diff --git a/broken.ts b/broken.ts",
  "--- a/broken.ts",
  "+++ b/broken.ts",
  "@@ -1 +1 @@",
  '-export const a: number = "not a number";',
  "+export const a: number = 42;",
  "",
].join("\n");

const FIX_A = [
  "diff --git a/broken-a.ts b/broken-a.ts",
  "--- a/broken-a.ts",
  "+++ b/broken-a.ts",
  "@@ -1 +1 @@",
  '-export const a: number = "not a number";',
  "+export const a: number = 42;",
  "",
].join("\n");

interface PlanEntry {
  taskId: string;
  attemptNo: number;
  response: Record<string, unknown>;
}

async function writePlan(entries: PlanEntry[]): Promise<string> {
  const dir = await tempDir("supervisor-budget-plan-");
  const path = join(dir, "plan.json");
  await writeFile(path, JSON.stringify({ responses: entries }), "utf8");
  return path;
}

type LoggedEvent = Record<string, unknown>;

async function readEvents(root: string): Promise<LoggedEvent[]> {
  const raw = await readFile(join(root, ".supervisor", "events.jsonl"), "utf8");
  return raw
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as LoggedEvent);
}

async function eventLog(root: string): Promise<string | null> {
  try {
    return await readFile(join(root, ".supervisor", "events.jsonl"), "utf8");
  } catch {
    return null;
  }
}

function budgetEvents(events: LoggedEvent[]): LoggedEvent[] {
  return events.filter((event) => event.kind === "budget.recorded");
}

function verifier(layer: VerdictLayer, usage?: EventUsage): Verifier {
  return {
    layer,
    async verify(req: VerifyRequest): Promise<Result<VerifierOutcome, VerifierError>> {
      const verdict: Verdict = {
        layer,
        outcome: "pass",
        taskId: req.taskId,
        attemptNo: req.attemptNo,
        patchId: req.patch.patchId,
        reasons: [],
        evidenceRefs: [],
        at: "2026-01-01T00:00:00.000Z",
      };
      return {
        ok: true,
        value: { verdict, violations: [], ...(usage === undefined ? {} : { usage }) },
      };
    },
  };
}

function passingChain(intentUsage?: EventUsage): Verifier[] {
  return [verifier("mec"), verifier("scope"), verifier("intent", intentUsage)];
}

async function runScripted(
  root: string,
  planPath: string,
  options: { budgetTokens?: number; intentUsage?: EventUsage } = {},
): Promise<number> {
  const args = [
    "--repo",
    root,
    "--command",
    TSC_COMMAND,
    "--base-ref",
    "HEAD",
    "--worker",
    "scripted",
    "--plan",
    planPath,
  ];
  if (options.budgetTokens !== undefined) {
    args.push("--budget-tokens", String(options.budgetTokens));
  }
  return runCommand(args, { verifiers: passingChain(options.intentUsage) });
}

// ---- 确定性假端口（假判定器 + 假执行方 + 假工作区），供优先级与快照断言使用 ----

const FAKE_RUN_ID = "run-budget";
const FAKE_TASK_ID = "src/a.ts";

function commandSpec(root: string): CommandSpec {
  return { command: "npx", args: ["tsc", "--noEmit"], cwd: root };
}

function fakeState(root: string): RunState {
  return {
    runId: FAKE_RUN_ID,
    status: "running",
    autonomy: "L3",
    repoRoot: root,
    command: commandSpec(root),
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
  current: RunState;
  readonly events: Event[] = [];

  constructor(root: string) {
    this.current = fakeState(root);
  }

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
    private readonly root: string,
    private readonly files: string[],
  ) {}

  async run(spec: CommandSpec): Promise<Result<CommandResult, CommandError>> {
    if (spec.cwd !== this.root) {
      return { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } };
    }
    const stdout = this.files
      .map(
        (file, index) =>
          `${file}(1,${10 + index}): error TS2322: Type 'string' is not assignable to type 'number'.`,
      )
      .join("\n");
    return { ok: true, value: { exitCode: 1, stdout: `${stdout}\n`, stderr: "" } };
  }
}

class FakeWorkspace implements WorkspacePort {
  readonly handle: WorkspaceHandle;
  acceptCalls = 0;
  produceCalls = 0;

  constructor(root: string) {
    this.handle = { worktreeRoot: join(root, "worktree"), branch: `supervisor/${FAKE_RUN_ID}` };
  }

  async open(): Promise<Result<WorkspaceHandle, never>> {
    return { ok: true, value: this.handle };
  }

  async resetToAccepted(): Promise<Result<void, never>> {
    return { ok: true, value: undefined };
  }

  async applyPatch(_handle: WorkspaceHandle, _patch: Patch): Promise<Result<void, never>> {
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
    return { ok: true, value: undefined };
  }
}

class FakeWorker implements WorkerPort {
  readonly requests: WorkerRequest[] = [];

  constructor(private readonly respond: (req: WorkerRequest) => WorkerResponse) {}

  async propose(req: WorkerRequest): Promise<Result<WorkerResponse, never>> {
    this.requests.push(req);
    return { ok: true, value: this.respond(req) };
  }
}

function patchFor(taskId: string, usage?: EventUsage): WorkerResponse {
  const diff = [
    `diff --git a/${taskId} b/${taskId}`,
    `--- a/${taskId}`,
    `+++ b/${taskId}`,
    "@@ -1 +1 @@",
    '-export const a: number = "bad";',
    "+export const a: number = 1;",
    "",
  ].join("\n");
  return { kind: "patch", diff, changedFiles: [taskId], ...(usage === undefined ? {} : { usage }) };
}

interface FakeDepsOptions {
  root: string;
  store: FakeStore;
  worker: FakeWorker;
  verifiers: Verifier[];
  files: string[];
  budgetTokens?: number | null;
}

function fakeDeps(options: FakeDepsOptions): SupervisorDeps {
  return {
    stateStore: options.store,
    workspace: new FakeWorkspace(options.root),
    worker: options.worker,
    runner: new FakeRunner(options.root, options.files),
    verifiers: options.verifiers,
    config: {
      autonomy: "L3",
      command: commandSpec(options.root),
      maxAttemptsPerTask: 3,
      maxConsecutiveSameError: 2,
      budgetTokens: options.budgetTokens,
    },
  };
}

function fakeInput(root: string) {
  return { runId: FAKE_RUN_ID, repoRoot: root, baseRef: "HEAD", resume: false };
}

type TaskFinishedEvent = Extract<Event, { kind: "task.finished" }>;
type RunStoppedEvent = Extract<Event, { kind: "run.stopped" }>;
type BudgetRecordedEvent = Extract<Event, { kind: "budget.recorded" }>;

function storeBudgetEvents(events: Event[]): BudgetRecordedEvent[] {
  return events.filter(
    (event): event is BudgetRecordedEvent => event.kind === "budget.recorded",
  );
}

function taskFinished(store: FakeStore, taskId?: string): TaskFinishedEvent | undefined {
  return store.events.find(
    (event): event is TaskFinishedEvent =>
      event.kind === "task.finished" && (taskId === undefined || event.taskId === taskId),
  );
}

function runStopped(store: FakeStore): RunStoppedEvent | undefined {
  return store.events.find((event): event is RunStoppedEvent => event.kind === "run.stopped");
}

describe("预算端到端: 预算内完成", () => {
  it(
    "执行方与意图方各一条预算事件，累计单调递增，终态与 M2 一致",
    async () => {
      const root = await createRepo(["broken.ts"]);
      const planPath = await writePlan([
        {
          taskId: "broken.ts",
          attemptNo: 1,
          response: {
            kind: "patch",
            diff: FIX_DIFF,
            changedFiles: ["broken.ts"],
            usage: { inputTokens: 100, outputTokens: 20 },
          },
        },
      ]);

      const code = await runScripted(root, planPath, {
        budgetTokens: 10_000,
        intentUsage: { inputTokens: 30, outputTokens: 6 },
      });

      expect(code).toBe(0);
      expect(stderr).toBe("");

      const events = await readEvents(root);
      const budgets = budgetEvents(events);
      expect(budgets.map((event) => event.source)).toEqual(["worker", "intent"]);
      expect(budgets.map((event) => event.usedTokens)).toEqual([120, 156]);
      for (let index = 1; index < budgets.length; index += 1) {
        expect(Number(budgets[index]!.usedTokens)).toBeGreaterThan(
          Number(budgets[index - 1]!.usedTokens),
        );
      }

      const kinds = events.map((event) => event.kind);
      expect(kinds.indexOf("budget.recorded")).toBeLessThan(kinds.indexOf("verdict.recorded"));
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));

      expect(events.at(-1)).toMatchObject({
        kind: "run.stopped",
        status: "succeeded",
        stopReason: "queue_empty",
        finalCheck: { ran: true, ok: true, errorCount: 0 },
        budget: { limit: 10_000, used: 156, estimated: false },
      });

      const finished = events.find((event) => event.kind === "task.finished");
      expect(finished).toMatchObject({ status: "succeeded", taskStopReason: null });
      expect(finished?.acceptedPatchIds).toHaveLength(1);
      expect(stdout).toContain("已用 156 token");
    },
    120_000,
  );
});

describe("预算端到端: 超限干净停机", () => {
  it("多任务超限：当前任务 needs_human/预算耗尽，剩余任务 pending，终检与产物照常，快照与累计一致", async () => {
    const root = await tempDir("supervisor-budget-fake-");
    const store = new FakeStore(root);
    const worker = new FakeWorker(() =>
      patchFor(FAKE_TASK_ID, { inputTokens: 100, outputTokens: 20 }),
    );

    const result = await runSupervisor(
      fakeDeps({
        root,
        store,
        worker,
        verifiers: passingChain(),
        files: ["src/a.ts", "src/b.ts", "src/c.ts"],
        budgetTokens: 50,
      }),
      fakeInput(root),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("budget_exhausted");
    expect(result.value.counts).toEqual({ succeeded: 0, failed: 0, needsHuman: 1, pending: 2 });
    expect(result.value.artifact).not.toBeNull();

    expect(worker.requests.map((req) => req.taskId)).toEqual([FAKE_TASK_ID]);
    expect(store.current.tasks["src/b.ts"]!.status).toBe("pending");
    expect(store.current.tasks["src/c.ts"]!.status).toBe("pending");

    expect(taskFinished(store)).toMatchObject({
      taskId: FAKE_TASK_ID,
      status: "needs_human",
      taskStopReason: "budget_exhausted",
      attempts: 1,
    });
    expect(taskFinished(store)!.acceptedPatchIds).toHaveLength(1);

    const stopped = runStopped(store)!;
    expect(stopped.finalCheck).toEqual({ ran: true, ok: true, errorCount: 0 });
    const budgets = storeBudgetEvents(store.events);
    expect(budgets.at(-1)?.usedTokens).toBe(120);
    expect(stopped.budget).toEqual({ limit: 50, used: 120, estimated: false });
    expect(store.current.budget).toEqual({ limit: 50, usedTokens: 120, estimated: false });
    expect(store.current.stopReason).toBe("budget_exhausted");
  });

  it(
    "真实仓库多任务超限：产物分支保留已验收补丁、剩余任务 pending、终检照常执行",
    async () => {
      const root = await createRepo(["broken-a.ts", "broken-b.ts"]);
      const planPath = await writePlan([
        {
          taskId: "broken-a.ts",
          attemptNo: 1,
          response: {
            kind: "patch",
            diff: FIX_A,
            changedFiles: ["broken-a.ts"],
            usage: { inputTokens: 100, outputTokens: 20 },
          },
        },
      ]);

      const code = await runScripted(root, planPath, { budgetTokens: 50 });

      expect(code).toBe(2);

      const events = await readEvents(root);
      const stopped = events.at(-1)!;
      expect(stopped).toMatchObject({
        kind: "run.stopped",
        status: "needs_human",
        stopReason: "budget_exhausted",
        counts: { succeeded: 0, failed: 0, needsHuman: 1, pending: 1 },
        finalCheck: { ran: true, ok: false, errorCount: 1 },
        budget: { limit: 50, used: 120, estimated: false },
      });
      expect(stopped.artifact).not.toBeNull();

      const budgets = budgetEvents(events);
      const recordedTotal = budgets.reduce(
        (sum, event) => sum + Number(event.inputTokens) + Number(event.outputTokens),
        0,
      );
      expect(recordedTotal).toBe(120);
      expect(stopped.budget).toEqual({ limit: 50, used: 120, estimated: false });

      const finished = events.filter((event) => event.kind === "task.finished");
      expect(finished).toHaveLength(1);
      expect(finished[0]).toMatchObject({
        taskId: "broken-a.ts",
        status: "needs_human",
        taskStopReason: "budget_exhausted",
      });
      expect(
        events.some((event) => event.kind === "task.started" && event.taskId === "broken-b.ts"),
      ).toBe(false);

      const branch = `supervisor/${String(events[0]!.runId)}`;
      expect(git(root, ["show", `${branch}:broken-a.ts`])).toContain(
        "export const a: number = 42;",
      );
      expect(git(root, ["show", `${branch}:broken-b.ts`])).toContain('"also not a number"');
    },
    120_000,
  );
});

describe("预算端到端: 超限但判定通过", () => {
  it(
    "补丁先进入已验收清单，并出现在最终产物分支中",
    async () => {
      const root = await createRepo(["broken.ts"]);
      const planPath = await writePlan([
        {
          taskId: "broken.ts",
          attemptNo: 1,
          response: {
            kind: "patch",
            diff: FIX_DIFF,
            changedFiles: ["broken.ts"],
            usage: { inputTokens: 100, outputTokens: 20 },
          },
        },
      ]);

      const code = await runScripted(root, planPath, { budgetTokens: 50 });

      expect(code).toBe(2);

      const events = await readEvents(root);
      const finished = events.find((event) => event.kind === "task.finished")!;
      expect(finished).toMatchObject({
        status: "needs_human",
        taskStopReason: "budget_exhausted",
      });
      const accepted = finished.acceptedPatchIds as string[];
      expect(accepted).toHaveLength(1);

      const stopped = events.at(-1)!;
      expect(stopped).toMatchObject({
        kind: "run.stopped",
        status: "needs_human",
        stopReason: "budget_exhausted",
        finalCheck: { ran: true, ok: true, errorCount: 0 },
        budget: { limit: 50, used: 120, estimated: false },
      });
      expect(stopped.acceptedPatchIds).toEqual(accepted);

      const branch = `supervisor/${String(events[0]!.runId)}`;
      expect(git(root, ["show", `${branch}:broken.ts`])).toContain(
        "export const a: number = 42;",
      );
    },
    120_000,
  );
});

describe("预算端到端: 缺用量估算", () => {
  it(
    "模型回传缺用量时按字符估算，预算仍能触发，stderr 只有一条估算告警",
    async () => {
      const root = await createRepo(["broken.ts"]);
      vi.stubEnv("SUPERVISOR_MODEL_BASE_URL", "https://model.example.com/v1");
      vi.stubEnv("SUPERVISOR_MODEL_API_KEY", "model-key");
      vi.stubEnv("SUPERVISOR_MODEL", "worker-model");
      vi.stubEnv("SUPERVISOR_INTENT_BASE_URL", "https://intent.example.com/v1");
      vi.stubEnv("SUPERVISOR_INTENT_API_KEY", "intent-key");
      vi.stubEnv("SUPERVISOR_INTENT_MODEL", "intent-model");
      vi.stubGlobal("fetch", async (_url: string, init?: { body?: unknown }) => {
        const body =
          typeof init?.body === "string" ? (JSON.parse(init.body) as { model?: string }) : {};
        const content = body.model === "worker-model" ? FIX_DIFF : "通过";
        return {
          status: 200,
          text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
        };
      });

      const code = await main([
        "run",
        "--repo",
        root,
        "--command",
        TSC_COMMAND,
        "--base-ref",
        "HEAD",
        "--worker",
        "model",
        "--budget-tokens",
        "10",
      ]);

      expect(code).toBe(2);

      const events = await readEvents(root);
      const budgets = budgetEvents(events);
      expect(budgets.length).toBeGreaterThanOrEqual(2);
      expect(budgets.map((event) => event.source)).toContain("worker");
      expect(budgets.map((event) => event.source)).toContain("intent");
      expect(budgets.every((event) => event.estimated === true)).toBe(true);
      expect(
        budgets.every(
          (event) => Number(event.inputTokens) > 0 && Number(event.outputTokens) > 0,
        ),
      ).toBe(true);
      for (let index = 1; index < budgets.length; index += 1) {
        expect(Number(budgets[index]!.usedTokens)).toBeGreaterThan(
          Number(budgets[index - 1]!.usedTokens),
        );
      }

      expect(events.at(-1)).toMatchObject({
        kind: "run.stopped",
        status: "needs_human",
        stopReason: "budget_exhausted",
        budget: { limit: 10, used: budgets.at(-1)!.usedTokens, estimated: true },
      });
      expect(stdout).toContain("含估算用量");

      const warnings = stderr
        .trimEnd()
        .split(/\r?\n/)
        .filter((line) => line.includes("估算"));
      expect(warnings).toHaveLength(1);
    },
    120_000,
  );
});

describe("预算端到端: 非法参数与基础设施错误", () => {
  it("--budget-tokens 0 与 abc 在开跑前被拒绝：退出码 2 且不产生事件文件", async () => {
    const repo = await tempDir("supervisor-budget-invalid-");

    for (const value of ["0", "abc"]) {
      stderr = "";
      const code = await runCommand(
        [
          "--repo",
          repo,
          "--command",
          TSC_COMMAND,
          "--worker",
          "scripted",
          "--budget-tokens",
          value,
        ],
        { verifiers: passingChain() },
      );

      expect(code).toBe(2);
      expect(stderr).toContain("预算参数错误");
      expect(await eventLog(repo)).toBeNull();
    }
  });

  it("意图判定器报错：对应模型调用不产生预算事件，停机原因仍为基础设施错误", async () => {
    const root = await tempDir("supervisor-budget-fake-");
    const store = new FakeStore(root);
    const worker = new FakeWorker(() =>
      patchFor(FAKE_TASK_ID, { inputTokens: 100, outputTokens: 20 }),
    );
    const failingIntent: Verifier = {
      layer: "intent",
      async verify() {
        return { ok: false, error: { code: "check_unavailable", message: "意图模型超时" } };
      },
    };

    const result = await runSupervisor(
      fakeDeps({
        root,
        store,
        worker,
        verifiers: [verifier("mec"), verifier("scope"), failingIntent],
        files: [FAKE_TASK_ID],
        budgetTokens: 50,
      }),
      fakeInput(root),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("needs_human");
    expect(result.value.stopReason).toBe("infrastructure_error");

    const budgets = storeBudgetEvents(store.events);
    expect(budgets.map((event) => event.source)).toEqual(["worker"]);
    expect(budgets[0]?.usedTokens).toBe(120);
    expect(
      store.events.some(
        (event) => event.kind === "verdict.recorded" && event.verdict?.layer === "intent",
      ),
    ).toBe(false);

    expect(taskFinished(store)).toMatchObject({
      status: "needs_human",
      taskStopReason: "infrastructure_error",
    });
    const stopped = runStopped(store)!;
    expect(stopped.stopReason).toBe("infrastructure_error");
    expect(stopped.budget).toEqual({ limit: 50, used: 120, estimated: false });
  });
});

describe("预算端到端: 未配置预算", () => {
  it("照常记账但不设上限，终态与 M2 一致，结束事件快照 limit 为 null", async () => {
    const root = await tempDir("supervisor-budget-fake-");
    const store = new FakeStore(root);
    const worker = new FakeWorker(() =>
      patchFor(FAKE_TASK_ID, { inputTokens: 100, outputTokens: 20 }),
    );

    const result = await runSupervisor(
      fakeDeps({
        root,
        store,
        worker,
        verifiers: passingChain({ inputTokens: 30, outputTokens: 6 }),
        files: [FAKE_TASK_ID],
        budgetTokens: null,
      }),
      fakeInput(root),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("succeeded");
    expect(result.value.stopReason).toBe("queue_empty");

    const budgets = storeBudgetEvents(store.events);
    expect(budgets.map((event) => [event.source, event.usedTokens])).toEqual([
      ["worker", 120],
      ["intent", 156],
    ]);

    const stopped = runStopped(store)!;
    expect(stopped.stopReason).toBe("queue_empty");
    expect(stopped.budget).toEqual({ limit: null, used: 156, estimated: false });
    expect(store.current.budget).toEqual({ limit: null, usedTokens: 156, estimated: false });
    expect(store.current.stopReason).toBe("queue_empty");
  });
});
