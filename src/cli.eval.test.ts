import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli";
import type { EvalDeps } from "./eval/deps";
import { FakeEvalRunner, FakeWorker, FakeWorkspace, verifierChain } from "./eval/fakes";

const COMMIT = "a".repeat(40);
const NOW = new Date("2026-12-17T14:00:00.000Z");
const BATCH = "batch-main";

let stderr: string;
const dirs: string[] = [];

beforeEach(() => {
  stderr = "";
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

function manifestJson(): string {
  return JSON.stringify({
    schemaVersion: 1,
    projects: [
      {
        projectId: "p1",
        repoUrl: "https://github.com/example/p1",
        commit: COMMIT,
        command: "npx tsc --noEmit",
        cwd: ".",
        setup: [],
        samples: [
          {
            file: "src/a.ts",
            targetDiagnostics: [{ line: 1, column: 1, code: "TS2322", message: "类型错误" }],
          },
        ],
      },
    ],
  });
}

function goldJson(): string {
  return JSON.stringify({
    schemaVersion: 1,
    samples: [
      {
        projectId: "p1",
        commit: COMMIT,
        file: "src/a.ts",
        pre: { verdict: "accept", note: "", at: "2026-12-01T00:00:00.000Z", by: "eval" },
        post: { verdict: "correct", note: "", at: "2026-12-02T00:00:00.000Z", by: "reviewer" },
      },
    ],
  });
}

async function writeInputs(): Promise<{ manifest: string; gold: string }> {
  const dir = await tempDir("cli-eval-input-");
  const inputs = { manifest: join(dir, "manifest.json"), gold: join(dir, "gold.json") };
  await writeFile(inputs.manifest, manifestJson(), "utf8");
  await writeFile(inputs.gold, goldJson(), "utf8");
  return inputs;
}

function deps(evalRoot: string, runtimeEnv: string | null = null): EvalDeps {
  let runSeq = 0;
  return {
    now: () => NOW,
    evalRoot,
    repoCommit: async () => ({ ok: true, value: "f".repeat(40) }),
    lookupCommits: async ({ patchIds }) => ({
      ok: true,
      value: new Map(patchIds.map((patchId, index) => [patchId, `commit-${index + 1}`])),
    }),
    runner: new FakeEvalRunner({
      diagnostics: (cwd) => (cwd.includes("repos") ? "src/a.ts(1,1): error TS2322: 类型错误\n" : ""),
    }),
    workspace: new FakeWorkspace(),
    worker: new FakeWorker(),
    verifiers: verifierChain(),
    newRunId: () => {
      runSeq += 1;
      return `run-${runSeq}`;
    },
    validateRuntimeEnv: () => runtimeEnv,
  };
}

function args(inputs: { manifest: string; gold: string }, extra: string[]): string[] {
  return ["eval", "--manifest", inputs.manifest, "--gold", inputs.gold, ...extra];
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe("cli 组合根：eval 子命令", () => {
  it("经由 main 路由到 eval 并产出批次记录", async () => {
    const evalRoot = await tempDir("cli-eval-root-");
    const inputs = await writeInputs();

    const code = await main(
      args(inputs, ["--budget-tokens", "1000", "--batch", BATCH]),
      { evalDeps: deps(evalRoot) },
    );

    expect(code).toBe(0);
    const record = JSON.parse(
      await readFile(join(evalRoot, "batches", BATCH, "batch.json"), "utf8"),
    ) as { batchId: string };
    expect(record.batchId).toBe(BATCH);
  });

  it("重算经由 main 时不触发模型环境闸门", async () => {
    const evalRoot = await tempDir("cli-eval-root-");
    const inputs = await writeInputs();
    expect(
      await main(args(inputs, ["--budget-tokens", "1000", "--batch", BATCH]), {
        evalDeps: deps(evalRoot),
      }),
    ).toBe(0);

    const code = await main(
      args(inputs, ["--batch", BATCH, "--recompute"]),
      { evalDeps: deps(evalRoot, "缺少模型配置环境变量: X") },
    );

    expect(code).toBe(0);
  });

  it("真正批跑时环境闸门经由 main 生效并以退出码 2 终止", async () => {
    const evalRoot = await tempDir("cli-eval-root-");
    const inputs = await writeInputs();

    const code = await main(
      args(inputs, ["--budget-tokens", "1000", "--batch", BATCH]),
      { evalDeps: deps(evalRoot, "缺少模型配置环境变量: X") },
    );

    expect(code).toBe(2);
    expect(stderr).toContain("环境校验失败");
    expect(await pathExists(join(evalRoot, "batches", BATCH, "batch.json"))).toBe(false);
  });
});
