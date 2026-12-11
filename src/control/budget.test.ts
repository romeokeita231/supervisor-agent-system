import { describe, expect, it } from "vitest";
import type { EventUsage } from "../contracts/event";
import { createBudgetLedger } from "./budget";

describe("预算账本：累计", () => {
  it("每次记账累加输入与输出 token，快照与单次记账结果一致", () => {
    const ledger = createBudgetLedger(null);

    const first = ledger.record({ inputTokens: 100, outputTokens: 20 });
    expect(first.entry).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      estimated: false,
      usedTokens: 120,
    });
    expect(first.exhausted).toBe(false);

    const second = ledger.record({ inputTokens: 30, outputTokens: 6 });
    expect(second.entry).toEqual({
      inputTokens: 30,
      outputTokens: 6,
      estimated: false,
      usedTokens: 156,
    });
    expect(second.entry.usedTokens).toBeGreaterThan(first.entry.usedTokens);
    expect(ledger.snapshot()).toEqual({ limit: null, usedTokens: 156, estimated: false });
  });

  it("缺 token 字段按零计，成本字段原样记入条目", () => {
    const ledger = createBudgetLedger(null);

    const recorded = ledger.record({ costUsd: 0.25 });

    expect(recorded.entry).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0.25,
      estimated: false,
      usedTokens: 0,
    });
  });
});

describe("预算账本：耗尽判定", () => {
  it("未达上限不耗尽，恰好触达上限即耗尽", () => {
    const ledger = createBudgetLedger(100);

    expect(ledger.record({ inputTokens: 60 }).exhausted).toBe(false);
    expect(ledger.isExhausted()).toBe(false);

    expect(ledger.record({ inputTokens: 40 }).exhausted).toBe(true);
    expect(ledger.isExhausted()).toBe(true);
    expect(ledger.snapshot()).toEqual({ limit: 100, usedTokens: 100, estimated: false });
  });

  it("超过上限仍保持耗尽", () => {
    const ledger = createBudgetLedger(50);

    ledger.record({ inputTokens: 50 });
    const over = ledger.record({ outputTokens: 10 });

    expect(over.exhausted).toBe(true);
    expect(over.entry.usedTokens).toBe(60);
  });

  it("上限为 null 时永不耗尽", () => {
    const ledger = createBudgetLedger(null);

    const recorded = ledger.record({ inputTokens: 1_000_000, outputTokens: 1_000_000 });

    expect(recorded.exhausted).toBe(false);
    expect(ledger.isExhausted()).toBe(false);
    expect(ledger.snapshot()).toEqual({ limit: null, usedTokens: 2_000_000, estimated: false });
  });
});

describe("预算账本：估算标记", () => {
  it("估算标记为粘性 OR，单次条目只反映本次用量", () => {
    const ledger = createBudgetLedger(null);

    const exact = ledger.record({ inputTokens: 4 });
    const estimated = ledger.record({ inputTokens: 4, estimated: true });
    const laterExact = ledger.record({ inputTokens: 4 });

    expect(exact.entry.estimated).toBe(false);
    expect(estimated.entry.estimated).toBe(true);
    expect(laterExact.entry.estimated).toBe(false);
    expect(ledger.snapshot().estimated).toBe(true);
  });

  it("估算用量同样参与耗尽判定", () => {
    const ledger = createBudgetLedger(10);
    const usage: EventUsage = { inputTokens: 40, estimated: true };

    const recorded = ledger.record(usage);

    expect(recorded.exhausted).toBe(true);
    expect(ledger.snapshot()).toEqual({ limit: 10, usedTokens: 40, estimated: true });
  });
});
