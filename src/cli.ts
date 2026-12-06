import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandSpec } from "./contracts/diagnostic";
import type { Autonomy } from "./contracts/ids";
import type { CommandRunner, CommandError, CommandResult } from "./contracts/ports";
import type { Result } from "./contracts/result";
import { groupByFile } from "./jobs/grouper";
import { runIntake } from "./jobs/intake";

export interface CliOptions {
  repoRoot: string;
  baseRef: string;
  command: CommandSpec;
  autonomy: Autonomy;
  eventLogPath: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;

function splitCommandLine(input: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(input)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return tokens.filter((token) => token.length > 0);
}

function resolveOptions(argv: string[], processCwd: string): CliOptions {
  let repoRoot: string | undefined;
  let baseRef: string | undefined;
  let commandLine: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--repo" || arg === "--command" || arg === "--base-ref") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error(`缺少参数值: ${arg}`);
      }
      index += 1;
      if (arg === "--repo") repoRoot = value;
      else if (arg === "--command") commandLine = value;
      else baseRef = value;
    } else if (arg.startsWith("--repo=")) {
      repoRoot = arg.slice("--repo=".length);
    } else if (arg.startsWith("--command=")) {
      commandLine = arg.slice("--command=".length);
    } else if (arg.startsWith("--base-ref=")) {
      baseRef = arg.slice("--base-ref=".length);
    } else if (arg.startsWith("-")) {
      throw new Error(`未知参数: ${arg}`);
    } else if (repoRoot === undefined) {
      repoRoot = arg;
    } else {
      throw new Error(`多余的参数: ${arg}`);
    }
  }

  const resolvedRoot = resolve(processCwd, repoRoot ?? processCwd);
  const tokens = commandLine === undefined ? ["npx", "tsc", "--noEmit"] : splitCommandLine(commandLine);
  if (tokens.length === 0) {
    throw new Error("--command 不能为空");
  }

  return {
    repoRoot: resolvedRoot,
    baseRef: baseRef ?? "HEAD",
    command: {
      command: tokens[0],
      args: tokens.slice(1),
      cwd: resolvedRoot,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    },
    autonomy: "L3",
    eventLogPath: join(resolvedRoot, ".supervisor", "events.jsonl"),
  };
}

function createNodeCommandRunner(): CommandRunner {
  return {
    run(spec: CommandSpec): Promise<Result<CommandResult, CommandError>> {
      return new Promise((settle) => {
        const useShell = process.platform === "win32";
        const command = useShell && /\s/.test(spec.command) ? `"${spec.command}"` : spec.command;
        const child = spawn(command, spec.args, {
          cwd: spec.cwd,
          shell: useShell,
          windowsHide: true,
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

        child.stdout?.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr?.on("data", (chunk: Buffer) => {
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

export async function main(argv: string[]): Promise<number> {
  let options: CliOptions;
  try {
    options = resolveOptions(argv, process.cwd());
  } catch (error) {
    process.stderr.write(`参数错误: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const intake = await runIntake(
    { runner: createNodeCommandRunner() },
    { cwd: options.repoRoot, command: options.command },
  );

  if (!intake.ok) {
    process.stderr.write(`基线扫描失败 [${intake.error.code}]: ${intake.error.message}\n`);
    return 2;
  }

  const { diagnostics } = intake.value;
  const tasks = groupByFile(diagnostics);

  process.stdout.write(`基线扫描: ${options.repoRoot}\n`);
  process.stdout.write(`诊断总数: ${diagnostics.length}\n`);
  process.stdout.write(`涉及文件数: ${tasks.length}\n`);

  if (diagnostics.length === 0) {
    process.stdout.write("无需处理：基线扫描未发现类型错误。\n");
    return 0;
  }

  process.stdout.write("任务清单（按路径排序）:\n");
  for (const task of tasks) {
    process.stdout.write(`  - ${task.taskId} (${task.targetDiagnostics.length} 个诊断)\n`);
  }
  return 1;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const entryPath = resolve(entry);
  const modulePath = fileURLToPath(import.meta.url);
  return process.platform === "win32"
    ? entryPath.toLowerCase() === modulePath.toLowerCase()
    : entryPath === modulePath;
}

if (isDirectRun()) {
  void main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`致命错误: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 2;
    });
}
