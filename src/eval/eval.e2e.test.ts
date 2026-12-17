import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BatchRecord } from "./batch";
import type { EvalDeps } from "./deps";
import { runEvalCommand } from "./eval-cli";
import {
  FakeEvalRunner,
  FakeWorker,
  FakeWorkspace,
  verifierChain,
  type Decision,
} from "./fakes";
import type { VerifyRequest } from "../control/verifier-mech";

const COMMIT = "a".repeat(40);
const NOW = new Date("2026-12-17T13:00:00.000Z");
const BATCH = "batch-e2e";

let stdout: string;
let stderr: string;
let runSeq: number;
const dirs: string[] = [];

beforeEach(() => {
  stdout = "";
  stderr = "";
  runSeq = 0;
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
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function projectJson(projectId: string, files: string[], setup: string[] = []) {
  return {
    projectId,
    repoUrl: `https://github.com/example/${projectId}`,
    commit: COMMIT,
    command: "npx tsc --noEmit --pretty false",
    cwd: ".",
    setup: setup.map((command) => ({ command })),
    samples: files.map((file) => ({
      file,
      targetDiagnostics: [{ line: 1, column: 1, code: "TS2322", message: "类型错误" }],
    })),
  };
}

const P1_FILES = ["src/a.ts", ...Array.from({ length: 12 }, (_, index) => `src/p1-${index}.ts`)];
const P2_FILES = ["src/b.ts", ...Array.from({ length: 12 }, (_, index) => `src/p2-${index}.ts`)];

function manifestJson(
  projects: Array<{ projectId: string; files: string[]; setup?: string[] }> = [
    { projectId: "p1", files: ["src/a.ts"] },
    { projectId: "p2", files: ["src/b.ts"] },
  ],
): string {
  return JSON.stringify({
    schemaVersion: 1,
    projects: projects.map((item) => projectJson(item.projectId, item.files, item.setup)),
  });
}

function goldJson(
  entries: Array<{ projectId: string; file: string; pre: "accept" | "reject" | "uncertain"; post?: "correct" | "false_accept" }> = [
    { projectId: "p1", file: "src/a.ts", pre: "accept", post: "correct" },
    { projectId: "p2", file: "src/b.ts", pre: "accept", post: "correct" },
  ],
): string {
  return JSON.stringify({
    schemaVersion: 1,
    samples: entries.map((entry) => ({
      projectId: entry.projectId,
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
  });
}

interface Inputs {
  manifest: string;
  gold: string;
}

async function writeInputs(options: Partial<Inputs> = {}): Promise<Inputs> {
  const dir = await tempDir("eval-e2e-input-");
  const inputs = { manifest: join(dir, "manifest.json"), gold: join(dir, "gold.json") };
  await writeFile(inputs.manifest, options.manifest ?? manifestJson(), "utf8");
  await writeFile(inputs.gold, options.gold ?? goldJson(), "utf8");
  return inputs;
}

function args(inputs: Inputs, extra: string[] = []): string[] {
  return ["--manifest", inputs.manifest, "--gold", inputs.gold, "--budget-tokens", "1000", ...extra];
}

function projectDiagnostics(cwd: string): string {
  const normalized = cwd.replace(/\\/g, "/");
  const files = normalized.includes("repos/p1")
    ? P1_FILES
    : normalized.includes("repos/p2")
      ? P2_FILES
      : [];
  return files.map((file) => `${file}(1,1): error TS2322: 类型错误`).join("\n") + (files.length === 0 ? "" : "\n");
}

function deps(
  evalRoot: string,
  options: {
    runner?: FakeEvalRunner;
    workspace?: FakeWorkspace;
    worker?: FakeWorker;
    decide?: (req: VerifyRequest) => Decision;
    failCommitLookup?: boolean;
    runtimeEnv?: string | null;
  } = {},
): EvalDeps {
  return {
    now: () => NOW,
    evalRoot,
    repoCommit: async () => ({ ok: true, value: "f".repeat(40) }),
    lookupCommits: async ({ patchIds }) =>
      options.failCommitLookup === true
        ? { ok: false, error: { message: "找不到提交" } }
        : {
            ok: true,
            value: new Map(patchIds.map((patchId, index) => [patchId, `commit-${index + 1}`])),
          },
    runner: options.runner ?? new FakeEvalRunner({ diagnostics: projectDiagnostics }),
    workspace: options.workspace ?? new FakeWorkspace(),
    worker: options.worker ?? new FakeWorker(),
    verifiers: verifierChain(options.decide),
    newRunId: () => {
      runSeq += 1;
      return `run-${runSeq}`;
    },
    validateRuntimeEnv: () => options.runtimeEnv ?? null,
  };
}

async function batchOf(evalRoot: string): Promise<BatchRecord> {
  return JSON.parse(
    await readFile(join(evalRoot, "batches", BATCH, "batch.json"), "utf8"),
  ) as BatchRecord;
}

async function summaryOf(evalRoot: string): Promise<{
  status: string;
  projects: Array<{ projectId: string; rerun: boolean }>;
  samples: Array<{ file: string; conclusion: string }>;
}> {
  return JSON.parse(
    await readFile(join(evalRoot, "batches", BATCH, "summary.json"), "utf8"),
  ) as { status: string; projects: Array<{ projectId: string; rerun: boolean }>; samples: Array<{ file: string; conclusion: string }> };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe("eval 端到端：合法批次", { timeout: 60_000 }, () => {
  it("产出批次记录、summary.json 与中文 report.md，复核齐全时状态为正式", async () => {
    const evalRoot = await tempDir("eval-e2e-root-");
    const inputs = await writeInputs({
      manifest: manifestJson([
        { projectId: "p1", files: P1_FILES },
        { projectId: "p2", files: P2_FILES },
      ]),
      gold: goldJson([
        ...P1_FILES.map((file) => ({ projectId: "p1", file, pre: "accept" as const, post: "correct" as const })),
        ...P2_FILES.map((file) => ({ projectId: "p2", file, pre: "accept" as const, post: "correct" as const })),
      ]),
    });

    const code = await runEvalCommand(args(inputs, ["--batch", BATCH]), deps(evalRoot));

    expect(code).toBe(0);
    const batch = await batchOf(evalRoot);
    expect(batch.projects.map((project) => project.runs)).toHaveLength(2);
    expect(batch.projects.every((project) => project.runs[0]!.outcome === "completed")).toBe(true);

    const summary = await summaryOf(evalRoot);
    expect(summary.status).toBe("baseline");
    expect(summary.samples).toHaveLength(26);
    expect(summary.samples.every((sample) => sample.conclusion === "accept")).toBe(true);

    const report = await readFile(join(evalRoot, "batches", BATCH, "report.md"), "utf8");
    expect(report).toContain("正式");
    expect(report).toContain("commit-1");
    expect(stdout).toContain("报告");
  });
});

describe("eval 端到端：非法输入不克隆不运行", () => {
  it("非法清单整批中止，退出码 2，未发生克隆与运行", async () => {
    const evalRoot = await tempDir("eval-e2e-root-");
    const runner = new FakeEvalRunner({ diagnostics: projectDiagnostics });
    const inputs = await writeInputs({
      manifest: manifestJson().replace(COMMIT, "abc123"),
    });

    const code = await runEvalCommand(args(inputs, ["--batch", BATCH]), deps(evalRoot, { runner }));

    expect(code).toBe(2);
    expect(runner.calls).toEqual([]);
    expect(await pathExists(join(evalRoot, "batches"))).toBe(false);
  });

  it("金标准非法整批中止，退出码 2，未发生克隆与运行", async () => {
    const evalRoot = await tempDir("eval-e2e-root-");
    const runner = new FakeEvalRunner({ diagnostics: projectDiagnostics });
    const inputs = await writeInputs({
      gold: goldJson([{ projectId: "p1", file: "src/a.ts", pre: "accept" }]),
    });

    const code = await runEvalCommand(args(inputs, ["--batch", BATCH]), deps(evalRoot, { runner }));

    expect(code).toBe(2);
    expect(stderr).toContain("缺少预标");
    expect(runner.calls).toEqual([]);
  });
});

describe("eval 端到端：工程剔除与失败隔离", { timeout: 60_000 }, () => {
  it("setup 失败只剔除该工程，其余工程照常出报告", async () => {
    const evalRoot = await tempDir("eval-e2e-root-");
    const runner = new FakeEvalRunner({
      diagnostics: projectDiagnostics,
      failingCommands: ["npm ci"],
    });
    const inputs = await writeInputs({
      manifest: manifestJson([
        { projectId: "p1", files: ["src/a.ts"], setup: ["npm ci"] },
        { projectId: "p2", files: ["src/b.ts"] },
      ]),
      gold: goldJson([
        { projectId: "p1", file: "src/a.ts", pre: "accept" },
        { projectId: "p2", file: "src/b.ts", pre: "accept", post: "correct" },
      ]),
    });

    const code = await runEvalCommand(args(inputs, ["--batch", BATCH]), deps(evalRoot, { runner }));

    expect(code).toBe(0);
    const summary = await summaryOf(evalRoot);
    expect(summary.status).toBe("draft");
    expect(summary.samples).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: "src/a.ts", conclusion: "incomplete" }),
        expect.objectContaining({ file: "src/b.ts", conclusion: "accept" }),
      ]),
    );
    const report = await readFile(join(evalRoot, "batches", BATCH, "report.md"), "utf8");
    expect(report).toContain("剔除");
    expect(report).toContain("p1");
  });
});

describe("eval 端到端：重跑与聚合失败", { timeout: 60_000 }, () => {
  it("工程级重跑取最新 run，旧 run 保留，报告标注重跑且为草稿", async () => {
    const evalRoot = await tempDir("eval-e2e-root-");
    const inputs = await writeInputs({
      gold: goldJson([
        { projectId: "p1", file: "src/a.ts", pre: "accept" },
        { projectId: "p2", file: "src/b.ts", pre: "accept", post: "correct" },
      ]),
    });

    expect(await runEvalCommand(args(inputs, ["--batch", BATCH]), deps(evalRoot))).toBe(0);
    const blocked = new FakeWorker(() => ({ blocked: "无法在目标文件内修复" }));
    const code = await runEvalCommand(
      args(inputs, ["--batch", BATCH, "--only", "p1"]),
      deps(evalRoot, { worker: blocked }),
    );

    expect(code).toBe(0);
    const batch = await batchOf(evalRoot);
    const p1 = batch.projects.find((project) => project.projectId === "p1")!;
    expect(p1.runs).toHaveLength(2);
    expect(p1.runs[1]!.runId).not.toBe(p1.runs[0]!.runId);

    const summary = await summaryOf(evalRoot);
    expect(summary.status).toBe("draft");
    expect(summary.projects.find((project) => project.projectId === "p1")!.rerun).toBe(true);
    expect(summary.samples.find((sample) => sample.file === "src/a.ts")!.conclusion).toBe(
      "needs_human",
    );
    const report = await readFile(join(evalRoot, "batches", BATCH, "report.md"), "utf8");
    expect(report).toContain("重跑过的工程：p1");
  });

  it("接受提交反查失败时聚合失败、退出码 2、不生成报告", async () => {
    const evalRoot = await tempDir("eval-e2e-root-");
    const inputs = await writeInputs();

    const code = await runEvalCommand(
      args(inputs, ["--batch", BATCH]),
      deps(evalRoot, { failCommitLookup: true }),
    );

    expect(code).toBe(2);
    expect(stderr).toContain("聚合失败");
    expect(await pathExists(join(evalRoot, "batches", BATCH, "summary.json"))).toBe(false);
    expect(await pathExists(join(evalRoot, "batches", BATCH, "report.md"))).toBe(false);
  });

  it("--recompute 只读落盘产物重算报告，不克隆也不调用模型", async () => {
    const evalRoot = await tempDir("eval-e2e-root-");
    const inputs = await writeInputs();
    expect(await runEvalCommand(args(inputs, ["--batch", BATCH]), deps(evalRoot))).toBe(0);
    const reportPath = join(evalRoot, "batches", BATCH, "report.md");
    const before = await readFile(reportPath, "utf8");

    const runner = new FakeEvalRunner({ diagnostics: projectDiagnostics });
    const worker = new FakeWorker(() => {
      throw new Error("重算不应调用模型");
    });
    const code = await runEvalCommand(
      args(inputs, ["--batch", BATCH, "--recompute"]),
      deps(evalRoot, { runner, worker }),
    );

    expect(code).toBe(0);
    expect(runner.calls).toEqual([]);
    expect(await readFile(reportPath, "utf8")).toBe(before);
  });

  it("--recompute 不要求预算参数，也不触发模型环境校验", async () => {
    const evalRoot = await tempDir("eval-e2e-root-");
    const inputs = await writeInputs();
    expect(await runEvalCommand(args(inputs, ["--batch", BATCH]), deps(evalRoot))).toBe(0);

    const code = await runEvalCommand(
      ["--manifest", inputs.manifest, "--gold", inputs.gold, "--batch", BATCH, "--recompute"],
      deps(evalRoot, { runtimeEnv: "缺少模型配置环境变量: X" }),
    );

    expect(code).toBe(0);
  });

  it("真正批跑时模型环境校验失败以退出码 2 终止", async () => {
    const evalRoot = await tempDir("eval-e2e-root-");
    const inputs = await writeInputs();

    const code = await runEvalCommand(
      args(inputs, ["--batch", BATCH]),
      deps(evalRoot, { runtimeEnv: "缺少模型配置环境变量: X" }),
    );

    expect(code).toBe(2);
    expect(stderr).toContain("环境校验失败");
  });

  it("--recompute 指向不存在的批次时退出码 2", async () => {
    const evalRoot = await tempDir("eval-e2e-root-");
    const inputs = await writeInputs();

    const code = await runEvalCommand(
      args(inputs, ["--batch", BATCH, "--recompute"]),
      deps(evalRoot),
    );

    expect(code).toBe(2);
    expect(stderr).toContain("批次不存在");
  });

  it("预标在开跑后改动时整批报错", async () => {
    const evalRoot = await tempDir("eval-e2e-root-");
    const inputs = await writeInputs();

    expect(await runEvalCommand(args(inputs, ["--batch", BATCH]), deps(evalRoot))).toBe(0);
    await writeFile(
      inputs.gold,
      goldJson([
        { projectId: "p1", file: "src/a.ts", pre: "reject", post: "correct" },
        { projectId: "p2", file: "src/b.ts", pre: "accept", post: "correct" },
      ]),
      "utf8",
    );

    const code = await runEvalCommand(
      args(inputs, ["--batch", BATCH, "--only", "p1"]),
      deps(evalRoot),
    );

    expect(code).toBe(2);
    expect(stderr).toContain("指纹");
  });

  it("复核写在非接受样本上时整批报错且不生成报告", async () => {
    const evalRoot = await tempDir("eval-e2e-root-");
    const inputs = await writeInputs();

    const code = await runEvalCommand(
      args(inputs, ["--batch", BATCH]),
      deps(evalRoot, {
        decide: (req) => (req.taskId === "src/b.ts" ? "mec_fail" : "pass"),
      }),
    );

    expect(code).toBe(2);
    expect(stderr).toContain("非接受样本");
    expect(await pathExists(join(evalRoot, "batches", BATCH, "summary.json"))).toBe(false);
  });
});
