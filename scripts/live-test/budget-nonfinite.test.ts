import { describe, expect, test } from "vitest";
import { assertWithinBudget, LiveTestSafetyError } from "./safety.ts";

const budget = { limitUsd: 2, spentUsd: 1, requests: 10, maxRequests: 150 };

describe("assertWithinBudget finite state", () => {
  test("a NaN or infinite budget field or estimate is refused", () => {
    expect(() => assertWithinBudget({ ...budget, spentUsd: NaN })).toThrow(LiveTestSafetyError);
    expect(() => assertWithinBudget({ ...budget, limitUsd: NaN })).toThrow(LiveTestSafetyError);
    expect(() => assertWithinBudget({ ...budget, requests: NaN })).toThrow(LiveTestSafetyError);
    expect(() => assertWithinBudget({ ...budget, maxRequests: Infinity })).toThrow(LiveTestSafetyError);
    expect(() => assertWithinBudget(budget, NaN, 1)).toThrow(LiveTestSafetyError);
    expect(() => assertWithinBudget(budget, 0.1, Infinity)).toThrow(LiveTestSafetyError);
    expect(() => assertWithinBudget({ ...budget, spentUsd: -1 })).toThrow(LiveTestSafetyError);
  });

  test("a finite budget inside its caps still passes, and over-cap still throws", () => {
    expect(() => assertWithinBudget(budget, 0.5, 5)).not.toThrow();
    expect(() => assertWithinBudget(budget, 1.5, 1)).toThrow(LiveTestSafetyError);
    expect(() => assertWithinBudget(budget, 0.1, 200)).toThrow(LiveTestSafetyError);
  });
});
