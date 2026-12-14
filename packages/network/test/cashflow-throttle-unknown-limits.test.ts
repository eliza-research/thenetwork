import { describe, expect, test } from "vitest";
import { evaluateCashflowThrottle } from "../service/cost.ts";

describe("evaluateCashflowThrottle unknown limits", () => {
  test("a NaN limit falls back to the default limit instead of disabling the throttle", () => {
    const base = { dailySpendUsd: 10, dailyRevenueUsd: 100, activeMau: 100, rolling30dCogsPerMauUsd: 0 };
    expect(evaluateCashflowThrottle(base).mode).toBe("conserve");
    expect(evaluateCashflowThrottle({ ...base, maxCostPerMauDailyUsd: NaN }).mode).toBe("conserve");
    const burn = { dailySpendUsd: 90, dailyRevenueUsd: 100, activeMau: 100000, rolling30dCogsPerMauUsd: 0, treasuryBalanceUsd: 100000 };
    expect(evaluateCashflowThrottle(burn).mode).toBe("conserve");
    expect(evaluateCashflowThrottle({ ...burn, burnRatioLimit: NaN }).mode).toBe("conserve");
  });
  test("a finite custom limit still applies", () => {
    const base = { dailySpendUsd: 10, dailyRevenueUsd: 100, activeMau: 100, rolling30dCogsPerMauUsd: 0 };
    expect(evaluateCashflowThrottle({ ...base, maxCostPerMauDailyUsd: 1 }).mode).toBe("normal");
  });
});
