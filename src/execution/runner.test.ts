import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createNodeCommandRunner } from "./runner";

const runner = createNodeCommandRunner();
const node = process.execPath;

function spec(script: string, timeoutMs?: number) {
  return {
    command: node,
    args: ["-e", script],
    cwd: process.cwd(),
    timeoutMs,
  };
}

describe("createNodeCommandRunner", () => {
  it("捕获 stdout 并以退出码 0 正常返回", async () => {
    const result = await runner.run(spec("process.stdout.write('hello')"));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.exitCode).toBe(0);
    expect(result.value.stdout).toBe("hello");
  });

  it("非零退出码作为正常结果返回，不转成 CommandError", async () => {
    const result = await runner.run(
      spec("process.stdout.write('out');process.stderr.write('err');process.exit(3)"),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.exitCode).toBe(3);
    expect(result.value.stdout).toBe("out");
    expect(result.value.stderr).toBe("err");
  });

  it("超时返回 timeout 错误", async () => {
    const result = await runner.run(spec("setTimeout(function(){},1500)", 100));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("timeout");
  });

  it("子进程无法启动时返回 spawn_failed", async () => {
    const result = await runner.run({
      command: node,
      args: ["-e", "process.stdout.write('never')"],
      cwd: join(tmpdir(), `supervisor-runner-missing-${randomUUID()}`),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("spawn_failed");
  });
});
