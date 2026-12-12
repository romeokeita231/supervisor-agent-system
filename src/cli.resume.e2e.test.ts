import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const tscBin = require.resolve("typescript/bin/tsc");

const CLI_PATH = fileURLToPath(new URL("./cli.ts", import.meta.url));
const PROJECT_ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));

const TSC_COMMAND = `"${process.execPath}" "${tscBin}" --noEmit`;

const BULK_LINES = 6_000;
const INTENT_DELAY_MS = 1_500;
const POLL_INTERVAL_MS = 50;
const KILL_WAIT_TIMEOUT_MS = 90_000;
const EXIT_WAIT_TIMEOUT_MS = 150_000;

const createdDirs: string[] = [];
const servers: Server[] = [];
const children = new Set<ChildProcess>();

function delay(ms: number): Promise<void> {
  return new Promise((settle) => setTimeout(() => settle(), ms));
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

async function removeDir(path: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch {
      await delay(200);
    }
  }
  await rm(path, { recursive: true, force: true }).catch(() => undefined);
}

function registeredWorktrees(repo: string): string[] {
  try {
    return execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length).trim())
      .filter((path) => path.length > 0 && resolve(path) !== resolve(repo));
  } catch {
    return [];
  }
}

afterEach(async () => {
  for (const child of children) {
    killTree(child);
  }
  children.clear();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((settle) => server.close(() => settle()));
  }
  for (const dir of createdDirs.splice(0)) {
    for (const worktree of registeredWorktrees(dir)) {
      await removeDir(worktree);
    }
    await removeDir(dir);
  }
});

interface LoggedEvent {
  seq?: number;
  runId?: string;
  kind?: string;
  taskId?: string | null;
  attemptNo?: number;
  source?: string;
  inputTokens?: number;
  outputTokens?: number;
  skippedTasks?: number;
  attempts?: number;
  status?: string;
  stopReason?: string | null;
  budget?: { used?: number };
}

interface SnapshotTask {
  status?: string;
  attemptCount?: number;
  consecutiveSameErrorCount?: number;
  lastErrorSignature?: string | null;
}

interface Snapshot {
  runId?: string;
  status?: string;
  lastSeq?: number;
  tasks?: Record<string, SnapshotTask>;
}

function eventLogPath(repo: string): string {
  return join(repo, ".supervisor", "events.jsonl");
}

function runsRoot(repo: string): string {
  return join(repo, ".supervisor", "runs");
}

async function readEvents(repo: string): Promise<LoggedEvent[]> {
  let raw: string;
  try {
    raw = await readFile(eventLogPath(repo), "utf8");
  } catch {
    return [];
  }
  const events: LoggedEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    try {
      events.push(JSON.parse(line) as LoggedEvent);
    } catch {
      // 被杀进程可能留下未写完的尾行，忽略即可
      break;
    }
  }
  return events;
}

function firstEvent(events: LoggedEvent[]): LoggedEvent | undefined {
  return events[0];
}

async function readSnapshot(repo: string): Promise<Snapshot | null> {
  let names: string[];
  try {
    names = await readdir(runsRoot(repo));
  } catch {
    return null;
  }
  if (names.length !== 1) return null;
  try {
    const raw = await readFile(join(runsRoot(repo), names[0]!, "state.json"), "utf8");
    return JSON.parse(raw) as Snapshot;
  } catch {
    return null;
  }
}

async function describeState(repo: string, extra: string): Promise<string> {
  const events = await readEvents(repo);
  const snapshot = await readSnapshot(repo);
  const timeline = events
    .map(
      (event) =>
        `${String(event.seq)}:${String(event.kind)}` +
        (event.taskId === undefined ? "" : `:${String(event.taskId)}#${String(event.attemptNo)}`),
    )
    .join(", ");
  const tasks =
    snapshot === null
      ? "无"
      : Object.entries(snapshot.tasks ?? {})
          .map(([id, task]) => `${id}=${String(task.status)}/${String(task.attemptCount)}`)
          .join(", ");
  return [
    `事件(${events.length}): ${timeline}`,
    `快照: ${
      snapshot === null
        ? "无"
        : `status=${String(snapshot.status)} lastSeq=${String(snapshot.lastSeq)} tasks[${tasks}]`
    }`,
    extra,
  ].join("\n");
}

async function waitFor(
  label: string,
  check: () => Promise<boolean>,
  timeoutMs: number,
  diagnose: () => Promise<string>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(`等待超时: ${label}\n${await diagnose()}`);
}

function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    return;
  }
  child.kill("SIGKILL");
}

interface SupervisorRun {
  child: ChildProcess;
  output: () => { stdout: string; stderr: string };
  exited: Promise<void>;
}

function spawnSupervisor(options: {
  repo: string;
  planPath: string;
  intentBaseUrl: string;
  resumeRunId?: string;
}): SupervisorRun {
  const args = [
    "--import",
    "tsx",
    CLI_PATH,
    "run",
    "--repo",
    options.repo,
    "--command",
    TSC_COMMAND,
    "--base-ref",
    "HEAD",
    "--worker",
    "scripted",
    "--plan",
    options.planPath,
  ];
  if (options.resumeRunId !== undefined) {
    args.push("--resume", options.resumeRunId);
  }

  const child = spawn(process.execPath, args, {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      SUPERVISOR_INTENT_BASE_URL: `${options.intentBaseUrl}/v1`,
      SUPERVISOR_INTENT_API_KEY: "intent-key",
      SUPERVISOR_INTENT_MODEL: "intent-model",
    },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const exited = new Promise<void>((settle) => {
    child.once("exit", () => settle());
  });
  void exited.then(() => children.delete(child));

  return { child, output: () => ({ stdout, stderr }), exited };
}

async function waitExitCode(run: SupervisorRun, timeoutMs: number): Promise<number | null> {
  await Promise.race([run.exited, delay(timeoutMs)]);
  return run.child.exitCode;
}

async function startIntentServer(): Promise<string> {
  const server = createServer((request, response) => {
    request.on("data", () => undefined);
    request.on("end", () => {
      setTimeout(() => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ choices: [{ message: { content: "通过" } }] }));
      }, INTENT_DELAY_MS);
    });
  });
  servers.push(server);
  await new Promise<void>((settle, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => settle());
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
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

async function createRepo(): Promise<{ root: string; baseCommit: string }> {
  const root = await tempDir("supervisor-resume-e2e-");
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Supervisor Resume E2E"]);
  git(root, ["config", "user.email", "resume-e2e@example.com"]);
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
  await writeFile(
    join(root, "broken-b.ts"),
    'export const b: number = "also not a number";\n',
    "utf8",
  );
  const bulk = Array.from(
    { length: BULK_LINES },
    (_, index) => `export const v${index}: number = ${index};`,
  ).join("\n");
  await writeFile(join(root, "bulk.ts"), `${bulk}\n`, "utf8");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "initial"]);
  return { root, baseCommit: git(root, ["rev-parse", "HEAD"]).trim() };
}

async function writePlan(): Promise<string> {
  const usage = { inputTokens: 10, outputTokens: 5 };
  const responses = [
    {
      taskId: "broken-a.ts",
      attemptNo: 1,
      response: { kind: "patch", diff: FIX_A, changedFiles: ["broken-a.ts"], usage },
    },
    {
      taskId: "broken-a.ts",
      attemptNo: 2,
      response: { kind: "patch", diff: FIX_A, changedFiles: ["broken-a.ts"], usage },
    },
    {
      taskId: "broken-b.ts",
      attemptNo: 1,
      response: { kind: "patch", diff: FIX_B, changedFiles: ["broken-b.ts"], usage },
    },
    {
      taskId: "broken-b.ts",
      attemptNo: 2,
      response: { kind: "patch", diff: FIX_B, changedFiles: ["broken-b.ts"], usage },
    },
  ];
  const dir = await tempDir("supervisor-resume-plan-");
  const path = join(dir, "plan.json");
  await writeFile(path, JSON.stringify({ responses }), "utf8");
  return path;
}

async function waitRunStarted(repo: string, extra: () => string): Promise<string> {
  const seen: { runId: string | null } = { runId: null };
  await waitFor(
    "等待 run.started 落盘",
    async () => {
      const first = firstEvent(await readEvents(repo));
      if (first === undefined || first.kind !== "run.started") return false;
      if (typeof first.runId !== "string") return false;
      seen.runId = first.runId;
      return true;
    },
    KILL_WAIT_TIMEOUT_MS,
    () => describeState(repo, extra()),
  );
  if (seen.runId === null) throw new Error("run.started 事件缺少 runId");
  return seen.runId;
}

// 等到目标尝试的执行方预算事件已落盘（事件与快照都确认），此时进程仍在执行后续校验。
async function waitWorkerBudgetPersisted(
  repo: string,
  taskId: string,
  attemptNo: number,
  extra: () => string,
): Promise<void> {
  await waitFor(
    `等待 ${taskId} 第 ${attemptNo} 次尝试的执行方预算事件已落盘`,
    async () => {
      const recorded = (await readEvents(repo)).find(
        (event) =>
          event.kind === "budget.recorded" &&
          event.source === "worker" &&
          event.taskId === taskId &&
          event.attemptNo === attemptNo,
      );
      if (recorded === undefined) return false;
      const snapshot = await readSnapshot(repo);
      if (snapshot === null) return false;
      if (snapshot.lastSeq === undefined || recorded.seq === undefined) return false;
      if (snapshot.lastSeq < recorded.seq) return false;
      const task = snapshot.tasks?.[taskId];
      return task !== undefined && task.attemptCount === attemptNo;
    },
    KILL_WAIT_TIMEOUT_MS,
    () => describeState(repo, extra()),
  );
}

function processExtra(run: SupervisorRun): string {
  const { stdout, stderr } = run.output();
  return `子进程 exitCode=${String(run.child.exitCode)} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`;
}

async function requireAlive(repo: string, run: SupervisorRun, label: string): Promise<void> {
  if (run.child.exitCode !== null) {
    throw new Error(`${label}：子进程已退出，无法在任务执行中杀进程\n${await describeState(repo, processExtra(run))}`);
  }
}

async function killAndSettle(repo: string, run: SupervisorRun, label: string): Promise<void> {
  await requireAlive(repo, run, label);
  killTree(run.child);
  await Promise.race([run.exited, delay(EXIT_WAIT_TIMEOUT_MS)]);
  // 等待残余子进程释放工作区文件句柄
  await delay(300);
}

describe("cli resume: 杀进程续跑", () => {
  it(
    "连续两次杀进程后恢复跑完：单条 run.started、两条 run.resumed、seq 连续、尝试接续、补丁不重复提交",
    async () => {
      const { root, baseCommit } = await createRepo();
      const planPath = await writePlan();
      const intentBaseUrl = await startIntentServer();

      const first = spawnSupervisor({ repo: root, planPath, intentBaseUrl });
      const runId = await waitRunStarted(root, () => processExtra(first));
      await waitWorkerBudgetPersisted(root, "broken-a.ts", 1, () => processExtra(first));
      await killAndSettle(root, first, "第一次杀进程");

      const crashed = (await readSnapshot(root))?.tasks?.["broken-a.ts"];
      expect(crashed).toMatchObject({
        status: "running",
        attemptCount: 1,
        consecutiveSameErrorCount: 0,
        lastErrorSignature: null,
      });

      const second = spawnSupervisor({ repo: root, planPath, intentBaseUrl, resumeRunId: runId });
      await waitWorkerBudgetPersisted(root, "broken-b.ts", 1, () => processExtra(second));
      await killAndSettle(root, second, "第二次杀进程");

      const third = spawnSupervisor({ repo: root, planPath, intentBaseUrl, resumeRunId: runId });
      const code = await waitExitCode(third, EXIT_WAIT_TIMEOUT_MS);
      expect(code, await describeState(root, processExtra(third))).toBe(0);

      const events = await readEvents(root);

      expect(events.filter((event) => event.kind === "run.started")).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: "run.started", runId });

      const resumed = events.filter((event) => event.kind === "run.resumed");
      expect(resumed.map((event) => [event.taskId, event.attemptNo, event.skippedTasks])).toEqual([
        ["broken-a.ts", 2, 0],
        ["broken-b.ts", 2, 1],
      ]);

      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));

      expect(
        events
          .filter((event) => event.kind === "task.started")
          .map((event) => `${String(event.taskId)}#${String(event.attemptNo)}`),
      ).toEqual(["broken-a.ts#1", "broken-a.ts#2", "broken-b.ts#1", "broken-b.ts#2"]);

      expect(
        events
          .filter((event) => event.kind === "task.finished")
          .map((event) => [event.taskId, event.status, event.attempts]),
      ).toEqual([
        ["broken-a.ts", "succeeded", 2],
        ["broken-b.ts", "succeeded", 2],
      ]);

      const recordedTotal = events
        .filter((event) => event.kind === "budget.recorded")
        .reduce((sum, event) => sum + (event.inputTokens ?? 0) + (event.outputTokens ?? 0), 0);
      expect(recordedTotal).toBeGreaterThan(0);
      expect(events.at(-1)).toMatchObject({
        kind: "run.stopped",
        status: "succeeded",
        stopReason: "queue_empty",
        budget: { used: recordedTotal },
      });

      const branches = git(root, ["branch", "--list", "supervisor/*"])
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      expect(branches).toHaveLength(1);
      expect(branches[0]).toContain(`supervisor/${runId}`);
      expect(
        Number(git(root, ["rev-list", "--count", `${baseCommit}..supervisor/${runId}`]).trim()),
      ).toBe(2);

      const finalOutput = third.output();
      expect(finalOutput.stdout).toContain("恢复摘要");
      expect(finalOutput.stdout).toContain("接续任务 broken-b.ts");
      expect(finalOutput.stdout).toContain("尝试序号 2");
      expect(finalOutput.stdout).toContain("跳过任务数 1");
    },
    180_000,
  );
});

describe("cli resume: 已终态运行拒绝恢复", () => {
  it(
    "运行结束后再 --resume：退出码 2、stderr 说明原因、事件文件不增长",
    async () => {
      const { root } = await createRepo();
      const planPath = await writePlan();
      const intentBaseUrl = await startIntentServer();

      const completed = spawnSupervisor({ repo: root, planPath, intentBaseUrl });
      const code = await waitExitCode(completed, EXIT_WAIT_TIMEOUT_MS);
      expect(code, await describeState(root, processExtra(completed))).toBe(0);

      const events = await readEvents(root);
      const first = firstEvent(events);
      expect(first?.kind).toBe("run.started");
      const runId = first?.runId;
      if (runId === undefined) throw new Error("run.started 事件缺少 runId");

      const sizeBefore = (await readFile(eventLogPath(root))).length;

      const resumed = spawnSupervisor({ repo: root, planPath, intentBaseUrl, resumeRunId: runId });
      const resumedCode = await waitExitCode(resumed, EXIT_WAIT_TIMEOUT_MS);
      expect(resumedCode, await describeState(root, processExtra(resumed))).toBe(2);
      expect(resumed.output().stderr).toContain("快照已终结");
      expect((await readFile(eventLogPath(root))).length).toBe(sizeBefore);
    },
    180_000,
  );
});
