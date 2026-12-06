import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandSpec } from "./contracts/diagnostic";
import type { Autonomy } from "./contracts/ids";
import type { Policy } from "./contracts/policy";
import type { CommandRunner, CommandError, CommandResult, WorkerPort } from "./contracts/ports";
import type { Result } from "./contracts/result";
import type { RunState } from "./contracts/state";
import { createGuard } from "./control/guard";
import { createMemoryStateStore } from "./control/state";
import { runSupervisor } from "./control/supervisor";
import { createVerifierMech } from "./control/verifier-mech";
import { createGitWorkspace } from "./execution/workspace";
import { createModelWorkerFromEnv, missingModelEnvKeys } from "./execution/worker-model";
import {
  createScriptedWorker,
  parseScriptedPlan,
  type ScriptedPlan,
} from "./execution/worker-scripted";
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

export interface RunOptions extends CliOptions {
  worker: string | undefined;
  planPath: string | undefined;
}

const DIFF_POLICIES: Policy[] = [
  {
    policyId: "no-new-ts-ignore",
    version: "1",
    scope: "diff",
    description: "禁止新增 @ts-ignore / @ts-expect-error",
  },
  {
    policyId: "no-new-any",
    version: "1",
    scope: "diff",
    description: "禁止新增类型位置的 any",
  },
  {
    policyId: "no-tsconfig-change",
    version: "1",
    scope: "diff",
    description: "禁止修改 tsconfig",
  },
];

function resolveRunOptions(argv: string[], processCwd: string): RunOptions {
  let repoRoot: string | undefined;
  let baseRef: string | undefined;
  let commandLine: string | undefined;
  let worker: string | undefined;
  let planPath: string | undefined;

  const assign = (name: string, value: string): void => {
    switch (name) {
      case "repo":
        repoRoot = value;
        break;
      case "base-ref":
        baseRef = value;
        break;
      case "command":
        commandLine = value;
        break;
      case "worker":
        worker = value;
        break;
      case "plan":
        planPath = value;
        break;
      default:
        throw new Error(`未知参数: --${name}`);
    }
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const inline = /^--([^=]+)=(.*)$/.exec(arg);
    if (inline !== null) {
      assign(inline[1]!, inline[2]!);
      continue;
    }
    if (arg.startsWith("--")) {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error(`缺少参数值: ${arg}`);
      }
      index += 1;
      assign(arg.slice(2), value);
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`未知参数: ${arg}`);
    }
    if (repoRoot === undefined) {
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
      command: tokens[0]!,
      args: tokens.slice(1),
      cwd: resolvedRoot,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    },
    autonomy: "L3",
    eventLogPath: join(resolvedRoot, ".supervisor", "events.jsonl"),
    worker,
    planPath,
  };
}

function placeholderState(runId: string, options: CliOptions): RunState {
  return {
    runId,
    status: "running",
    autonomy: options.autonomy,
    repoRoot: options.repoRoot,
    command: options.command,
    baseline: { diagnostics: [], errorCodes: [] },
    taskOrder: [],
    tasks: {},
    currentTaskId: null,
    totalAttempts: 0,
    stopReason: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
}

async function runCommand(argv: string[]): Promise<number> {
  let options: RunOptions;
  try {
    options = resolveRunOptions(argv, process.cwd());
  } catch (error) {
    process.stderr.write(`参数错误: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const workerName = options.worker ?? "scripted";
  let worker: WorkerPort;

  if (workerName === "model") {
    const missing = missingModelEnvKeys(process.env);
    if (missing.length > 0) {
      process.stderr.write(`缺少模型配置环境变量: ${missing.join(", ")}\n`);
      return 2;
    }
    worker = createModelWorkerFromEnv(process.env);
  } else if (workerName === "scripted") {
    if (options.planPath === undefined) {
      process.stderr.write("缺少 --plan <json 文件>\n");
      return 2;
    }

    let planText: string;
    try {
      planText = await readFile(options.planPath, "utf8");
    } catch (error) {
      process.stderr.write(
        `plan 文件读取失败: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 2;
    }

    let workerPlan: ScriptedPlan;
    try {
      workerPlan = parseScriptedPlan(planText);
    } catch (error) {
      process.stderr.write(
        `plan 文件解析失败: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 2;
    }
    worker = createScriptedWorker(workerPlan);
  } else {
    process.stderr.write(`未知执行方: ${workerName}（支持 scripted 或 model）\n`);
    return 2;
  }

  const runId = randomUUID();
  const runner = createNodeCommandRunner();
  const outcome = await runSupervisor(
    {
      stateStore: createMemoryStateStore(placeholderState(runId, options), options.eventLogPath),
      workspace: createGitWorkspace(),
      worker,
      runner,
      guard: createGuard(DIFF_POLICIES),
      verifier: createVerifierMech({ runner }),
      config: {
        autonomy: options.autonomy,
        command: options.command,
        maxAttemptsPerTask: 3,
        maxConsecutiveSameError: 2,
        globalAttemptMultiplier: 3,
      },
    },
    { runId, repoRoot: options.repoRoot, baseRef: options.baseRef },
  );

  if (!outcome.ok) {
    process.stderr.write(
      `supervisor 失败 [${outcome.error.code}]: ${outcome.error.message}\n`,
    );
    return 2;
  }

  const { status, stopReason, counts, artifact } = outcome.value;
  process.stdout.write(`run ${runId}: ${status} (${stopReason})\n`);
  process.stdout.write(
    `任务统计: succeeded=${counts.succeeded} failed=${counts.failed} needsHuman=${counts.needsHuman} pending=${counts.pending}\n`,
  );
  if (artifact !== null) {
    process.stdout.write(`产物分支: ${artifact.ref}\n`);
  }

  if (status === "succeeded") return 0;
  if (status === "failed") return 1;
  return 2;
}

export async function main(argv: string[]): Promise<number> {
  if (argv[0] === "run") {
    return runCommand(argv.slice(1));
  }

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
