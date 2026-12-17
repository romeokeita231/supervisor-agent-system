import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BatchRecord } from "./batch";
import type { EvalDeps } from "./deps";
import { FakeEvalRunner, FakeWorker, FakeWorkspace, verifierChain } from "./fakes";
import { runBatchProjects } from "./harness";
import { parseManifest, type Manifest } from "./manifest";

const COMMIT = "e".repeat(40);
const NOW = new Date("2026-12-17T09:00:00.000Z");

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function evalRootDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "eval-harness-"));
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
      targetDiagnostics: [{ line: 1, column: 1, code: "TS2322", message: "类型不匹配" }],
    })),
  };
}

function manifestOf(projects: unknown[]): Manifest {
  const parsed = parseManifest(JSON.stringify({ schemaVersion: 1, projects }));
  if (!parsed.ok) throw new Error(parsed.error.messages.join("\n"));
  return parsed.value;
}

function batchRecordOf(manifest: Manifest): BatchRecord {
  return {
    schemaVersion: 1,
    batchId: "batch-1",
    createdAt: NOW.toISOString(),
    repoCommit: "f".repeat(40),
    manifest: { path: "manifest.json", sha256: "sha256:x" },
    gold: { path: "gold.json", sha256: "sha256:y" },
    only: [],
    samples: [],
    projects: manifest.projects.map((project) => ({
      projectId: project.projectId,
      commit: project.commit,
      runs: [],
    })),
  };
}

function diagnosticsFor(projects: Manifest, overrides: Record<string, string> = {}) {
  return (cwd: string): string => {
    const normalized = cwd.replace(/\\/g, "/");
    const project = projects.projects.find((item) => normalized.includes(`repos/${item.projectId}`));
    if (project === undefined) return "";
    if (project.projectId in overrides) return overrides[project.projectId]!;
    return project.samples
      .map((sample) => `${sample.file}(1,1): error TS2322: ${project.projectId} 类型错误`)
      .join("\n")
      .concat("\n");
  };
}

function deps(
  evalRoot: string,
  options: {
    projects: Manifest;
    runner?: FakeEvalRunner;
    workspace?: FakeWorkspace;
    budgetWorkerUsage?: { inputTokens: number; outputTokens: number };
  },
): EvalDeps & { runner: FakeEvalRunner; workspace: FakeWorkspace; newRunId: () => string } {
  let runSeq = 0;
  const runner =
    options.runner ??
    new FakeEvalRunner({ diagnostics: diagnosticsFor(options.projects) });
  return {
    now: () => NOW,
    evalRoot,
    repoCommit: async () => ({ ok: true, value: "f".repeat(40) }),
    lookupCommits: async ({ patchIds }) => ({
      ok: true,
      value: new Map(patchIds.map((patchId, index) => [patchId, `commit-${index + 1}`])),
    }),
    runner,
    workspace: options.workspace ?? new FakeWorkspace(),
    worker: new FakeWorker(undefined, options.budgetWorkerUsage),
    verifiers: verifierChain(),
    newRunId: () => {
      runSeq += 1;
      return `run-${runSeq}`;
    },
  };
}

describe("harness: 克隆与预检", () => {
  it("克隆目录 HEAD 等于清单 commit 时复用，不重复克隆", async () => {
    const evalRoot = await evalRootDir();
    const manifest = manifestOf([projectJson("p1", ["src/a.ts"])]);
    const cloneRoot = join(evalRoot, "repos", "p1");
    await mkdir(cloneRoot, { recursive: true });
    const runner = new FakeEvalRunner({ diagnostics: diagnosticsFor(manifest) });
    runner.heads.set(cloneRoot, COMMIT);

    const record = await runBatchProjects(
      deps(evalRoot, { projects: manifest, runner }),
      { manifest, only: [], budgetTokens: 1_000, skip: [] },
      batchRecordOf(manifest),
    );

    expect(runner.cloneCount()).toBe(0);
    expect(record.projects[0]!.runs[0]!.outcome).toBe("completed");
  });

  it("评估根目录尚不存在时先建目录再克隆", async () => {
    const base = await evalRootDir();
    const evalRoot = join(base, "nested", "eval");
    const manifest = manifestOf([projectJson("p1", ["src/a.ts"])]);

    const record = await runBatchProjects(
      deps(evalRoot, { projects: manifest }),
      { manifest, only: [], budgetTokens: 1_000, skip: [] },
      batchRecordOf(manifest),
    );

    expect(record.projects[0]!.runs[0]!.outcome).toBe("completed");
  });

  it("HEAD 与清单 commit 不同时删除并重新克隆", async () => {
    const evalRoot = await evalRootDir();
    const manifest = manifestOf([projectJson("p1", ["src/a.ts"])]);
    const cloneRoot = join(evalRoot, "repos", "p1");
    await mkdir(cloneRoot, { recursive: true });
    const runner = new FakeEvalRunner({ diagnostics: diagnosticsFor(manifest) });
    runner.heads.set(cloneRoot, "0".repeat(40));

    await runBatchProjects(
      deps(evalRoot, { projects: manifest, runner }),
      { manifest, only: [], budgetTokens: 1_000, skip: [] },
      batchRecordOf(manifest),
    );

    expect(runner.cloneCount()).toBe(1);
  });

  it("setup 失败时该工程剔除、不调引擎，其余工程照常", async () => {
    const evalRoot = await evalRootDir();
    const manifest = manifestOf([
      projectJson("p1", ["src/a.ts"], ["npm ci"]),
      projectJson("p2", ["src/b.ts"]),
    ]);
    const runner = new FakeEvalRunner({
      diagnostics: diagnosticsFor(manifest),
      failingCommands: ["npm ci"],
    });
    const workspace = new FakeWorkspace();

    const record = await runBatchProjects(
      deps(evalRoot, { projects: manifest, runner, workspace }),
      { manifest, only: [], budgetTokens: 1_000, skip: [] },
      batchRecordOf(manifest),
    );

    const p1 = record.projects[0]!.runs[0]!;
    const p2 = record.projects[1]!.runs[0]!;
    expect(p1.outcome).toBe("infrastructure_error");
    expect(p1.message).toContain("setup[0]");
    expect(p2.outcome).toBe("completed");
    expect(workspace.opened.some((root) => root.includes("p1"))).toBe(false);
    expect(workspace.opened.some((root) => root.includes("p2"))).toBe(true);
  });

  it("预检缺文件或错误码集合漂移时该工程剔除", async () => {
    const evalRoot = await evalRootDir();
    const manifest = manifestOf([
      projectJson("p1", ["src/a.ts"]),
      projectJson("p2", ["src/b.ts"]),
    ]);
    const runner = new FakeEvalRunner({
      diagnostics: diagnosticsFor(manifest, {
        p1: "src/a.ts(1,1): error TS9999: 错误码漂移\n",
        p2: "src/other.ts(1,1): error TS2322: 缺少清单文件\n",
      }),
    });
    const workspace = new FakeWorkspace();

    const record = await runBatchProjects(
      deps(evalRoot, { projects: manifest, runner, workspace }),
      { manifest, only: [], budgetTokens: 1_000, skip: [] },
      batchRecordOf(manifest),
    );

    expect(record.projects[0]!.runs[0]!.outcome).toBe("infrastructure_error");
    expect(record.projects[0]!.runs[0]!.message).toContain("错误码集合不一致");
    expect(record.projects[1]!.runs[0]!.outcome).toBe("infrastructure_error");
    expect(record.projects[1]!.runs[0]!.message).toContain("缺少清单文件");
    expect(workspace.opened).toEqual([]);
  });

  it("预检只比较文件集合与错误码集合，忽略行号、列号、消息与条数", async () => {
    const evalRoot = await evalRootDir();
    const manifest = manifestOf([projectJson("p1", ["src/a.ts"])]);
    const runner = new FakeEvalRunner({
      diagnostics: () =>
        [
          "src/a.ts(99,7): error TS2322: 换了行号列号与消息",
          "src/a.ts(100,8): error TS2322: 同一文件多一条同码诊断",
          "",
        ].join("\n"),
    });

    const record = await runBatchProjects(
      deps(evalRoot, { projects: manifest, runner }),
      { manifest, only: [], budgetTokens: 1_000, skip: [] },
      batchRecordOf(manifest),
    );

    expect(record.projects[0]!.runs[0]!.outcome).toBe("completed");
  });
});

describe("harness: 逐工程运行与重跑", () => {
  it("每个工程一次 run，事件与快照落在克隆内的独立 run 目录", async () => {
    const evalRoot = await evalRootDir();
    const manifest = manifestOf([
      projectJson("p1", ["src/a.ts"]),
      projectJson("p2", ["src/b.ts", "src/c.ts"]),
    ]);

    const record = await runBatchProjects(
      deps(evalRoot, { projects: manifest }),
      { manifest, only: [], budgetTokens: 1_000, skip: [] },
      batchRecordOf(manifest),
    );

    for (const project of record.projects) {
      expect(project.runs).toHaveLength(1);
      const run = project.runs[0]!;
      expect(run.eventsPath).toBe(
        `repos/${project.projectId}/.supervisor/runs/${run.runId}/events.jsonl`,
      );
      expect(run.snapshotPath).toBe(
        `repos/${project.projectId}/.supervisor/runs/${run.runId}/state.json`,
      );
      const events = await readFile(join(evalRoot, run.eventsPath), "utf8");
      expect(events).toContain('"kind":"run.started"');
      const snapshot = JSON.parse(await readFile(join(evalRoot, run.snapshotPath), "utf8")) as {
        taskOrder: string[];
      };
      expect(snapshot.taskOrder).toHaveLength(project.projectId === "p1" ? 1 : 2);
    }
  });

  it("--only 以新 run 重跑整工程，旧 run 保留在批次索引", async () => {
    const evalRoot = await evalRootDir();
    const manifest = manifestOf([
      projectJson("p1", ["src/a.ts"]),
      projectJson("p2", ["src/b.ts"]),
    ]);
    const shared = deps(evalRoot, { projects: manifest });

    const first = await runBatchProjects(
      shared,
      { manifest, only: [], budgetTokens: 1_000, skip: [] },
      batchRecordOf(manifest),
    );
    const second = await runBatchProjects(
      shared,
      { manifest, only: ["p1"], budgetTokens: 1_000, skip: [] },
      first,
    );

    expect(second.projects[0]!.runs).toHaveLength(2);
    expect(second.projects[0]!.runs[0]!.runId).not.toBe(second.projects[0]!.runs[1]!.runId);
    expect(second.projects[1]!.runs).toHaveLength(1);
  });

  it("引擎失败只影响该工程，批次继续处理其余工程", async () => {
    const evalRoot = await evalRootDir();
    const manifest = manifestOf([
      projectJson("p1", ["src/a.ts"]),
      projectJson("p2", ["src/b.ts"]),
    ]);
    const workspace = new FakeWorkspace({ openFailsFor: ["p1"] });

    const record = await runBatchProjects(
      deps(evalRoot, { projects: manifest, workspace }),
      { manifest, only: [], budgetTokens: 1_000, skip: [] },
      batchRecordOf(manifest),
    );

    expect(record.projects[0]!.runs[0]!.outcome).toBe("infrastructure_error");
    expect(record.projects[0]!.runs[0]!.message).toContain("workspace_open_failed");
    expect(record.projects[1]!.runs[0]!.outcome).toBe("completed");
  });

  it("预算耗尽的任务让该工程未完成，剩余任务保持待跑", async () => {
    const evalRoot = await evalRootDir();
    const manifest = manifestOf([projectJson("p1", ["src/a.ts", "src/d.ts"])]);

    const record = await runBatchProjects(
      deps(evalRoot, {
        projects: manifest,
        budgetWorkerUsage: { inputTokens: 900, outputTokens: 200 },
      }),
      { manifest, only: [], budgetTokens: 1_000, skip: [] },
      batchRecordOf(manifest),
    );

    expect(record.projects[0]!.runs[0]!.stopReason).toBe("budget_exhausted");
    expect(record.projects[0]!.runs[0]!.counts.pending).toBe(1);
  });
});
