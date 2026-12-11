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

export interface BudgetLedger {
  record(usage: EventUsage): BudgetRecord;
  snapshot(): BudgetState;
  isExhausted(): boolean;
}

export function createBudgetLedger(limit: number | null): BudgetLedger {
  let usedTokens = 0;
  let estimated = false;

  const isExhausted = (): boolean => limit !== null && usedTokens >= limit;

  return {
    record(usage) {
      const inputTokens = usage.inputTokens ?? 0;
      const outputTokens = usage.outputTokens ?? 0;
      const entryEstimated = usage.estimated === true;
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
