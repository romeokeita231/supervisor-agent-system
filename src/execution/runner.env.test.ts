import { describe, expect, it } from "vitest";
import { createNodeCommandRunner } from "./runner";

describe("命令执行器：环境变量", () => {
  it("把 CommandSpec.env 合并进子进程环境", async () => {
    const runner = createNodeCommandRunner();
    const spec =
      process.platform === "win32"
        ? { command: "cmd", args: ["/d", "/s", "/c", "echo %SUPERVISOR_EVAL_TEST%"] }
        : { command: "sh", args: ["-c", 'printf %s "$SUPERVISOR_EVAL_TEST"'] };

    const result = await runner.run({
      ...spec,
      cwd: process.cwd(),
      env: { SUPERVISOR_EVAL_TEST: "ok" },
      timeoutMs: 30_000,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.exitCode).toBe(0);
    expect(result.value.stdout.trim()).toBe("ok");
  });
});
