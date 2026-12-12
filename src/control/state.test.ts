import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Event } from "../contracts/event";
import type { RunState } from "../contracts/state";
import { createMemoryStateStore } from "./state";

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
