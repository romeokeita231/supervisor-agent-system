import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BatchRecord, BatchRunRecord } from "./batch";
import type { EvalDeps } from "./deps";
import { FakeEvalRunner, FakeWorker, FakeWorkspace, verifierChain } from "./fakes";
import { parseGold, preFingerprint, type Gold, type PrelabelVerdict } from "./gold";
import { aggregateBatch, conclusionOf, type AggregateInput } from "./aggregate";
import { parseManifest, type Manifest } from "./manifest";

const COMMIT = "a".repeat(40);
const RUN_ID = "run-1";
const NOW = new Date("2026-12-17T10:00:00.000Z");

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface TaskSpec {
  file: string;
  status: "succeeded" | "failed" | "needs_human" | "pending";
  stopReason?: string | null;
  attempts: number;
  tokens?: number;
  estimated?: boolean;
  acceptedPatchIds?: string[];
}

function manifestOf(files: string[]): Manifest {
  const parsed = parseManifest(
    JSON.stringify({
      schemaVersion: 1,
      projects: [
        {
          projectId: "p1",
          repoUrl: "https://github.com/example/p1",
          commit: COMMIT,
          command: "npx tsc --noEmit",
          cwd: ".",
          setup: [],
          samples: files.map((file) => ({
            file,
            targetDiagnostics: [{ line: 1, column: 1, code: "TS2322", message: "错误" }],
          })),
        },
      ],
    }),
  );
  if (!parsed.ok) throw new Error(parsed.error.messages.join("\n"));
  return parsed.value;
}

function goldOf(entries: Array<{ file: string; pre: PrelabelVerdict; post?: "correct" | "false_accept" }>): Gold {
  const parsed = parseGold(
    JSON.stringify({
      schemaVersion: 1,
      samples: entries.map((entry) => ({
        projectId: "p1",
        commit: COMMIT,
        file: entry.file,
        pre: {
          verdict: entry.pre,
          note: "",
          at: "2026-12-01T00:00:00.000Z",
          by: "eval",
        },
        ...(entry.post === undefined
          ? {}
          : {
              post: {
                verdict: entry.post,
                note: "",
                at: "2026-12-02T00:00:00.000Z",
                by: "reviewer",
              },
            }),
      })),
    }),
    manifestOf(entries.map((entry) => entry.file)),
  );
  if (!parsed.ok) throw new Error(parsed.error.messages.join("\n"));
  return parsed.value;
}

async function writeRunArtifacts(
  evalRoot: string,
  tasks: TaskSpec[],
  options: { budgetUsed?: number } = {},
): Promise<{ record: BatchRecord; run: BatchRunRecord }> {
  const runsRoot = join(evalRoot, "repos", "p1", ".supervisor", "runs", RUN_ID);
  await mkdir(runsRoot, { recursive: true });

  const taskOrder = tasks.map((task) => task.file);
  const snapshotTasks: Record<string, unknown> = {};
  for (const task of tasks) {
    snapshotTasks[task.file] = {
      id: task.file,
      plan: {
        taskId: task.file,
        files: [task.file],
        targetDiagnostics: [{ file: task.file, line: 1, column: 1, code: "TS2322", message: "错误" }],
      },
      status: task.status,
      attemptCount: task.attempts,
      consecutiveSameErrorCount: 0,
      lastErrorSignature: null,
      acceptedPatchIds: task.acceptedPatchIds ?? [],
      taskStopReason: task.stopReason ?? null,
      feedback: [],
    };
  }

  const used = tasks.reduce((total, task) => total + (task.tokens ?? 0), 0);
  const counts = { succeeded: 0, failed: 0, needsHuman: 0, pending: 0 };
  for (const task of tasks) {
    if (task.status === "succeeded") counts.succeeded += 1;
    else if (task.status === "failed") counts.failed += 1;
    else if (task.status === "needs_human") counts.needsHuman += 1;
    else counts.pending += 1;
  }

  await writeFile(
    join(runsRoot, "state.json"),
    JSON.stringify({
      runId: RUN_ID,
      status: "failed",
      autonomy: "L3",
      repoRoot: join(evalRoot, "repos", "p1"),
      command: { command: "npx", args: ["tsc", "--noEmit"], cwd: join(evalRoot, "repos", "p1") },
      baseline: { diagnostics: [], errorCodes: [] },
      taskOrder,
      tasks: snapshotTasks,
      currentTaskId: null,
      totalAttempts: tasks.reduce((total, task) => total + task.attempts, 0),
      stopReason: "queue_empty",
      budget: { limit: 1_000, usedTokens: options.budgetUsed ?? used, estimated: true },
      startedAt: NOW.toISOString(),
      finishedAt: NOW.toISOString(),
      lastSeq: 99,
    }),
    "utf8",
  );

  const events: unknown[] = [{ seq: 1, runId: RUN_ID, at: NOW.toISOString(), kind: "run.started" }];
  let cumulative = 0;
  for (const task of tasks) {
    events.push({
      seq: 2,
      runId: RUN_ID,
      at: NOW.toISOString(),
      kind: "task.started",
      taskId: task.file,
      attemptNo: task.attempts,
      files: [task.file],
      targetErrorCount: 1,
    });
    if (task.tokens !== undefined) {
      cumulative += task.tokens;
      events.push({
        seq: 3,
        runId: RUN_ID,
        at: NOW.toISOString(),
        kind: "budget.recorded",
        taskId: task.file,
        attemptNo: 1,
        source: "worker",
        inputTokens: task.tokens,
        outputTokens: 0,
        estimated: task.estimated ?? false,
        usedTokens: cumulative,
      });
    }
    if (task.status !== "pending") {
      events.push({
        seq: 4,
        runId: RUN_ID,
        at: NOW.toISOString(),
        kind: "task.finished",
        taskId: task.file,
        status: task.status,
        attempts: task.attempts,
        taskStopReason: task.stopReason ?? null,
        acceptedPatchIds: task.acceptedPatchIds ?? [],
      });
    }
  }
  events.push({
    seq: 5,
    runId: RUN_ID,
    at: NOW.toISOString(),
    kind: "run.stopped",
    status: "failed",
    stopReason: "queue_empty",
    counts,
    totalAttempts: 1,
    finalCheck: { ran: true, ok: false, errorCount: 1 },
    acceptedPatchIds: [],
    artifact: null,
    budget: { limit: 1_000, used: cumulative, estimated: true },
  });
  await writeFile(
    join(runsRoot, "events.jsonl"),
    `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
    "utf8",
  );

  const run: BatchRunRecord = {
    runId: RUN_ID,
    startedAt: NOW.toISOString(),
    finishedAt: NOW.toISOString(),
    status: "failed",
    stopReason: "queue_empty",
    counts,
    outcome: "completed",
    cloneRoot: "repos/p1",
    runsRoot: "repos/p1/.supervisor/runs",
    eventsPath: `repos/p1/.supervisor/runs/${RUN_ID}/events.jsonl`,
    snapshotPath: `repos/p1/.supervisor/runs/${RUN_ID}/state.json`,
  };
  const record: BatchRecord = {
    schemaVersion: 1,
    batchId: "batch-1",
    createdAt: NOW.toISOString(),
    repoCommit: "f".repeat(40),
    manifest: { path: "manifest.json", sha256: "sha256:x" },
    gold: { path: "gold.json", sha256: "sha256:y" },
    only: [],
    samples: [],
    projects: [{ projectId: "p1", commit: COMMIT, runs: [run] }],
  };
  return { record, run };
}

function deps(evalRoot: string, options: { failCommitLookup?: boolean } = {}): EvalDeps {
  return {
    now: () => NOW,
    evalRoot,
    repoCommit: async () => ({ ok: true, value: "f".repeat(40) }),
    lookupCommits: async ({ patchIds }) => {
      if (options.failCommitLookup === true) {
        return { ok: false, error: { message: "找不到提交" } };
      }
      return {
        ok: true,
        value: new Map(patchIds.map((patchId) => [patchId, `commit-${patchId.slice(0, 6)}`])),
      };
    },
    runner: new FakeEvalRunner(),
    workspace: new FakeWorkspace(),
    worker: new FakeWorker(),
    verifiers: verifierChain(),
    newRunId: () => RUN_ID,
  };
}

async function evalRootDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "eval-aggregate-"));
  dirs.push(dir);
  return dir;
}

function withPreHashes(record: BatchRecord, gold: Gold): BatchRecord {
  return {
    ...record,
    samples: gold.samples.map((sample) => ({
      projectId: sample.projectId,
      commit: sample.commit,
      file: sample.file,
      preSha256: preFingerprint(sample.pre),
    })),
  };
}

const TASKS: TaskSpec[] = [
  {
    file: "src/a.ts",
    status: "succeeded",
    attempts: 1,
    tokens: 100,
    acceptedPatchIds: ["sha256:aaa"],
  },
  { file: "src/b.ts", status: "failed", stopReason: "same_error_twice", attempts: 2, tokens: 50 },
  {
    file: "src/c.ts",
    status: "needs_human",
    stopReason: "out_of_scope_change",
    attempts: 1,
  },
  {
    file: "src/d.ts",
    status: "needs_human",
    stopReason: "budget_exhausted",
    attempts: 1,
    tokens: 200,
    estimated: true,
  },
  { file: "src/e.ts", status: "pending", attempts: 0 },
];

const GOLD = goldOf([
  { file: "src/a.ts", pre: "accept", post: "false_accept" },
  { file: "src/b.ts", pre: "accept" },
  { file: "src/c.ts", pre: "reject" },
  { file: "src/d.ts", pre: "reject" },
  { file: "src/e.ts", pre: "accept" },
  { file: "src/f.ts", pre: "uncertain" },
]);

function manifest(): Manifest {
  return manifestOf(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"]);
}

function input(record: BatchRecord, gold: Gold = GOLD): AggregateInput {
  return { manifest: manifest(), gold, record: withPreHashes(record, gold) };
}

describe("aggregate: 结论映射", () => {
  it("覆盖成功、两种失败、四类需人介入与三类未完成", () => {
    expect(conclusionOf("succeeded", null)).toEqual({ conclusion: "accept", reason: null });
    expect(conclusionOf("failed", "max_attempts").conclusion).toBe("reject");
    expect(conclusionOf("failed", "same_error_twice").conclusion).toBe("reject");
    for (const reason of [
      "out_of_scope_change",
      "suspicious_unresolved",
      "intent_unresolved",
      "worker_blocked",
    ] as const) {
      expect(conclusionOf("needs_human", reason).conclusion).toBe("needs_human");
    }
    expect(conclusionOf("needs_human", "infrastructure_error").conclusion).toBe("incomplete");
    expect(conclusionOf("needs_human", "budget_exhausted").conclusion).toBe("incomplete");
    expect(conclusionOf("pending", null).conclusion).toBe("incomplete");
    expect(conclusionOf("running", null).conclusion).toBe("incomplete");
  });
});

describe("aggregate: 指标口径", () => {
  it("四档结论、三套分母、花费与提交反查符合 ADR 0010", async () => {
    const evalRoot = await evalRootDir();
    const { record } = await writeRunArtifacts(evalRoot, TASKS);

    const result = await aggregateBatch(deps(evalRoot), input(record));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const metrics = result.value.metrics;

    expect(metrics.samples).toBe(6);
    expect(metrics.accepted).toBe(1);
    expect(metrics.rejected).toBe(1);
    expect(metrics.needsHuman).toBe(1);
    expect(metrics.incomplete).toBe(2);
    expect(metrics.uncertain).toBe(1);
    expect(metrics.validSamples).toBe(3);

    expect(metrics.successRate).toEqual({ numerator: 1, denominator: 3, value: 1 / 3 });
    expect(metrics.falseRejectRate).toEqual({ numerator: 1, denominator: 2, value: 1 / 2 });
    expect(metrics.falseAcceptRate).toEqual({ numerator: 1, denominator: 1, value: 1 });
    expect(metrics.reviewCoverage).toEqual({
      reviewed: 1,
      accepted: 1,
      value: 1,
      noAcceptSamples: false,
    });
    expect(metrics.review).toEqual({ accepted: 1, reviewed: 1, pending: 0 });

    expect(metrics.tokens.total).toBe(350);
    expect(metrics.tokens.average).toBe(50);
    expect(metrics.tokens.samplesWithUsage).toBe(3);
    expect(metrics.tokens.estimatedSamples).toBe(1);
    expect(metrics.tokens.estimatedRatio).toBeCloseTo(1 / 3);

    const accepted = result.value.samples.find((sample) => sample.file === "src/a.ts")!;
    expect(accepted.acceptedCommit).toBe("commit-sha256");
    expect(accepted.attempts).toBe(1);
    expect(accepted.tokens).toBe(100);

    expect(result.value.corpus).toEqual({
      projects: 1,
      samples: 6,
      validSamples: 3,
      targetErrors: 6,
    });
    expect(result.value.projects[0]!.projectId).toBe("p1");
    expect(result.value.infrastructure).toEqual([]);
  });

  it("不确定样本与未完成样本不进任何比率分母，未完成花费仍计入总花费", async () => {
    const evalRoot = await evalRootDir();
    const { record } = await writeRunArtifacts(evalRoot, TASKS);

    const result = await aggregateBatch(deps(evalRoot), input(record));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.metrics.validSamples).toBe(3);
    expect(result.value.metrics.tokens.total).toBe(350);
    expect(result.value.metrics.tokens.average).toBe(50);
  });

  it("无接受样本时复核覆盖率记为 100% 并注明", async () => {
    const evalRoot = await evalRootDir();
    const { record } = await writeRunArtifacts(evalRoot, [
      { file: "src/a.ts", status: "failed", stopReason: "max_attempts", attempts: 3 },
    ]);
    const gold = goldOf([{ file: "src/a.ts", pre: "accept" }]);

    const result = await aggregateBatch(deps(evalRoot), {
      manifest: manifestOf(["src/a.ts"]),
      gold,
      record: withPreHashes(record, gold),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.metrics.reviewCoverage).toEqual({
      reviewed: 0,
      accepted: 0,
      value: 1,
      noAcceptSamples: true,
    });
  });
});

describe("aggregate: 总账与金标准校验", () => {
  it("快照预算合计与事件流水不一致时聚合失败", async () => {
    const evalRoot = await evalRootDir();
    const { record } = await writeRunArtifacts(evalRoot, TASKS, { budgetUsed: 999 });

    const result = await aggregateBatch(deps(evalRoot), input(record));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("inconsistent");
    expect(result.error.message).toContain("预算合计");
  });

  it("已终结任务缺少 task.finished 时聚合失败", async () => {
    const evalRoot = await evalRootDir();
    const { record } = await writeRunArtifacts(evalRoot, TASKS);
    const eventsPath = join(evalRoot, recordPath(record));
    const text = await readFile(eventsPath, "utf8");
    await writeFile(
      eventsPath,
      text
        .split(/\r?\n/)
        .filter((line) => !line.includes('"taskId":"src/a.ts","status"'))
        .join("\n"),
      "utf8",
    );

    const result = await aggregateBatch(deps(evalRoot), input(record));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("inconsistent");
  });

  it("复核写在非接受样本上时整批报错", async () => {
    const evalRoot = await evalRootDir();
    const { record } = await writeRunArtifacts(evalRoot, TASKS);
    const gold = goldOf([
      { file: "src/a.ts", pre: "accept", post: "correct" },
      { file: "src/b.ts", pre: "accept", post: "correct" },
      { file: "src/c.ts", pre: "reject" },
      { file: "src/d.ts", pre: "reject" },
      { file: "src/e.ts", pre: "accept" },
      { file: "src/f.ts", pre: "uncertain" },
    ]);

    const result = await aggregateBatch(deps(evalRoot), input(record, gold));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("gold_violation");
    expect(result.error.message).toContain("非接受样本");
  });

  it("预标指纹与批次记录不一致时整批报错", async () => {
    const evalRoot = await evalRootDir();
    const { record } = await writeRunArtifacts(evalRoot, TASKS);
    const tampered: BatchRecord = {
      ...record,
      samples: record.samples.map((sample) =>
        sample.file === "src/b.ts" ? { ...sample, preSha256: "sha256:changed" } : sample,
      ),
    };

    const result = await aggregateBatch(
      deps(evalRoot),
      { manifest: manifest(), gold: GOLD, record: { ...record, samples: tampered.samples } },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("gold_violation");
    expect(result.error.message).toContain("预标");
  });

  it("接受补丁反查不到提交时聚合失败", async () => {
    const evalRoot = await evalRootDir();
    const { record } = await writeRunArtifacts(evalRoot, TASKS);

    const result = await aggregateBatch(
      deps(evalRoot, { failCommitLookup: true }),
      input(record),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("commit_lookup_failed");
  });
});

function recordPath(record: BatchRecord): string {
  return record.projects[0]!.runs[0]!.eventsPath;
}
