import { spawn } from "node:child_process";
import type { CommandSpec } from "../contracts/diagnostic";
import type { CommandError, CommandResult, CommandRunner } from "../contracts/ports";
import type { Result } from "../contracts/result";

export function createNodeCommandRunner(): CommandRunner {
  return {
    run(spec: CommandSpec): Promise<Result<CommandResult, CommandError>> {
      return new Promise((settle) => {
        const useShell = process.platform === "win32";
        const command = useShell && /\s/.test(spec.command) ? `"${spec.command}"` : spec.command;
        const child = spawn(command, spec.args, {
          cwd: spec.cwd,
          shell: useShell,
          windowsHide: true,
          ...(spec.env === undefined ? {} : { env: { ...process.env, ...spec.env } }),
        });

        let stdout = "";
        let stderr = "";
        let settled = false;
        const finish = (result: Result<CommandResult, CommandError>): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          settle(result);
        };

        const timer =
          spec.timeoutMs === undefined
            ? undefined
            : setTimeout(() => {
                child.kill();
                finish({ ok: false, error: { code: "timeout", message: `命令超时: ${spec.command}` } });
              }, spec.timeoutMs);

        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("error", (error: Error) => {
          finish({ ok: false, error: { code: "spawn_failed", message: error.message } });
        });
        child.on("close", (exitCode) => {
          finish({ ok: true, value: { exitCode: exitCode ?? 1, stdout, stderr } });
        });
      });
    },
  };
}
