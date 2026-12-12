import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventUsage } from "./contracts/event";
import type { VerdictLayer } from "./contracts/verdict";
import type { Verifier, VerifyRequest } from "./control/verifier-mech";
import { main, runCommand } from "./cli";

const require = createRequire(import.meta.url);
const tscBin = require.resolve("typescript/bin/tsc");

const withErrors = fileURLToPath(new URL("../test/fixtures/with-errors", import.meta.url));
const clean = fileURLToPath(new URL("../test/fixtures/clean", import.meta.url));
const missing = fileURLToPath(new URL("../test/fixtures/does-not-exist", import.meta.url));

const tscCommand = `${quote(process.execPath)} ${quote(tscBin)} --noEmit`;

function quote(value: string): string {
  return `"${value}"`;
}

let stdout: string;
let stderr: string;

beforeEach(() => {
  stdout = "";
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("cli baseline scan", () => {
  it(
    "对含类型错误的 fixture 输出诊断总数、文件数与按路径排序的任务清单，退出码 1",
    async () => {
      const code = await main(["--repo", withErrors, "--command", tscCommand]);

      expect(code).toBe(1);
      expect(stdout).toContain("诊断总数: 2");
      expect(stdout).toContain("涉及文件数: 2");
      expect(stdout).toContain("broken-a.ts");
      expect(stdout).toContain("broken-b.ts");
      expect(stdout.indexOf("broken-a.ts")).toBeLessThan(stdout.indexOf("broken-b.ts"));
    },
    60_000,
  );

  it(
    "对无类型错误的 fixture 输出无需处理，退出码 0",
    async () => {
      const code = await main(["--repo", clean, "--command", tscCommand]);

      expect(code).toBe(0);
      expect(stdout).toContain("诊断总数: 0");
      expect(stdout).toContain("无需处理");
    },
    60_000,
  );

  it(
    "命令无法在目标目录运行时报致命错误，退出码 2",
    async () => {
      const code = await main(["--repo", missing, "--command", tscCommand]);

      expect(code).toBe(2);
      expect(stderr).toContain("command_unavailable");
    },
    60_000,
  );
});

describe("cli run: 模型执行方装配", () => {
  it("--worker model 缺少模型环境变量时退出码 2 并提示缺失变量", async () => {
    vi.stubEnv("SUPERVISOR_MODEL_BASE_URL", "");
    vi.stubEnv("SUPERVISOR_MODEL_API_KEY", "");
    vi.stubEnv("SUPERVISOR_MODEL", "");

    const code = await main(["run", "--repo", withErrors, "--worker", "model"]);

    expect(code).toBe(2);
    expect(stderr).toContain("SUPERVISOR_MODEL_BASE_URL");
    expect(stderr).toContain("SUPERVISOR_MODEL_API_KEY");
    expect(stderr).toContain("SUPERVISOR_MODEL");
  });
});

function fakeVerifier(layer: VerdictLayer): Verifier {
  return {
    layer,
    verify: async () => {
      throw new Error("判定链不合法时不应调用判定器");
    },
  };
}

describe("cli run: 开跑前校验", () => {
  it("缺少任一意图配置键时退出码 2 并提示缺失键名", async () => {
    vi.stubEnv("SUPERVISOR_INTENT_BASE_URL", "https://intent.example.com/v1");
    vi.stubEnv("SUPERVISOR_INTENT_API_KEY", "intent-key");
    vi.stubEnv("SUPERVISOR_INTENT_MODEL", "");

    const code = await main(["run", "--worker", "scripted"]);

    expect(code).toBe(2);
    expect(stderr).toContain("SUPERVISOR_INTENT_MODEL");
  });

  it("--worker model 下意图模型名与执行方模型名相同则退出码 2", async () => {
    vi.stubEnv("SUPERVISOR_MODEL_BASE_URL", "https://model.example.com/v1");
    vi.stubEnv("SUPERVISOR_MODEL_API_KEY", "model-key");
    vi.stubEnv("SUPERVISOR_MODEL", "shared-model");
    vi.stubEnv("SUPERVISOR_INTENT_BASE_URL", "https://intent.example.com/v1");
    vi.stubEnv("SUPERVISOR_INTENT_API_KEY", "intent-key");
    vi.stubEnv("SUPERVISOR_INTENT_MODEL", "shared-model");

    const code = await main(["run", "--worker", "model"]);

    expect(code).toBe(2);
    expect(stderr).toContain("SUPERVISOR_INTENT_MODEL");
    expect(stderr).toContain("SUPERVISOR_MODEL");
  });

  it("判定链缺少层时退出码 2", async () => {
    const code = await runCommand(["--worker", "scripted"], {
      verifiers: [fakeVerifier("mec"), fakeVerifier("scope")],
    });

    expect(code).toBe(2);
    expect(stderr).toContain("intent");
  });

  it("判定链层序不合法时退出码 2", async () => {
    const code = await runCommand(["--worker", "scripted"], {
      verifiers: [fakeVerifier("scope"), fakeVerifier("mec"), fakeVerifier("intent")],
    });

    expect(code).toBe(2);
    expect(stderr).toContain("顺序");
  });

  it("判定链层重复时退出码 2，同时报重复与顺序错误", async () => {
    const code = await runCommand(["--worker", "scripted"], {
      verifiers: [fakeVerifier("mec"), fakeVerifier("mec"), fakeVerifier("intent")],
    });

    expect(code).toBe(2);
    expect(stderr).toContain("重复");
    expect(stderr).toContain("顺序");
  });
});

const temps: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function cleanupTemps(): Promise<void> {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

async function readEventLog(root: string): Promise<string | null> {
  try {
    return await readFile(join(root, ".supervisor", "events.jsonl"), "utf8");
  } catch {
    return null;
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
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

async function createBudgetRepo(): Promise<string> {
  const root = await tempDir("supervisor-cli-budget-");
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Supervisor CLI"]);
  git(root, ["config", "user.email", "supervisor-cli@example.com"]);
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
  await writeFile(join(root, "broken.ts"), 'export const a: number = "not a number";\n', "utf8");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "initial"]);
  return root;
}

async function writePlanWithUsage(usage: EventUsage): Promise<string> {
  const dir = await tempDir("supervisor-cli-plan-");
  const path = join(dir, "plan.json");
  await writeFile(
    path,
    JSON.stringify({
      responses: [
        {
          taskId: "broken.ts",
          attemptNo: 1,
          response: { kind: "patch", diff: FIX_DIFF, changedFiles: ["broken.ts"], usage },
        },
      ],
    }),
    "utf8",
  );
  return path;
}

function passingVerifier(layer: VerdictLayer): Verifier {
  return {
    layer,
    async verify(req: VerifyRequest) {
      return {
        ok: true as const,
        value: {
          verdict: {
            layer,
            outcome: "pass" as const,
            taskId: req.taskId,
            attemptNo: req.attemptNo,
            patchId: req.patch.patchId,
            reasons: [],
            evidenceRefs: [],
            at: new Date().toISOString(),
          },
          violations: [],
        },
      };
    },
  };
}

async function runBudgetCli(repo: string, planPath: string, extra: string[] = []): Promise<number> {
  return runCommand(
    [
      "--repo",
      repo,
      "--command",
      tscCommand,
      "--base-ref",
      "HEAD",
      "--worker",
      "scripted",
      "--plan",
      planPath,
      ...extra,
    ],
    { verifiers: [passingVerifier("mec"), passingVerifier("scope"), passingVerifier("intent")] },
  );
}

describe("cli run: 预算参数解析", () => {
  afterEach(cleanupTemps);

  it("--budget-tokens 5 与 --budget-tokens=5 都通过预算解析，缺意图环境变量时退出码 2", async () => {
    const repo = await tempDir("supervisor-cli-budget-arg-");
    vi.stubEnv("SUPERVISOR_INTENT_BASE_URL", "");
    vi.stubEnv("SUPERVISOR_INTENT_API_KEY", "");
    vi.stubEnv("SUPERVISOR_INTENT_MODEL", "");

    for (const args of [
      ["--repo", repo, "--budget-tokens", "5", "--worker", "scripted"],
      ["--repo", repo, "--budget-tokens=5", "--worker", "scripted"],
    ]) {
      stderr = "";
      const code = await main(["run", ...args]);

      expect(code).toBe(2);
      expect(stderr).toContain("缺少意图配置环境变量");
      expect(stderr).not.toContain("预算参数错误");
    }
  });

  it("非法值在开跑前被拒绝：退出码 2、stderr 说明预算参数错误、不产生任何事件", async () => {
    const repo = await tempDir("supervisor-cli-budget-invalid-");

    const cases: string[][] = [
      ["--budget-tokens", "abc"],
      ["--budget-tokens", "0"],
      ["--budget-tokens", "-3"],
      ["--budget-tokens", "1.5"],
      ["--budget-tokens="],
      ["--budget-tokens"],
    ];

    for (const budgetArgs of cases) {
      stderr = "";
      const code = await main(["run", "--repo", repo, "--worker", "scripted", ...budgetArgs]);

      expect(code).toBe(2);
      expect(stderr).toContain("预算参数错误");
      expect(await readEventLog(repo)).toBeNull();
    }
  });
});

describe("cli run: 预算运行摘要", () => {
  beforeEach(() => {
    vi.stubEnv("SUPERVISOR_INTENT_BASE_URL", "https://intent.example.com/v1");
    vi.stubEnv("SUPERVISOR_INTENT_API_KEY", "intent-key");
    vi.stubEnv("SUPERVISOR_INTENT_MODEL", "intent-model");
  });

  afterEach(cleanupTemps);

  it(
    "配置预算时 stdout 摘要显示已用、上限与不含估算用量",
    async () => {
      const repo = await createBudgetRepo();
      const planPath = await writePlanWithUsage({ inputTokens: 100, outputTokens: 20 });

      const code = await runBudgetCli(repo, planPath, ["--budget-tokens", "500"]);

      expect(code).toBe(0);
      expect(stdout).toContain("已用 120 token");
      expect(stdout).toContain("上限 500 token");
      expect(stdout).toContain("不含估算用量");
      expect(stderr).toBe("");
    },
    120_000,
  );

  it(
    "未配置预算时 stdout 摘要显示无上限",
    async () => {
      const repo = await createBudgetRepo();
      const planPath = await writePlanWithUsage({ inputTokens: 100, outputTokens: 20 });

      const code = await runBudgetCli(repo, planPath);

      expect(code).toBe(0);
      expect(stdout).toContain("已用 120 token");
      expect(stdout).toContain("无上限");
    },
    120_000,
  );
});

describe("cli run: 估算用量告警", () => {
  beforeEach(() => {
    vi.stubEnv("SUPERVISOR_INTENT_BASE_URL", "https://intent.example.com/v1");
    vi.stubEnv("SUPERVISOR_INTENT_API_KEY", "intent-key");
    vi.stubEnv("SUPERVISOR_INTENT_MODEL", "intent-model");
  });

  afterEach(cleanupTemps);

  it(
    "用量被估算时 stdout 摘要标记含估算用量，stderr 只有一条估算告警",
    async () => {
      const repo = await createBudgetRepo();
      const planPath = await writePlanWithUsage({
        inputTokens: 10,
        outputTokens: 5,
        estimated: true,
      });

      const code = await runBudgetCli(repo, planPath);

      expect(code).toBe(0);
      expect(stdout).toContain("含估算用量");
      expect(stderr).toContain("字符数 ÷ 4");
      const warningLines = stderr
        .trimEnd()
        .split(/\r?\n/)
        .filter((line) => line.includes("估算"));
      expect(warningLines).toHaveLength(1);
    },
    120_000,
  );
});

async function writePlan(responses: unknown[]): Promise<string> {
  const dir = await tempDir("supervisor-cli-plan-");
  const path = join(dir, "plan.json");
  await writeFile(path, JSON.stringify({ responses }), "utf8");
  return path;
}

function baseSnapshot(repoRoot: string, runId: string) {
  return {
    runId,
    status: "running",
    autonomy: "L3",
    repoRoot,
    command: {
      command: process.execPath,
      args: [tscBin, "--noEmit"],
      cwd: repoRoot,
      timeoutMs: 120_000,
    },
    baseline: { diagnostics: [], errorCodes: [] },
    taskOrder: [] as string[],
    tasks: {} as Record<string, unknown>,
    currentTaskId: null as string | null,
    totalAttempts: 0,
    stopReason: null as string | null,
    budget: { limit: null as number | null, usedTokens: 0, estimated: false },
    startedAt: new Date().toISOString(),
    finishedAt: null as string | null,
    lastSeq: 0,
  };
}

function stubIntentEnv(): void {
  vi.stubEnv("SUPERVISOR_INTENT_BASE_URL", "https://intent.example.com/v1");
  vi.stubEnv("SUPERVISOR_INTENT_API_KEY", "intent-key");
  vi.stubEnv("SUPERVISOR_INTENT_MODEL", "intent-model");
}

describe("cli run: 恢复参数解析", () => {
  beforeEach(stubIntentEnv);

  afterEach(cleanupTemps);

  it("--resume=<id> 与 --resume <id> 都按运行标识进入恢复路径", async () => {
    const repo = await tempDir("supervisor-cli-resume-parse-");
    const planPath = await writePlanWithUsage({ inputTokens: 1, outputTokens: 1 });

    for (const resumeArgs of [["--resume=missing-run"], ["--resume", "missing-run"]]) {
      stderr = "";
      const code = await runBudgetCli(repo, planPath, resumeArgs);

      expect(code).toBe(2);
      expect(stderr).toContain("恢复失败");
      expect(stderr).not.toContain("参数错误");
    }
  });

  it("--resume= 空值按参数错误拒绝且不产生事件", async () => {
    const repo = await tempDir("supervisor-cli-resume-empty-");
    const planPath = await writePlanWithUsage({ inputTokens: 1, outputTokens: 1 });

    const code = await runBudgetCli(repo, planPath, ["--resume="]);

    expect(code).toBe(2);
    expect(stderr).toContain("--resume 的运行标识不能为空");
    expect(await readEventLog(repo)).toBeNull();
  });

  it("未知 --resume-x 仍报未知参数", async () => {
    const repo = await tempDir("supervisor-cli-resume-unknown-");
    const planPath = await writePlanWithUsage({ inputTokens: 1, outputTokens: 1 });

    for (const unknownArgs of [["--resume-x=1"], ["--resume-x", "1"]]) {
      stderr = "";
      const code = await runBudgetCli(repo, planPath, unknownArgs);

      expect(code).toBe(2);
      expect(stderr).toContain("未知参数: --resume-x");
    }
  });

  it("单独出现的未知参数报未知参数而不是缺少参数值", async () => {
    stderr = "";
    const code = await main(["run", "--bogus"]);

    expect(code).toBe(2);
    expect(stderr).toContain("未知参数: --bogus");
    expect(stderr).not.toContain("缺少参数值");
  });

  it("裸 --resume 不吞掉后续参数，无可恢复快照时退出码 2", async () => {
    const repo = await tempDir("supervisor-cli-resume-bare-");
    const planPath = await writePlanWithUsage({ inputTokens: 1, outputTokens: 1 });

    const code = await runBudgetCli(repo, planPath, ["--resume", "--budget-tokens", "5"]);

    expect(code).toBe(2);
    expect(stderr).toContain("没有可恢复的运行快照");
    expect(stderr).not.toContain("参数错误");
    expect(await readEventLog(repo)).toBeNull();
  });
});

describe("cli run: 裸 --resume 取最近一轮", () => {
  beforeEach(stubIntentEnv);

  afterEach(cleanupTemps);

  it(
    "按 state.json 修改时间选中最新一轮，切换修改时间后选择随之改变",
    async () => {
      const repo = await createBudgetRepo();
      const planPath = await writePlanWithUsage({ inputTokens: 1, outputTokens: 1 });
      const runsRoot = join(repo, ".supervisor", "runs");
      const olderPath = join(runsRoot, "run-older", "state.json");
      const newerPath = join(runsRoot, "run-newer", "state.json");
      await mkdir(join(runsRoot, "run-older"), { recursive: true });
      await mkdir(join(runsRoot, "run-newer"), { recursive: true });
      await writeFile(
        olderPath,
        JSON.stringify({
          ...baseSnapshot(repo, "run-older"),
          status: "failed",
          stopReason: "queue_empty",
          finishedAt: new Date().toISOString(),
        }),
        "utf8",
      );
      await writeFile(
        newerPath,
        JSON.stringify({
          ...baseSnapshot(repo, "run-newer"),
          status: "succeeded",
          stopReason: "queue_empty",
          finishedAt: new Date().toISOString(),
        }),
        "utf8",
      );

      const base = Date.now() - 120_000;
      await utimes(olderPath, new Date(base), new Date(base));
      await utimes(newerPath, new Date(base + 60_000), new Date(base + 60_000));

      stderr = "";
      expect(await runBudgetCli(repo, planPath, ["--resume"])).toBe(2);
      expect(stderr).toContain("status=succeeded");

      await utimes(olderPath, new Date(base + 180_000), new Date(base + 180_000));

      stderr = "";
      expect(await runBudgetCli(repo, planPath, ["--resume"])).toBe(2);
      expect(stderr).toContain("status=failed");
    },
    120_000,
  );
});

describe("cli run: 恢复拒绝", () => {
  beforeEach(stubIntentEnv);

  afterEach(cleanupTemps);

  it(
    "运行已终结时 --resume 退出码 2 且事件文件不增长",
    async () => {
      const repo = await createBudgetRepo();
      const planPath = await writePlanWithUsage({ inputTokens: 100, outputTokens: 20 });

      expect(await runBudgetCli(repo, planPath)).toBe(0);

      const runsRoot = join(repo, ".supervisor", "runs");
      const runIds = await readdir(runsRoot);
      expect(runIds).toHaveLength(1);
      const runId = runIds[0]!;
      const eventLogPath = join(repo, ".supervisor", "events.jsonl");
      const sizeBefore = (await readFile(eventLogPath)).length;

      stderr = "";
      const code = await runBudgetCli(repo, planPath, ["--resume", runId]);

      expect(code).toBe(2);
      expect(stderr).toContain("快照已终结");
      expect((await readFile(eventLogPath)).length).toBe(sizeBefore);
    },
    120_000,
  );

  it(
    "快照缺失时 --resume <id> 退出码 2 并给出可读原因",
    async () => {
      const repo = await createBudgetRepo();
      const planPath = await writePlanWithUsage({ inputTokens: 1, outputTokens: 1 });

      const code = await runBudgetCli(repo, planPath, ["--resume", "does-not-exist"]);

      expect(code).toBe(2);
      expect(stderr).toContain("恢复失败 [state_store_failed]");
      expect(stderr).toContain("读取快照失败");
      expect(await readEventLog(repo)).toBeNull();
    },
    120_000,
  );

  it(
    "快照损坏（非法 JSON）时 --resume <id> 退出码 2、给出可读原因且不产生事件",
    async () => {
      const repo = await createBudgetRepo();
      const planPath = await writePlanWithUsage({ inputTokens: 1, outputTokens: 1 });
      const snapshotDir = join(repo, ".supervisor", "runs", "run-broken");
      await mkdir(snapshotDir, { recursive: true });
      await writeFile(join(snapshotDir, "state.json"), "{ not json", "utf8");

      const code = await runBudgetCli(repo, planPath, ["--resume", "run-broken"]);

      expect(code).toBe(2);
      expect(stderr).toContain("恢复失败 [state_store_failed]");
      expect(stderr).toContain("快照 JSON 不可解析");
      expect(await readEventLog(repo)).toBeNull();
    },
    120_000,
  );
});

describe("cli run: 恢复摘要", () => {
  beforeEach(stubIntentEnv);

  afterEach(cleanupTemps);

  it(
    "手工快照恢复：stdout 含接续任务/尝试序号/跳过任务数，流水只有一条 run.resumed",
    async () => {
      const repo = await createBudgetRepo();
      const runId = "run-resume-summary";
      const snapshotDir = join(repo, ".supervisor", "runs", runId);
      await mkdir(snapshotDir, { recursive: true });
      const targetDiagnostic = {
        file: "broken.ts",
        line: 1,
        column: 14,
        code: "TS2322",
        message: "Type 'string' is not assignable to type 'number'.",
      };
      await writeFile(
        join(snapshotDir, "state.json"),
        JSON.stringify({
          ...baseSnapshot(repo, runId),
          baseline: { diagnostics: [targetDiagnostic], errorCodes: ["TS2322"] },
          taskOrder: ["clean.ts", "broken.ts"],
          tasks: {
            "clean.ts": {
              id: "clean.ts",
              plan: { taskId: "clean.ts", files: ["clean.ts"], targetDiagnostics: [] },
              status: "succeeded",
              attemptCount: 1,
              consecutiveSameErrorCount: 0,
              lastErrorSignature: null,
              acceptedPatchIds: [],
              taskStopReason: null,
              feedback: [],
            },
            "broken.ts": {
              id: "broken.ts",
              plan: {
                taskId: "broken.ts",
                files: ["broken.ts"],
                targetDiagnostics: [targetDiagnostic],
              },
              status: "pending",
              attemptCount: 1,
              consecutiveSameErrorCount: 0,
              lastErrorSignature: null,
              acceptedPatchIds: [],
              taskStopReason: null,
              feedback: [],
            },
          },
          totalAttempts: 1,
          lastSeq: 7,
        }),
        "utf8",
      );

      const planPath = await writePlan([
        {
          taskId: "broken.ts",
          attemptNo: 2,
          response: { kind: "patch", diff: FIX_DIFF, changedFiles: ["broken.ts"] },
        },
      ]);

      const code = await runBudgetCli(repo, planPath, ["--resume", runId]);

      expect(code).toBe(0);
      expect(stdout).toContain("恢复摘要");
      expect(stdout).toContain("接续任务 broken.ts");
      expect(stdout).toContain("尝试序号 2");
      expect(stdout).toContain("跳过任务数 1");

      const events = (await readEventLog(repo))!
        .trimEnd()
        .split(/\r?\n/)
        .map(
          (line) =>
            JSON.parse(line) as {
              kind: string;
              taskId?: string | null;
              attemptNo?: number;
              skippedTasks?: number;
            },
        );
      const resumedEvents = events.filter((event) => event.kind === "run.resumed");
      expect(resumedEvents).toHaveLength(1);
      expect(resumedEvents[0]!.taskId).toBe("broken.ts");
      expect(resumedEvents[0]!.attemptNo).toBe(2);
      expect(resumedEvents[0]!.skippedTasks).toBe(1);
      expect(events.filter((event) => event.kind === "run.started")).toHaveLength(0);
    },
    120_000,
  );
});
