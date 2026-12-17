import { resolve } from "node:path";
import type { Result } from "../contracts/result";
import { defaultBatchId, isValidBatchId } from "./batch";

export interface EvalOptions {
  manifestPath: string;
  goldPath: string;
  budgetTokens: number | null;
  batchId: string;
  only: string[];
  recompute: boolean;
}

export type EvalOptionsError = { code: "invalid_arguments"; message: string };

function invalid(message: string): Result<never, EvalOptionsError> {
  return { ok: false, error: { code: "invalid_arguments", message } };
}

function parseBudgetTokens(value: string): Result<number, EvalOptionsError> {
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return invalid(`预算参数错误: --budget-tokens 必须是正整数，收到 ${JSON.stringify(value)}`);
  }
  return { ok: true, value: parsed };
}

export function resolveEvalOptions(
  argv: string[],
  processCwd: string,
  now: Date = new Date(),
): Result<EvalOptions, EvalOptionsError> {
  let manifestPath: string | undefined;
  let goldPath: string | undefined;
  let budgetTokens: number | undefined;
  let batchId: string | undefined;
  let recompute = false;
  const only: string[] = [];

  const assign = (name: string, value: string | undefined): Result<void, EvalOptionsError> => {
    if (name !== "manifest" && name !== "gold" && name !== "budget-tokens" && name !== "batch" && name !== "only") {
      return invalid(`未知参数: --${name}`);
    }
    if (value === undefined) {
      return invalid(`缺少参数值: --${name}`);
    }
    switch (name) {
      case "manifest":
        manifestPath = value;
        return { ok: true, value: undefined };
      case "gold":
        goldPath = value;
        return { ok: true, value: undefined };
      case "budget-tokens": {
        const parsed = parseBudgetTokens(value);
        if (!parsed.ok) return parsed;
        budgetTokens = parsed.value;
        return { ok: true, value: undefined };
      }
      case "batch":
        batchId = value;
        return { ok: true, value: undefined };
      default:
        if (value.trim().length === 0) {
          return invalid("--only 的工程标识不能为空");
        }
        only.push(value);
        return { ok: true, value: undefined };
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
    if (arg === "--recompute") {
      recompute = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      const next = argv.at(index + 1);
      const value = next !== undefined && !next.startsWith("--") ? next : undefined;
      if (value !== undefined) index += 1;
      const assigned = assign(name, value);
      if (!assigned.ok) return assigned;
      continue;
    }
    if (arg.startsWith("-")) {
      return invalid(`未知参数: ${arg}`);
    }
    return invalid(`多余的参数: ${arg}`);
  }

  if (manifestPath === undefined || manifestPath.trim().length === 0) {
    return invalid("缺少必填参数: --manifest");
  }
  if (goldPath === undefined || goldPath.trim().length === 0) {
    return invalid("缺少必填参数: --gold");
  }
  if (!recompute && budgetTokens === undefined) {
    return invalid("缺少必填参数: --budget-tokens");
  }
  if (recompute && only.length > 0) {
    return invalid("--recompute 不能与 --only 同时使用");
  }
  const resolvedBatchId = batchId ?? defaultBatchId(now);
  if (!isValidBatchId(resolvedBatchId)) {
    return invalid(
      `批次标识只能包含字母、数字、点、下划线与短横线，收到 ${JSON.stringify(resolvedBatchId)}`,
    );
  }

  return {
    ok: true,
    value: {
      manifestPath: resolve(processCwd, manifestPath),
      goldPath: resolve(processCwd, goldPath),
      budgetTokens: budgetTokens ?? null,
      batchId: resolvedBatchId,
      only,
      recompute,
    },
  };
}
