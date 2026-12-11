import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../cli";

const require = createRequire(import.meta.url);
const tscBin = require.resolve("typescript/bin/tsc");

const created: string[] = [];

function quote(value: string): string {
  return `"${value}"`;
}

const tscCommand = `${quote(process.execPath)} ${quote(tscBin)} --noEmit`;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

beforeEach(() => {
  vi.stubEnv("SUPERVISOR_INTENT_BASE_URL", "https://intent.example.com/v1");
  vi.stubEnv("SUPERVISOR_INTENT_API_KEY", "intent-key");
  vi.stubEnv("SUPERVISOR_INTENT_MODEL", "intent-model");
  vi.stubGlobal("fetch", async () => ({
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { content: "通过" } }] }),
  }));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createRepo(): Promise<string> {
  const root = await tempDir("supervisor-e2e-");
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Supervisor E2E"]);
  git(root, ["config", "user.email", "supervisor-e2e@example.com"]);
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

function statusPorcelain(root: string): string[] {
  return git(root, ["status", "--porcelain"])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

// 目标仓库未预置任何 ignore 规则：除产物目录外出现任何条目都算污染主工作区。
function expectNoWorkspacePollution(root: string): void {
  expect(statusPorcelain(root)).toEqual(["?? .supervisor/"]);
}

async function writePlan(responses: unknown[]): Promise<string> {
  const dir = await tempDir("supervisor-plan-");
  const path = join(dir, "plan.json");
  await writeFile(path, JSON.stringify({ responses }), "utf8");
  return path;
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

const COMMENT_DIFF = [
  "diff --git a/broken.ts b/broken.ts",
  "--- a/broken.ts",
  "+++ b/broken.ts",
  "@@ -1 +1,2 @@",
  "+// only a comment",
  ' export const a: number = "not a number";',
  "",
].join("\n");

async function run(root: string, planPath: string): Promise<number> {
  return main([
    "run",
    "--repo",
    root,
    "--command",
    tscCommand,
    "--base-ref",
    "HEAD",
    "--worker",
    "scripted",
    "--plan",
    planPath,
  ]);
}

async function readEvents(root: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(join(root, ".supervisor", "events.jsonl"), "utf8");
  return raw
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("cli run: 端到端单任务闭环", () => {  it(
    "修复成功：退出码 0、产物分支可检出、主工作区无源码污染、事件含五类且 seq 单调",
    async () => {
      const root = await createRepo();
      const planPath = await writePlan([
        {
          taskId: "broken.ts",
          attemptNo: 1,
          response: { kind: "patch", diff: FIX_DIFF, changedFiles: ["broken.ts"] },
        },
      ]);

      const code = await run(root, planPath);

      expect(code).toBe(0);

      const branches = git(root, ["branch", "--list", "supervisor/*"]);
      expect(branches).toContain("supervisor/");
      expect(branches.replace(/\s+/g, "")).toMatch(/^supervisor\//m);

      expectNoWorkspacePollution(root);

      const events = await readEvents(root);
      const kinds = new Set(events.map((event) => event.kind));
      for (const kind of [
        "run.started",
        "task.started",
        "verdict.recorded",
        "task.finished",
        "run.stopped",
      ]) {
        expect(kinds.has(kind)).toBe(true);
      }
      expect(events[0]?.kind).toBe("run.started");
      expect(events.at(-1)?.kind).toBe("run.stopped");
      for (let index = 0; index < events.length; index += 1) {
        expect(events[index]?.seq).toBe(index + 1);
      }
      expect(events.at(-1)).toMatchObject({ status: "succeeded", stopReason: "queue_empty" });
    },
    120_000,
  );

  it(
    "目标仓库未预置 .gitignore：运行后主工作区无源码污染，产物分支只含目标文件",
    async () => {
      const root = await createRepo();
      const baseCommit = git(root, ["rev-parse", "HEAD"]).trim();
      const planPath = await writePlan([
        {
          taskId: "broken.ts",
          attemptNo: 1,
          response: { kind: "patch", diff: FIX_DIFF, changedFiles: ["broken.ts"] },
        },
      ]);

      const code = await run(root, planPath);

      expect(code).toBe(0);
      expectNoWorkspacePollution(root);

      const events = await readEvents(root);
      const branch = `supervisor/${eventRunId(events)}`;
      const changed = git(root, ["diff", "--name-only", baseCommit, branch])
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      expect(changed).toEqual(["broken.ts"]);
    },
    120_000,
  );

  it(
    "修复无效：失败补丁不进已验收，退出码 1",
    async () => {
      const root = await createRepo();
      const planPath = await writePlan([
        {
          taskId: "broken.ts",
          attemptNo: 1,
          response: { kind: "patch", diff: COMMENT_DIFF, changedFiles: ["broken.ts"] },
        },
        {
          taskId: "broken.ts",
          attemptNo: 2,
          response: { kind: "patch", diff: COMMENT_DIFF, changedFiles: ["broken.ts"] },
        },
      ]);

      const code = await run(root, planPath);

      expect(code).toBe(1);
      expectNoWorkspacePollution(root);

      const events = await readEvents(root);
      const stopped = events.at(-1);
      expect(stopped).toMatchObject({ kind: "run.stopped", status: "failed" });
      if (stopped?.kind === "run.stopped") {
        expect(stopped.acceptedPatchIds).toEqual([]);
      }
      const finished = events.find((event) => event.kind === "task.finished");
      expect(finished).toMatchObject({ status: "failed", taskStopReason: "same_error_twice" });
    },
    120_000,
  );
});

describe("cli run: 需人介入", () => {
  it(
    "执行方 blocked：退出码 2、run.stopped 为 needs_human、任务原因 worker_blocked 且主工作区无源码污染",
    async () => {
      const root = await createRepo();
      const planPath = await writePlan([
        {
          taskId: "broken.ts",
          attemptNo: 1,
          response: { kind: "blocked", reason: "需要人确认接口契约" },
        },
      ]);

      const code = await run(root, planPath);

      expect(code).toBe(2);
      expectNoWorkspacePollution(root);

      const events = await readEvents(root);
      expect(events.at(-1)).toMatchObject({
        kind: "run.stopped",
        status: "needs_human",
        stopReason: "queue_empty",
      });
      const finished = events.find((event) => event.kind === "task.finished");
      expect(finished).toMatchObject({ status: "needs_human", taskStopReason: "worker_blocked" });
    },
    120_000,
  );
});

function tscOutput(cwd: string): string {
  const result = spawnSync(process.execPath, [tscBin, "--noEmit"], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  return `${result.stdout || ""}${result.stderr || ""}`;
}

async function createMultiRepo(): Promise<string> {
  const root = await tempDir("supervisor-e2e-multi-");
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Supervisor E2E"]);
  git(root, ["config", "user.email", "supervisor-e2e@example.com"]);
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
  await writeFile(join(root, "broken-a.ts"), 'export const a: number = "not a number";\n', "utf8");
  await writeFile(join(root, "broken-b.ts"), 'export const b: number = "also not a number";\n', "utf8");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "initial"]);
  return root;
}

const FIX_A = [
  "diff --git a/broken-a.ts b/broken-a.ts",
  "--- a/broken-a.ts",
  "+++ b/broken-a.ts",
  "@@ -1 +1 @@",
  '-export const a: number = "not a number";',
  "+export const a: number = 42;",
  "",
].join("\n");

const FIX_B = [
  "diff --git a/broken-b.ts b/broken-b.ts",
  "--- a/broken-b.ts",
  "+++ b/broken-b.ts",
  "@@ -1 +1 @@",
  '-export const b: number = "also not a number";',
  "+export const b: number = 7;",
  "",
].join("\n");

const COMMENT_A = [
  "diff --git a/broken-a.ts b/broken-a.ts",
  "--- a/broken-a.ts",
  "+++ b/broken-a.ts",
  "@@ -1 +1,2 @@",
  "+// only a comment",
  ' export const a: number = "not a number";',
  "",
].join("\n");

function eventRunId(events: Array<Record<string, unknown>>): string {
  const runId = events[0]?.runId;
  if (typeof runId !== "string") {
    throw new Error("事件缺少 runId");
  }
  return runId;
}

describe("cli run: 端到端多任务串行", () => {
  it(
    "全部修复成功：退出码 0、产物分支可检出且 tsc 无诊断、仅改目标文件、主工作区无源码污染",
    async () => {
      const root = await createMultiRepo();
      const baseCommit = git(root, ["rev-parse", "HEAD"]).trim();
      const baselineOutput = tscOutput(root);
      expect(baselineOutput).toContain("TS2322");
      expect(baselineOutput).toContain("broken-a.ts");
      expect(baselineOutput).toContain("broken-b.ts");

      const planPath = await writePlan([
        {
          taskId: "broken-a.ts",
          attemptNo: 1,
          response: { kind: "patch", diff: FIX_A, changedFiles: ["broken-a.ts"] },
        },
        {
          taskId: "broken-b.ts",
          attemptNo: 1,
          response: { kind: "patch", diff: FIX_B, changedFiles: ["broken-b.ts"] },
        },
      ]);

      const code = await run(root, planPath);
      expect(code).toBe(0);
      expectNoWorkspacePollution(root);

      const events = await readEvents(root);
      const kinds = new Set(events.map((event) => event.kind));
      for (const kind of [
        "run.started",
        "task.started",
        "verdict.recorded",
        "task.finished",
        "run.stopped",
      ]) {
        expect(kinds.has(kind)).toBe(true);
      }
      expect(events[0]?.kind).toBe("run.started");
      expect(events.at(-1)?.kind).toBe("run.stopped");
      for (let index = 0; index < events.length; index += 1) {
        expect(events[index]?.seq).toBe(index + 1);
      }
      expect(events.at(-1)).toMatchObject({
        status: "succeeded",
        stopReason: "queue_empty",
        finalCheck: { ran: true, ok: true, errorCount: 0 },
      });

      const branch = `supervisor/${eventRunId(events)}`;
      expect(git(root, ["rev-parse", "--verify", branch]).trim()).not.toBe("");

      const changed = git(root, ["diff", "--name-only", baseCommit, branch])
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .sort();
      expect(changed).toEqual(["broken-a.ts", "broken-b.ts"]);

      const checkoutParent = await tempDir("supervisor-artifact-");
      const checkout = join(checkoutParent, "wt");
      git(root, ["worktree", "add", "--detach", checkout, branch]);
      expect(tscOutput(checkout).trim()).toBe("");
    },
    120_000,
  );

  it(
    "一个任务失败另一个成功：退出码 1、失败补丁不进入已验收、成功补丁保留在产物分支",
    async () => {
      const root = await createMultiRepo();
      const planPath = await writePlan([
        {
          taskId: "broken-a.ts",
          attemptNo: 1,
          response: { kind: "patch", diff: COMMENT_A, changedFiles: ["broken-a.ts"] },
        },
        {
          taskId: "broken-a.ts",
          attemptNo: 2,
          response: { kind: "patch", diff: COMMENT_A, changedFiles: ["broken-a.ts"] },
        },
        {
          taskId: "broken-b.ts",
          attemptNo: 1,
          response: { kind: "patch", diff: FIX_B, changedFiles: ["broken-b.ts"] },
        },
      ]);

      const code = await run(root, planPath);
      expect(code).toBe(1);
      expectNoWorkspacePollution(root);

      const events = await readEvents(root);
      const stopped = events.at(-1);
      expect(stopped).toMatchObject({ kind: "run.stopped", status: "failed" });
      expect((stopped?.acceptedPatchIds as unknown[]).length).toBe(1);

      const finished = events.filter((event) => event.kind === "task.finished");
      expect(finished).toMatchObject([
        { taskId: "broken-a.ts", status: "failed", taskStopReason: "same_error_twice" },
        { taskId: "broken-b.ts", status: "succeeded" },
      ]);

      const branch = `supervisor/${eventRunId(events)}`;
      expect(git(root, ["show", `${branch}:broken-b.ts`])).toContain(
        "export const b: number = 7;",
      );
      expect(git(root, ["show", `${branch}:broken-a.ts`])).toContain('"not a number"');
    },
    120_000,
  );
});
