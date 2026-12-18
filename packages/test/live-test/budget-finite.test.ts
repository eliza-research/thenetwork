import { describe, expect, it } from "vitest";
import { assertWithinBudget, LiveTestSafetyError, parseBudgetConfig } from "./safety.ts";

const budget = { limitUsd: 2, spentUsd: 1.99, requests: 149, maxRequests: 150 };

describe("live-test budget figures", () => {
  it("refuses a non-finite estimate instead of letting it past the guard", () => {
    expect(() => assertWithinBudget(budget, Number.NaN, Number.NaN)).toThrow(LiveTestSafetyError);
    expect(() => assertWithinBudget({ ...budget, spentUsd: Number.NaN })).toThrow(LiveTestSafetyError);
    expect(() => assertWithinBudget({ ...budget, limitUsd: Number.POSITIVE_INFINITY })).toThrow(LiveTestSafetyError);
  });

  it("still allows an ordinary in-budget estimate", () => {
    expect(() => assertWithinBudget(budget, 0.005, 1)).not.toThrow();
  });

  it("refuses a fractional request cap instead of flooring it", () => {
    expect(() => parseBudgetConfig({ LIVE_TEST_MAX_REQUESTS: "0.5" })).toThrow(LiveTestSafetyError);
    expect(() => parseBudgetConfig({ LIVE_TEST_MAX_REQUESTS: "2.9" })).toThrow(LiveTestSafetyError);
    expect(parseBudgetConfig({ LIVE_TEST_MAX_REQUESTS: "25" }).maxRequests).toBe(25);
  });
});
