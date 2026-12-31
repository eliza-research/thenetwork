import { describe, expect, test } from "vitest";
import { engineJudgeLimitsFromEnv, reviewJudgeLimitsFromEnv } from "../service/review-judge.ts";

describe("review judge env limits read as written", () => {
  test("non-decimal spellings are refused instead of silently rescaling a limit", () => {
    expect(() => reviewJudgeLimitsFromEnv({ NETWORK_REVIEW_JUDGE_MAX_REQUESTS: "0x10" })).toThrow(/positive whole number/);
    expect(() => reviewJudgeLimitsFromEnv({ NETWORK_REVIEW_JUDGE_MAX_REQUESTS: "1e3" })).toThrow(/positive whole number/);
    expect(() => reviewJudgeLimitsFromEnv({ NETWORK_REVIEW_JUDGE_BUDGET_USD: "0x10" })).toThrow(/positive number of US dollars/);
    expect(() => engineJudgeLimitsFromEnv({ NETWORK_ENGINE_JUDGE_MAX_REQUESTS: "0b101" })).toThrow(/positive whole number/);
  });

  test("plain decimal limits keep their values", () => {
    expect(reviewJudgeLimitsFromEnv({ NETWORK_REVIEW_JUDGE_MAX_REQUESTS: "250", NETWORK_REVIEW_JUDGE_BUDGET_USD: "2.50" }))
      .toMatchObject({ requestLimit: 250, budgetMicros: 2_500_000 });
    expect(reviewJudgeLimitsFromEnv({ NETWORK_REVIEW_JUDGE_BUDGET_USD: ".5" })).toMatchObject({ budgetMicros: 500_000 });
    expect(reviewJudgeLimitsFromEnv({ NETWORK_REVIEW_JUDGE_BUDGET_USD: "5." })).toMatchObject({ budgetMicros: 5_000_000 });
    expect(() => reviewJudgeLimitsFromEnv({ NETWORK_REVIEW_JUDGE_BUDGET_USD: "." })).toThrow(/positive number of US dollars/);
    expect(engineJudgeLimitsFromEnv({})).toEqual({ maxCostMicro: 2_000_000, maxRequests: 200 });
  });
});
