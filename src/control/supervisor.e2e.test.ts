import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

afterEach(async () => {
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
  await writeFile(join(root, ".gitignore"), ".supervisor/\n", "utf8");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "initial"]);
  return root;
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

describe("cli run: 端到端单任务闭环", () => {
  it(
    "修复成功：退出码 0、产物分支可检出、主仓库干净、事件含五类且 seq 单调",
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

      expect(git(root, ["status", "--porcelain"]).trim()).toBe("");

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
      expect(git(root, ["status", "--porcelain"]).trim()).toBe("");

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
