import { describe, expect, it } from "vitest";
import type { CommandSpec } from "../contracts/diagnostic";
import type { CommandRunner } from "../contracts/ports";
import { createCommitLookup, createRepoCommit, parseAcceptCommits } from "./git-adapters";

function runnerWith(stdout: string): CommandRunner & { calls: CommandSpec[] } {
  const calls: CommandSpec[] = [];
  return {
    calls,
    run: async (spec) => {
      calls.push(spec);
      return { ok: true, value: { exitCode: 0, stdout, stderr: "" } };
    },
  };
}

describe("git 适配器：接受提交反查", () => {
  it("只解析以 supervisor: accept patch 开头的提交主题", () => {
    const parsed = parseAcceptCommits(
      [
        "1111111111111111111111111111111111111111\tsupervisor: accept patch sha256:aaa",
        "2222222222222222222222222222222222222222\tsupervisor: accept patch sha256:bbb",
        "3333333333333333333333333333333333333333\tchore: 其他提交",
        "没有制表符的脏行",
      ].join("\n"),
    );

    expect([...parsed.entries()]).toEqual([
      ["sha256:aaa", "1".repeat(40)],
      ["sha256:bbb", "2".repeat(40)],
    ]);
  });

  it("缺少补丁对应提交时返回错误", async () => {
    const runner = runnerWith("1111111111111111111111111111111111111111\tsupervisor: accept patch p1\n");

    const result = await createCommitLookup(runner)({
      cloneRoot: "/tmp/repo",
      runId: "run-1",
      patchIds: ["p1", "p2"],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain("p2");
  });

  it("按 run 的产物分支读取提交并返回补丁到提交的映射", async () => {
    const runner = runnerWith("1111111111111111111111111111111111111111\tsupervisor: accept patch p1\n");

    const result = await createCommitLookup(runner)({
      cloneRoot: "/tmp/repo",
      runId: "run-1",
      patchIds: ["p1"],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.get("p1")).toBe("1".repeat(40));
    const spec = runner.calls[0]!;
    expect(spec.args).toEqual(["log", "--format=%H%x09%s", "supervisor/run-1"]);
    expect(spec.cwd).toBe("/tmp/repo");
  });

  it("读取本仓库 HEAD 时去掉换行", async () => {
    const runner = runnerWith("abcdef\n");

    const result = await createRepoCommit(runner, "/repo")();

    expect(result).toEqual({ ok: true, value: "abcdef" });
  });
});
