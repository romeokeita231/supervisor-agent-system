import { randomUUID } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandSpec } from "./contracts/diagnostic";
import type { Autonomy } from "./contracts/ids";
import type { CommandRunner, WorkerPort } from "./contracts/ports";
import type { Result } from "./contracts/result";
import { SCOPE_POLICIES } from "./control/guard";
import { createFileStateStore } from "./control/state";
import { runSupervisor } from "./control/supervisor";
import { createVerifierIntent, INTENT_ENV, missingIntentEnvKeys } from "./control/verifier-intent";
import { createVerifierMech, type Verifier } from "./control/verifier-mech";
import { createVerifierScope } from "./control/verifier-scope";
import { createNodeCommandRunner } from "./execution/runner";
import { createGitWorkspace } from "./execution/workspace";
import type { EvalDeps } from "./eval/deps";
import { runEvalCommand } from "./eval/eval-cli";
import {
  createModelWorkerFromEnv,
  MODEL_ENV,
  missingModelEnvKeys,
} from "./execution/worker-model";
import { createScriptedWorker, parseScriptedPlan } from "./execution/worker-scripted";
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

const VERIFIER_LAYERS = ["mec", "scope", "intent"] as const;

export function validateVerifierChain(
  verifiers: Verifier[],
): Result<void, { code: "chain_invalid"; messages: string[] }> {
  const actual = verifiers.map((verifier) => verifier.layer);
  const messages: string[] = [];
  for (const layer of VERIFIER_LAYERS) {
    const count = actual.filter((item) => item === layer).length;
    if (count === 0) messages.push(`判定链缺少 ${layer} 层`);
    else if (count > 1) messages.push(`判定链中 ${layer} 层重复出现`);
  }
  if (actual.some((layer, index) => layer !== VERIFIER_LAYERS[index])) {
    messages.push(`判定链顺序必须为 ${VERIFIER_LAYERS.join(" → ")}，实际为 ${actual.join(" → ")}`);
  }
  if (messages.length === 0) return { ok: true, value: undefined };
  return { ok: false, error: { code: "chain_invalid", messages } };
}

function createVerifierChain(runner: CommandRunner): Verifier[] {
  return [
    createVerifierMech({ runner }),
    createVerifierScope(SCOPE_POLICIES),
    createVerifierIntent({
      config: {
        baseUrl: process.env[INTENT_ENV.baseUrl] ?? "",
        apiKey: process.env[INTENT_ENV.apiKey] ?? "",
        model: process.env[INTENT_ENV.model] ?? "",
      },
    }),
  ];
}

function splitCommandLine(input: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(input)) !== null) {
    tokens.push(match.at(1) ?? match.at(2) ?? match.at(3) ?? "");
  }
  return tokens.filter((token) => token.length > 0);
}

function resolveOptions(
  argv: string[],
  processCwd: string,
): Result<CliOptions, RunOptionsError> {
  let repoRoot: string | undefined;
  let baseRef: string | undefined;
  let commandLine: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--repo" || arg === "--command" || arg === "--base-ref") {
      const value = argv.at(index + 1);
      if (value === undefined) {
        return invalidArguments(`缺少参数值: ${arg}`);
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
      return invalidArguments(`未知参数: ${arg}`);
    } else if (repoRoot === undefined) {
      repoRoot = arg;
    } else {
      return invalidArguments(`多余的参数: ${arg}`);
    }
  }

  const resolvedRoot = resolve(processCwd, repoRoot ?? processCwd);
  const tokens = commandLine === undefined ? ["npx", "tsc", "--noEmit"] : splitCommandLine(commandLine);
  if (tokens.length === 0) {
    return invalidArguments("--command 不能为空");
  }

  return {
    ok: true,
    value: {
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
    },
  };
}

export interface RunOptions extends CliOptions {
  worker: string | undefined;
  planPath: string | undefined;
  budgetTokens: number | null;
  resume: { runId: string | null } | null;
}

export type RunOptionsError = { code: "invalid_arguments"; message: string };

function invalidArguments(message: string): Result<never, RunOptionsError> {
  return { ok: false, error: { code: "invalid_arguments", message } };
}

function parseBudgetTokens(value: string | undefined): Result<number, RunOptionsError> {
  if (value === undefined) {
    return invalidArguments("预算参数错误: --budget-tokens 缺少参数值");
  }
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return invalidArguments(
      `预算参数错误: --budget-tokens 必须是正整数，收到 ${JSON.stringify(value)}`,
    );
  }
  return { ok: true, value: parsed };
}

function resolveRunOptions(
  argv: string[],
  processCwd: string,
): Result<RunOptions, RunOptionsError> {
  let repoRoot: string | undefined;
  let baseRef: string | undefined;
  let commandLine: string | undefined;
  let worker: string | undefined;
  let planPath: string | undefined;
  let budgetTokens: number | null = null;
  let resume: { runId: string | null } | null = null;

  const assign = (name: string, value: string | undefined): Result<void, RunOptionsError> => {
    switch (name) {
      case "resume":
        if (value === undefined) {
          resume = { runId: null };
          return { ok: true, value: undefined };
        }
        if (value.trim() === "") {
          return invalidArguments("--resume 的运行标识不能为空");
        }
        resume = { runId: value };
        return { ok: true, value: undefined };
      case "budget-tokens": {
        const parsed = parseBudgetTokens(value);
        if (!parsed.ok) return parsed;
        budgetTokens = parsed.value;
        return { ok: true, value: undefined };
      }
      case "repo":
      case "base-ref":
      case "command":
      case "worker":
      case "plan": {
        if (value === undefined) {
          return invalidArguments(`缺少参数值: --${name}`);
        }
        if (name === "repo") repoRoot = value;
        else if (name === "base-ref") baseRef = value;
        else if (name === "command") commandLine = value;
        else if (name === "worker") worker = value;
        else planPath = value;
        return { ok: true, value: undefined };
      }
      default:
        return invalidArguments(`未知参数: --${name}`);
    }
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const inline = /^--([^=]+)=(.*)$/.exec(arg);
    if (inline !== null) {
      const assigned = assign(inline[1]!, inline[2]!);
      if (!assigned.ok) return assigned;
      continue;
    }
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      const next = argv.at(index + 1);
      const takesValue = name !== "resume" || (next !== undefined && !next.startsWith("-"));
      if (takesValue && next !== undefined) {
        index += 1;
      }
      const assigned = assign(name, takesValue ? next : undefined);
      if (!assigned.ok) return assigned;
      continue;
    }
    if (arg.startsWith("-")) {
      return invalidArguments(`未知参数: ${arg}`);
    }
    if (repoRoot === undefined) {
      repoRoot = arg;
    } else {
      return invalidArguments(`多余的参数: ${arg}`);
    }
  }

  const resolvedRoot = resolve(processCwd, repoRoot ?? processCwd);
  const tokens = commandLine === undefined ? ["npx", "tsc", "--noEmit"] : splitCommandLine(commandLine);
  if (tokens.length === 0) {
    return invalidArguments("--command 不能为空");
  }

  return {
    ok: true,
    value: {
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
      budgetTokens,
      resume,
    },
  };
}

async function latestRunId(runsRoot: string): Promise<string | null> {
  const entries = await readdir(runsRoot, { withFileTypes: true }).catch(() => []);

  let latest: { runId: string; mtimeMs: number } | null = null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const info = await stat(join(runsRoot, entry.name, "state.json")).catch(() => null);
    if (info === null || !info.isFile()) continue;
    if (latest === null || info.mtimeMs > latest.mtimeMs) {
      latest = { runId: entry.name, mtimeMs: info.mtimeMs };
    }
  }
  return latest === null ? null : latest.runId;
}

export interface RunOverrides {
  verifiers?: Verifier[];
}

export async function runCommand(argv: string[], overrides: RunOverrides = {}): Promise<number> {
  const resolved = resolveRunOptions(argv, process.cwd());
  if (!resolved.ok) {
    process.stderr.write(`参数错误: ${resolved.error.message}\n`);
    return 2;
  }
  const options = resolved.value;

  const runner = createNodeCommandRunner();
  const verifiers = overrides.verifiers ?? createVerifierChain(runner);
  const chain = validateVerifierChain(verifiers);
  if (!chain.ok) {
    process.stderr.write(`判定链不合法: ${chain.error.messages.join("；")}\n`);
    return 2;
  }

  const workerName = options.worker ?? "scripted";

  if (workerName === "model") {
    const missing = missingModelEnvKeys(process.env);
    if (missing.length > 0) {
      process.stderr.write(`缺少模型配置环境变量: ${missing.join(", ")}\n`);
      return 2;
    }
  }

  const missingIntent = missingIntentEnvKeys(process.env);
  if (missingIntent.length > 0) {
    process.stderr.write(`缺少意图配置环境变量: ${missingIntent.join(", ")}\n`);
    return 2;
  }

  if (
    workerName === "model" &&
    (process.env[INTENT_ENV.model] ?? "").trim() === (process.env[MODEL_ENV.model] ?? "").trim()
  ) {
    process.stderr.write(
      `意图模型名不能与执行方模型名相同（${INTENT_ENV.model} 与 ${MODEL_ENV.model}）\n`,
    );
    return 2;
  }

  let worker: WorkerPort;

  if (workerName === "model") {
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

    const parsedPlan = parseScriptedPlan(planText);
    if (!parsedPlan.ok) {
      process.stderr.write(`plan 文件解析失败: ${parsedPlan.error.message}\n`);
      return 2;
    }
    worker = createScriptedWorker(parsedPlan.value);
  } else {
    process.stderr.write(`未知执行方: ${workerName}（支持 scripted 或 model）\n`);
    return 2;
  }

  const runsRoot = join(options.repoRoot, ".supervisor", "runs");
  const resumeOption = options.resume;
  let runId: string;
  let resuming = false;

  if (resumeOption === null) {
    runId = randomUUID();
  } else {
    const requested = resumeOption.runId ?? (await latestRunId(runsRoot));
    if (requested === null) {
      process.stderr.write(`无法恢复: ${runsRoot} 下没有可恢复的运行快照\n`);
      return 2;
    }
    runId = requested;
    resuming = true;
  }

  const outcome = await runSupervisor(
    {
      stateStore: createFileStateStore({
        runsRoot,
        eventLogPath: options.eventLogPath,
        runId,
      }),
      workspace: createGitWorkspace(),
      worker,
      runner,
      verifiers,
      config: {
        autonomy: options.autonomy,
        command: options.command,
        maxAttemptsPerTask: 3,
        maxConsecutiveSameError: 2,
        budgetTokens: options.budgetTokens,
      },
    },
    { runId, repoRoot: options.repoRoot, baseRef: options.baseRef, resume: resuming },
  );

  if (!outcome.ok) {
    process.stderr.write(
      `${resuming ? "恢复失败" : "supervisor 失败"} [${outcome.error.code}]: ${outcome.error.message}\n`,
    );
    return 2;
  }

  const { status, stopReason, counts, artifact, budget, resumed } = outcome.value;
  if (resumed !== null) {
    process.stdout.write(
      `恢复摘要: 接续任务 ${resumed.taskId ?? "无"}，尝试序号 ${resumed.attemptNo}，跳过任务数 ${resumed.skippedTasks}\n`,
    );
  }
  process.stdout.write(`run ${runId}: ${status} (${stopReason})\n`);
  process.stdout.write(
    `任务统计: succeeded=${counts.succeeded} failed=${counts.failed} needsHuman=${counts.needsHuman} pending=${counts.pending}\n`,
  );
  if (artifact !== null) {
    process.stdout.write(`产物分支: ${artifact.ref}\n`);
  }
  const limitText = budget.limit === null ? "无上限" : `上限 ${budget.limit} token`;
  process.stdout.write(
    `预算: 已用 ${budget.usedTokens} token，${limitText}，${budget.estimated ? "含估算用量" : "不含估算用量"}\n`,
  );
  if (budget.estimated) {
    process.stderr.write("估算告警: 部分用量缺少上游 token 数据，已按字符数 ÷ 4 估算\n");
  }

  if (status === "succeeded") return 0;
  if (status === "failed") return 1;
  return 2;
}

function createEvalDeps(): EvalDeps {
  const runner = createNodeCommandRunner();
  const cwd = process.cwd();
  return {
    now: () => new Date(),
    evalRoot: join(cwd, ".supervisor", "eval"),
    repoCommit: async () => {
      const result = await runner.run({
        command: "git",
        args: ["rev-parse", "HEAD"],
        cwd,
      });
      if (!result.ok) {
        return { ok: false, error: { message: result.error.message } };
      }
      if (result.value.exitCode !== 0) {
        return {
          ok: false,
          error: {
            message:
              result.value.stderr.trim() || `git rev-parse 退出码 ${result.value.exitCode}`,
          },
        };
      }
      return { ok: true, value: result.value.stdout.trim() };
    },
    lookupCommits: async ({ cloneRoot, runId, patchIds }) => {
      const result = await runner.run({
        command: "git",
        args: ["log", "--format=%H%x09%s", `supervisor/${runId}`],
        cwd: cloneRoot,
      });
      if (!result.ok) {
        return { ok: false, error: { message: result.error.message } };
      }
      if (result.value.exitCode !== 0) {
        return {
          ok: false,
          error: {
            message:
              result.value.stderr.trim() || `git log 退出码 ${result.value.exitCode}`,
          },
        };
      }
      const found = new Map<string, string>();
      for (const line of result.value.stdout.split(/\r?\n/)) {
        const separator = line.indexOf("\t");
        if (separator < 0) continue;
        const commit = line.slice(0, separator).trim();
        const subject = line.slice(separator + 1);
        const prefix = "supervisor: accept patch ";
        if (subject.startsWith(prefix)) {
          found.set(subject.slice(prefix.length), commit);
        }
      }
      const missing = patchIds.filter((patchId) => !found.has(patchId));
      if (missing.length > 0) {
        return {
          ok: false,
          error: { message: `提交反查失败，缺少补丁 ${missing.join(", ")} 的接受提交` },
        };
      }
      return { ok: true, value: found };
    },
    runner,
    workspace: createGitWorkspace(),
    worker: createModelWorkerFromEnv(process.env),
    verifiers: createVerifierChain(runner),
    newRunId: () => randomUUID(),
  };
}

export async function main(argv: string[]): Promise<number> {
  if (argv[0] === "run") {
    return runCommand(argv.slice(1));
  }
  if (argv[0] === "eval") {
    const missing = [...missingModelEnvKeys(process.env), ...missingIntentEnvKeys(process.env)];
    if (missing.length > 0) {
      process.stderr.write(`缺少模型或意图配置环境变量: ${missing.join(", ")}\n`);
      return 2;
    }
    if ((process.env[INTENT_ENV.model] ?? "").trim() === (process.env[MODEL_ENV.model] ?? "").trim()) {
      process.stderr.write(
        `意图模型名不能与执行方模型名相同（${INTENT_ENV.model} 与 ${MODEL_ENV.model}）\n`,
      );
      return 2;
    }
    return runEvalCommand(argv.slice(1), createEvalDeps());
  }

  const resolved = resolveOptions(argv, process.cwd());
  if (!resolved.ok) {
    process.stderr.write(`参数错误: ${resolved.error.message}\n`);
    return 2;
  }
  const options = resolved.value;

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
  const entry = process.argv.at(1);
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
