import type { EventUsage } from "../contracts/event";
import type { BudgetState } from "../contracts/state";

export interface BudgetEntry {
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  estimated: boolean;
  usedTokens: number;
}

export interface BudgetRecord {
  entry: BudgetEntry;
  exhausted: boolean;
}

export interface UsageBasis {
  inputChars: number;
  outputChars: number;
}

export interface BudgetLedger {
  record(usage: EventUsage, basis?: UsageBasis): BudgetRecord;
  snapshot(): BudgetState;
  isExhausted(): boolean;
}

const CHARS_PER_TOKEN = 4;

const estimateFromChars = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN);

export function createBudgetLedger(
  limit: number | null,
  initial?: { usedTokens: number; estimated: boolean },
): BudgetLedger {
  let usedTokens = initial?.usedTokens ?? 0;
  let estimated = initial?.estimated ?? false;

  const isExhausted = (): boolean => limit !== null && usedTokens >= limit;

  return {
    record(usage, basis) {
      const inputTokens =
        usage.inputTokens ?? (basis === undefined ? 0 : estimateFromChars(basis.inputChars));
      const outputTokens =
        usage.outputTokens ?? (basis === undefined ? 0 : estimateFromChars(basis.outputChars));
      const entryEstimated =
        usage.estimated === true ||
        usage.inputTokens === undefined ||
        usage.outputTokens === undefined;
      usedTokens += inputTokens + outputTokens;
      estimated = estimated || entryEstimated;
      return {
        entry: {
          inputTokens,
          outputTokens,
          ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
          estimated: entryEstimated,
          usedTokens,
        },
        exhausted: isExhausted(),
      };
    },

    snapshot() {
      return { limit, usedTokens, estimated };
    },

    isExhausted,
  };
}
