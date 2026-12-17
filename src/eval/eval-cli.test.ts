import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BatchRecord } from "./batch";
import type { EvalDeps } from "./deps";
import { FakeEvalRunner, FakeWorker, FakeWorkspace, verifierChain } from "./fakes";
import { runEvalCommand } from "./eval-cli";

const COMMIT = "c".repeat(40);
const REPO_COMMIT = "d".repeat(40);
const NOW = new Date("2026-12-17T08:15:00.000Z");

let stdout: string;
let stderr: string;
const dirs: string[] = [];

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

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function deps(evalRoot: string): EvalDeps {
  let runSeq = 0;
  return {
    now: () => NOW,
    evalRoot,
    repoCommit: async () => ({ ok: true, value: REPO_COMMIT }),
    lookupCommits: async ({ patchIds }) => ({
      ok: true,
      value: new Map(patchIds.map((patchId, index) => [patchId, `commit-${index + 1}`])),
    }),
    runner: new FakeEvalRunner({
      diagnostics: (cwd) =>
        cwd.includes("repos")
          ? [
              "src/a.ts(1,1): error TS2322: 类型不匹配",
              "src/b.ts(1,1): error TS2322: 类型不匹配",
              "",
            ].join("\n")
          : "",
    }),
    workspace: new FakeWorkspace(),
    worker: new FakeWorker(),
    verifiers: verifierChain(),
    newRunId: () => {
      runSeq += 1;
      return `run-${runSeq}`;
    },
  };
}

function sample(file: string) {
  return {
    file,
    targetDiagnostics: [{ line: 1, column: 1, code: "TS2322", message: "类型不匹配" }],
  };
}

function manifestJson(files: string[] = ["src/a.ts", "src/b.ts"]): string {
  return JSON.stringify({
    schemaVersion: 1,
    projects: [
      {
        projectId: "sra2",
        repoUrl: "https://github.com/example/sra2",
        commit: COMMIT,
        command: "npx tsc --noEmit --pretty false",
        cwd: ".",
        setup: [],
        samples: files.map(sample),
      },
    ],
  });
}

function goldEntry(file: string, overrides: Record<string, unknown> = {}) {
  return {
    projectId: "sra2",
    commit: COMMIT,
    file,
    pre: { verdict: "accept", note: "", at: "2026-12-01T00:00:00.000Z", by: "eval" },
    ...overrides,
  };
}

function goldJson(files: string[] = ["src/a.ts", "src/b.ts"]): string {
  return JSON.stringify({ schemaVersion: 1, samples: files.map((file) => goldEntry(file)) });
}

interface Inputs {
  manifest: string;
  gold: string;
}

async function writeInputs(options: Partial<Inputs> = {}): Promise<Inputs> {
  const dir = await tempDir("eval-gate-");
  const inputs = {
    manifest: join(dir, "manifest.json"),
    gold: join(dir, "gold.json"),
  };
  await writeFile(inputs.manifest, options.manifest ?? manifestJson(), "utf8");
  await writeFile(inputs.gold, options.gold ?? goldJson(), "utf8");
  return inputs;
}

function args(inputs: Inputs, extra: string[] = []): string[] {
  return ["--manifest", inputs.manifest, "--gold", inputs.gold, "--budget-tokens", "1000", ...extra];
}

async function batchRecordOf(evalRoot: string, batchId = "batch-1"): Promise<BatchRecord> {
  return JSON.parse(
    await readFile(join(evalRoot, "batches", batchId, "batch.json"), "utf8"),
  ) as BatchRecord;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe("eval: 参数闸门", () => {
  it("缺少必填参数时退出码 2", async () => {
    const evalRoot = await tempDir("eval-root-");
    const d = deps(evalRoot);

    expect(await runEvalCommand([], d)).toBe(2);
    expect(stderr).toContain("--manifest");

    stderr = "";
    expect(await runEvalCommand(["--manifest", "m.json"], d)).toBe(2);
    expect(stderr).toContain("--gold");

    stderr = "";
    expect(await runEvalCommand(["--manifest", "m.json", "--gold", "g.json"], d)).toBe(2);
    expect(stderr).toContain("--budget-tokens");
  });

  it("未知参数、非法批次标识与多余位置参数都退出码 2", async () => {
    const evalRoot = await tempDir("eval-root-");
    const inputs = await writeInputs();
    const d = deps(evalRoot);

    expect(await runEvalCommand(args(inputs, ["--bogus", "1"]), d)).toBe(2);
    expect(stderr).toContain("未知参数");

    stderr = "";
    expect(await runEvalCommand(args(inputs, ["--batch", "../escape"]), d)).toBe(2);
    expect(stderr).toContain("批次标识");

    stderr = "";
    expect(await runEvalCommand([...args(inputs), "extra"], d)).toBe(2);
    expect(stderr).toContain("多余的参数");

    stderr = "";
    expect(await runEvalCommand(args(inputs, ["--only", "--batch", "b"]), d)).toBe(2);
    expect(stderr).toContain("--only");
  });
});

describe("eval: 清单与金标准闸门", () => {
  it("清单结构错误整批中止，不建立批次目录", async () => {
    const evalRoot = await tempDir("eval-root-");
    const inputs = await writeInputs({
      manifest: manifestJson().replace(COMMIT, "abc123"),
    });

    expect(await runEvalCommand(args(inputs), deps(evalRoot))).toBe(2);
    expect(stderr).toContain("清单校验失败");
    expect(await pathExists(join(evalRoot, "batches"))).toBe(false);
  });

  it("金标准缺预标整批中止", async () => {
    const evalRoot = await tempDir("eval-root-");
    const inputs = await writeInputs({ gold: goldJson(["src/a.ts"]) });

    expect(await runEvalCommand(args(inputs), deps(evalRoot))).toBe(2);
    expect(stderr).toContain("缺少预标");
    expect(await pathExists(join(evalRoot, "batches"))).toBe(false);
  });

  it("--only 指向清单外工程时退出码 2", async () => {
    const evalRoot = await tempDir("eval-root-");
    const inputs = await writeInputs();

    expect(await runEvalCommand(args(inputs, ["--only", "ghost"]), deps(evalRoot))).toBe(2);
    expect(stderr).toContain("不存在工程");
  });
});

describe("eval: 批次记录", () => {
  it("合法输入写出批次记录，含指纹、逐样本预标指纹与本仓库提交", async () => {
    const evalRoot = await tempDir("eval-root-");
    const inputs = await writeInputs();

    expect(await runEvalCommand(args(inputs, ["--batch", "batch-1"]), deps(evalRoot))).toBe(0);

    const record = await batchRecordOf(evalRoot);
    expect(record.batchId).toBe("batch-1");
    expect(record.repoCommit).toBe(REPO_COMMIT);
    expect(record.createdAt).toBe(NOW.toISOString());
    expect(record.manifest.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(record.gold.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(record.samples.map((item) => item.file)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(record.samples.every((item) => /^sha256:[0-9a-f]{64}$/.test(item.preSha256))).toBe(true);
    expect(
      record.projects.map((project) => ({
        projectId: project.projectId,
        commit: project.commit,
        runs: project.runs.length,
      })),
    ).toEqual([{ projectId: "sra2", commit: COMMIT, runs: 1 }]);
    expect(stdout).toContain("批次记录");
  });

  it("不传 --batch 时用 UTC 时间戳作批次标识", async () => {
    const evalRoot = await tempDir("eval-root-");
    const inputs = await writeInputs();

    expect(await runEvalCommand(args(inputs), deps(evalRoot))).toBe(0);
    const record = await batchRecordOf(evalRoot, "2026-12-17T08-15-00-000Z");
    expect(record.batchId).toBe("2026-12-17T08-15-00-000Z");
  });

  it("既有批次无 --only 时拒绝重跑", async () => {
    const evalRoot = await tempDir("eval-root-");
    const inputs = await writeInputs();

    expect(await runEvalCommand(args(inputs, ["--batch", "batch-1"]), deps(evalRoot))).toBe(0);
    stderr = "";
    expect(await runEvalCommand(args(inputs, ["--batch", "batch-1"]), deps(evalRoot))).toBe(2);
    expect(stderr).toContain("--only");
  });

  it("既有批次带 --only 时把工程记入重跑范围", async () => {
    const evalRoot = await tempDir("eval-root-");
    const inputs = await writeInputs();

    expect(await runEvalCommand(args(inputs, ["--batch", "batch-1"]), deps(evalRoot))).toBe(0);
    expect(
      await runEvalCommand(args(inputs, ["--batch", "batch-1", "--only", "sra2"]), deps(evalRoot)),
    ).toBe(0);

    const record = await batchRecordOf(evalRoot);
    expect(record.only).toEqual(["sra2"]);
  });

  it("预标改动后重算批次整批报错", async () => {
    const evalRoot = await tempDir("eval-root-");
    const inputs = await writeInputs();

    expect(await runEvalCommand(args(inputs, ["--batch", "batch-1"]), deps(evalRoot))).toBe(0);
    await writeFile(
      inputs.gold,
      JSON.stringify({
        schemaVersion: 1,
        samples: [
          goldEntry("src/a.ts", {
            pre: { verdict: "reject", note: "", at: "2026-12-01T00:00:00.000Z", by: "eval" },
          }),
          goldEntry("src/b.ts"),
        ],
      }),
      "utf8",
    );

    stderr = "";
    expect(
      await runEvalCommand(args(inputs, ["--batch", "batch-1", "--only", "sra2"]), deps(evalRoot)),
    ).toBe(2);
    expect(stderr).toContain("指纹");
  });
});
