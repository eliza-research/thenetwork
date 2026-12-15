import { describe, expect, test } from "vitest";
import { engineSupplyBudgets } from "../src/config.ts";

describe("eng-supply-budgets-corrupt", () => {
  test("eng-supply-budgets-corrupt", () => {
    const budgets = engineSupplyBudgets({ caps: { normal: { limit: 2, periodDays: 7 }, paused: { limit: Number.NaN, periodDays: Number.NaN } }, maxItems: { normal: Number.NaN, paused: 3 } } as never).budgets as Record<string, { limit: number; periodDays: number }>;
    expect(budgets.normal).toEqual({ limit: 2, periodDays: 7 });
    expect(budgets.paused).toEqual({ limit: 0, periodDays: 7 });
  });
  test("run350 follow-up", () => {
    const budgets = engineSupplyBudgets({ caps: { normal: { limit: 2, periodDays: 0.5 } }, maxItems: { normal: 1 } } as never).budgets as Record<string, { limit: number; periodDays: number }>;
    expect(budgets.normal).toEqual({ limit: 2, periodDays: 1 });
  });
  test("run351 follow-up", () => {
    const budgets = engineSupplyBudgets({ caps: { normal: { limit: 1e308, periodDays: 7 } }, maxItems: { normal: 10 } } as never).budgets as Record<string, { limit: number; periodDays: number }>;
    expect(budgets.normal).toEqual({ limit: 0, periodDays: 7 });
  });
});

