import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
