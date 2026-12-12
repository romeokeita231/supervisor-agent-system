import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Event } from "../contracts/event";
import type { RunState } from "../contracts/state";
import { createFileStateStore, createMemoryStateStore } from "./state";

const created: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "state-store-"));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function initialState(status: RunState["status"] = "running"): RunState {
  return {
    runId: "run-1",
    status,
    autonomy: "L3",
    repoRoot: "C:/repo",
    command: { command: "npx", args: ["tsc", "--noEmit"], cwd: "C:/repo" },
    baseline: { diagnostics: [], errorCodes: [] },
    taskOrder: ["src/a.ts"],
    tasks: {
      "src/a.ts": {
        id: "src/a.ts",
        plan: { taskId: "src/a.ts", files: ["src/a.ts"], targetDiagnostics: [] },
        status: "pending",
        attemptCount: 0,
        consecutiveSameErrorCount: 0,
        lastErrorSignature: null,
        acceptedPatchIds: [],
        taskStopReason: null,
        feedback: [],
      },
    },
    currentTaskId: null,
    totalAttempts: 0,
    stopReason: null,
    budget: { limit: null, usedTokens: 0, estimated: false },
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: null,
    lastSeq: 0,
  };
}

function runStarted(): Event {
  return {
    seq: 1,
    runId: "run-1",
    at: "2026-01-01T00:00:00.000Z",
    kind: "run.started",
    autonomy: "L3",
    repoRoot: "C:/repo",
    command: { command: "npx", args: ["tsc", "--noEmit"], cwd: "C:/repo" },
    taskCount: 1,
  };
}

function taskStarted(seq: number): Event {
  return {
    seq,
    runId: "run-1",
    at: "2026-01-01T00:00:01.000Z",
    kind: "task.started",
    taskId: "src/a.ts",
    attemptNo: 1,
    files: ["src/a.ts"],
    targetErrorCount: 1,
  };
}

function runStopped(seq: number): Event {
  return {
    seq,
    runId: "run-1",
    at: "2026-01-01T00:00:02.000Z",
    kind: "run.stopped",
    status: "succeeded",
    stopReason: "queue_empty",
    counts: { succeeded: 1, failed: 0, needsHuman: 0, pending: 0 },
    totalAttempts: 1,
    finalCheck: { ran: false, ok: true, errorCount: 0 },
    acceptedPatchIds: [],
    artifact: { kind: "branch", ref: "supervisor/run-1" },
  };
}

describe("state store: state", () => {
  it("read 返回初始状态的副本，外部改动不会污染内部状态", async () => {
    const store = createMemoryStateStore(initialState(), join(await tempDir(), "events.jsonl"));

    const first = await store.read();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.status).toBe("running");

    first.value.status = "failed";
    first.value.tasks["src/a.ts"]!.status = "failed";

    const second = await store.read();
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.status).toBe("running");
    expect(second.value.tasks["src/a.ts"]!.status).toBe("pending");
  });

  it("write 以整对象替换状态，随后 read 返回新状态", async () => {
    const store = createMemoryStateStore(initialState(), join(await tempDir(), "events.jsonl"));

    const next = initialState("failed");
    next.totalAttempts = 2;
    const written = await store.write(next);
    expect(written.ok).toBe(true);

    const read = await store.read();
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.status).toBe("failed");
    expect(read.value.totalAttempts).toBe(2);
  });
});

describe("state store: event log", () => {
  it("appendEvent 以 JSONL 逐行追加，顺序与内容可逐行解析", async () => {
    const dir = await tempDir();
    const eventLogPath = join(dir, "nested", "deep", "events.jsonl");
    const store = createMemoryStateStore(initialState(), eventLogPath);

    expect((await store.appendEvent(runStarted())).ok).toBe(true);
    expect((await store.appendEvent(taskStarted(2))).ok).toBe(true);
    expect((await store.appendEvent(runStopped(3))).ok).toBe(true);

    const raw = await readFile(eventLogPath, "utf8");
    const lines = raw.split("\n");
    expect(lines.at(-1)).toBe("");
    const parsed = lines.slice(0, -1).map((line) => JSON.parse(line) as Event);

    expect(parsed.map((event) => event.kind)).toEqual([
      "run.started",
      "task.started",
      "run.stopped",
    ]);
    expect(parsed.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(parsed[1]).toMatchObject({ kind: "task.started", taskId: "src/a.ts", attemptNo: 1 });
  });

  it("追加到已存在的日志时保留先前内容", async () => {
    const dir = await tempDir();
    const eventLogPath = join(dir, "events.jsonl");
    const store = createMemoryStateStore(initialState(), eventLogPath);

    await store.appendEvent(runStarted());
    await store.appendEvent(taskStarted(2));

    const lines = (await readFile(eventLogPath, "utf8")).trimEnd().split("\n");
    expect(lines).toHaveLength(2);
  });
});

function snapshotPathOf(runsRoot: string, runId: string): string {
  return join(runsRoot, runId, "state.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keyPaths(value: unknown, prefix: string[] = []): string[][] {
  if (!isPlainObject(value)) return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const path = [...prefix, key];
    return [path, ...keyPaths(child, path)];
  });
}

function deleteAt(target: Record<string, unknown>, path: string[]): void {
  const parent = path
    .slice(0, -1)
    .reduce<Record<string, unknown>>(
      (cursor, key) => cursor[key] as Record<string, unknown>,
      target,
    );
  delete parent[path.at(-1)!];
}

describe("file state store: 快照读写", () => {
  it("write 后 read 与写入内容深度相等，含 lastSeq 与 feedback", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const store = createFileStateStore({
      runsRoot,
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-1",
    });

    const next = initialState();
    next.lastSeq = 7;
    next.tasks["src/a.ts"]!.feedback = ["先处理类型错误", "再补测试"];
    next.budget = { limit: 1000, usedTokens: 10, estimated: false };

    expect((await store.write(next)).ok).toBe(true);

    const read = await store.read();
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value).toEqual(next);
    expect(read.value.lastSeq).toBe(7);
    expect(read.value.tasks["src/a.ts"]!.feedback).toEqual(["先处理类型错误", "再补测试"]);
  });

  it("写入失败时返回 write_failed，旧快照完整且不残留临时文件", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const store = createFileStateStore({
      runsRoot,
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-1",
    });
    const snapshotPath = snapshotPathOf(runsRoot, "run-1");
    const runDir = join(runsRoot, "run-1");

    const first = initialState();
    first.lastSeq = 3;
    expect((await store.write(first)).ok).toBe(true);

    const second = initialState("failed");
    second.lastSeq = 9;

    if (process.platform === "win32") {
      // Windows 上把目标文件设为只读会让 rename 覆盖失败（EPERM）。
      await chmod(snapshotPath, 0o444);
      try {
        const written = await store.write(second);

        expect(written.ok).toBe(false);
        if (written.ok) return;
        expect(written.error.code).toBe("write_failed");

        const onDisk = JSON.parse(await readFile(snapshotPath, "utf8")) as RunState;
        expect(onDisk).toEqual(first);

        const entries = await readdir(runDir);
        expect(entries).toEqual(["state.json"]);
      } finally {
        await chmod(snapshotPath, 0o666);
      }
      return;
    }

    // 类 Unix 平台 rename 覆盖只读文件会成功，改为让父目录不可写使 rename 失败。
    await chmod(runDir, 0o555);
    try {
      const written = await store.write(second);

      expect(written.ok).toBe(false);
      if (written.ok) return;
      expect(written.error.code).toBe("write_failed");

      const onDisk = JSON.parse(await readFile(snapshotPath, "utf8")) as RunState;
      expect(onDisk).toEqual(first);
    } finally {
      await chmod(runDir, 0o755);
    }
  });

  it("不同 runId 的快照目录互不覆盖，各自读写不串", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const eventLogPath = join(dir, "events.jsonl");
    const storeA = createFileStateStore({ runsRoot, eventLogPath, runId: "run-a" });
    const storeB = createFileStateStore({ runsRoot, eventLogPath, runId: "run-b" });

    const stateA = initialState();
    stateA.runId = "run-a";
    stateA.lastSeq = 1;
    const stateB = initialState("succeeded");
    stateB.runId = "run-b";
    stateB.lastSeq = 2;

    expect((await storeA.write(stateA)).ok).toBe(true);
    expect((await storeB.write(stateB)).ok).toBe(true);

    const readA = await storeA.read();
    const readB = await storeB.read();
    expect(readA.ok && readA.value).toEqual(stateA);
    expect(readB.ok && readB.value).toEqual(stateB);

    // 重新构建实例仍读到原有快照。
    const reopened = createFileStateStore({ runsRoot, eventLogPath, runId: "run-a" });
    const reread = await reopened.read();
    expect(reread.ok).toBe(true);
    if (!reread.ok) return;
    expect(reread.value.runId).toBe("run-a");
    expect(reread.value.lastSeq).toBe(1);
  });
});

describe("file state store: 加载校验", () => {
  it("损坏的快照（非法 JSON）返回 read_failed", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const store = createFileStateStore({
      runsRoot,
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-1",
    });
    const snapshotPath = snapshotPathOf(runsRoot, "run-1");
    await mkdir(join(runsRoot, "run-1"), { recursive: true });
    await writeFile(snapshotPath, "{ not json", "utf8");

    const read = await store.read();
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error.code).toBe("read_failed");
  });

  it("缺失的快照返回 read_failed，不回落空状态", async () => {
    const dir = await tempDir();
    const store = createFileStateStore({
      runsRoot: join(dir, "runs"),
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-missing",
    });

    const read = await store.read();
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error.code).toBe("read_failed");
  });

  it("runId 与绑定值不一致时返回 read_failed", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const store = createFileStateStore({
      runsRoot,
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-1",
    });
    const foreign = initialState();
    foreign.runId = "run-2";
    await mkdir(join(runsRoot, "run-1"), { recursive: true });
    await writeFile(snapshotPathOf(runsRoot, "run-1"), JSON.stringify(foreign), "utf8");

    const read = await store.read();
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error.code).toBe("read_failed");
    expect(read.error.message).toContain("runId");
  });

  it("必填字段缺失时 read_failed，并且校验信息指出字段名", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const store = createFileStateStore({
      runsRoot,
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-1",
    });
    await mkdir(join(runsRoot, "run-1"), { recursive: true });

    const broken = initialState() as unknown as Record<string, unknown>;
    delete broken.lastSeq;
    await writeFile(snapshotPathOf(runsRoot, "run-1"), JSON.stringify(broken), "utf8");

    const read = await store.read();
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error.code).toBe("read_failed");
    expect(read.error.message).toContain("lastSeq");
  });

  it("budget 存在但不是 object 时 read_failed", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const store = createFileStateStore({
      runsRoot,
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-1",
    });
    await mkdir(join(runsRoot, "run-1"), { recursive: true });

    const broken = initialState() as unknown as Record<string, unknown>;
    broken.budget = 42;
    await writeFile(snapshotPathOf(runsRoot, "run-1"), JSON.stringify(broken), "utf8");

    const read = await store.read();
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error.code).toBe("read_failed");
    expect(read.error.message).toContain("budget");
  });

  it("budget 缺 usedTokens 时 read_failed，并且校验信息指出字段名", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const store = createFileStateStore({
      runsRoot,
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-1",
    });
    await mkdir(join(runsRoot, "run-1"), { recursive: true });

    const broken = initialState() as unknown as Record<string, unknown>;
    delete (broken.budget as Record<string, unknown>).usedTokens;
    await writeFile(snapshotPathOf(runsRoot, "run-1"), JSON.stringify(broken), "utf8");

    const read = await store.read();
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error.code).toBe("read_failed");
    expect(read.error.message).toContain("budget.usedTokens");
  });

  it("budget.limit 为字符串时 read_failed，并且校验信息指出字段名", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const store = createFileStateStore({
      runsRoot,
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-1",
    });
    await mkdir(join(runsRoot, "run-1"), { recursive: true });

    const broken = initialState() as unknown as Record<string, unknown>;
    (broken.budget as Record<string, unknown>).limit = "1000";
    await writeFile(snapshotPathOf(runsRoot, "run-1"), JSON.stringify(broken), "utf8");

    const read = await store.read();
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error.code).toBe("read_failed");
    expect(read.error.message).toContain("budget.limit");
  });

  it("command 缺 args 时 read_failed，并且校验信息指出字段名", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const store = createFileStateStore({
      runsRoot,
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-1",
    });
    await mkdir(join(runsRoot, "run-1"), { recursive: true });

    const broken = initialState() as unknown as Record<string, unknown>;
    delete (broken.command as Record<string, unknown>).args;
    await writeFile(snapshotPathOf(runsRoot, "run-1"), JSON.stringify(broken), "utf8");

    const read = await store.read();
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error.code).toBe("read_failed");
    expect(read.error.message).toContain("command.args");
  });

  it("任务缺 id 时 read_failed，并且校验信息指出字段名", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const store = createFileStateStore({
      runsRoot,
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-1",
    });
    await mkdir(join(runsRoot, "run-1"), { recursive: true });

    const broken = initialState() as unknown as Record<string, unknown>;
    const tasks = broken.tasks as Record<string, Record<string, unknown>>;
    delete tasks["src/a.ts"]!.id;
    await writeFile(snapshotPathOf(runsRoot, "run-1"), JSON.stringify(broken), "utf8");

    const read = await store.read();
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error.code).toBe("read_failed");
    expect(read.error.message).toContain("tasks.src/a.ts 缺少必填字段 id");
  });

  it("任务缺 plan 时 read_failed，并且校验信息指出字段名", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const store = createFileStateStore({
      runsRoot,
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-1",
    });
    await mkdir(join(runsRoot, "run-1"), { recursive: true });

    const broken = initialState() as unknown as Record<string, unknown>;
    const tasks = broken.tasks as Record<string, Record<string, unknown>>;
    delete tasks["src/a.ts"]!.plan;
    await writeFile(snapshotPathOf(runsRoot, "run-1"), JSON.stringify(broken), "utf8");

    const read = await store.read();
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error.code).toBe("read_failed");
    expect(read.error.message).toContain("plan");
  });

  it("taskOrder 指向不存在的任务时 read_failed", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const store = createFileStateStore({
      runsRoot,
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-1",
    });
    await mkdir(join(runsRoot, "run-1"), { recursive: true });

    const broken = initialState() as unknown as Record<string, unknown>;
    broken.taskOrder = ["src/a.ts", "src/missing.ts"];
    await writeFile(snapshotPathOf(runsRoot, "run-1"), JSON.stringify(broken), "utf8");

    const read = await store.read();
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error.code).toBe("read_failed");
    expect(read.error.message).toContain("taskOrder");
  });

  it("任务缺 feedback 时 read_failed，并且校验信息指出字段名", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const store = createFileStateStore({
      runsRoot,
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-1",
    });
    await mkdir(join(runsRoot, "run-1"), { recursive: true });

    const broken = initialState() as unknown as Record<string, unknown>;
    const tasks = broken.tasks as Record<string, Record<string, unknown>>;
    delete tasks["src/a.ts"]!.feedback;
    await writeFile(snapshotPathOf(runsRoot, "run-1"), JSON.stringify(broken), "utf8");

    const read = await store.read();
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error.code).toBe("read_failed");
    expect(read.error.message).toContain("feedback");
  });

  it("全字段夹具中任一字段缺失都返回 read_failed", async () => {
    const dir = await tempDir();
    const runsRoot = join(dir, "runs");
    const store = createFileStateStore({
      runsRoot,
      eventLogPath: join(dir, "events.jsonl"),
      runId: "run-1",
    });
    const snapshotPath = snapshotPathOf(runsRoot, "run-1");
    await mkdir(join(runsRoot, "run-1"), { recursive: true });

    const paths = keyPaths(initialState());
    expect(paths.length).toBeGreaterThan(20);

    const tolerated: string[] = [];
    for (const path of paths) {
      const broken = initialState() as unknown as Record<string, unknown>;
      deleteAt(broken, path);
      await writeFile(snapshotPath, JSON.stringify(broken), "utf8");

      const read = await store.read();
      if (read.ok) {
        tolerated.push(path.join("."));
        continue;
      }
      expect(read.error.code).toBe("read_failed");
    }
    expect(tolerated).toEqual([]);
  });
});

describe("file state store: 事件流水", () => {
  it("appendEvent 追加到共享事件文件，逐行可解析", async () => {
    const dir = await tempDir();
    const eventLogPath = join(dir, "nested", "events.jsonl");
    const runsRoot = join(dir, "runs");
    const storeA = createFileStateStore({ runsRoot, eventLogPath, runId: "run-a" });
    const storeB = createFileStateStore({ runsRoot, eventLogPath, runId: "run-b" });

    expect((await storeA.appendEvent(runStarted())).ok).toBe(true);
    expect((await storeB.appendEvent(taskStarted(2))).ok).toBe(true);
    expect((await storeA.appendEvent(runStopped(3))).ok).toBe(true);

    const raw = await readFile(eventLogPath, "utf8");
    const lines = raw.split("\n");
    expect(lines.at(-1)).toBe("");
    const parsed = lines.slice(0, -1).map((line) => JSON.parse(line) as Event);
    expect(parsed.map((event) => event.kind)).toEqual([
      "run.started",
      "task.started",
      "run.stopped",
    ]);
    expect(parsed.map((event) => event.seq)).toEqual([1, 2, 3]);
  });
});

