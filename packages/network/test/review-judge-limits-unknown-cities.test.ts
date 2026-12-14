import { describe, expect, test } from "vitest";
import { scaledReviewJudgeLimits, type ReviewJudgeLimits } from "../service/review-judge.ts";

const limits: ReviewJudgeLimits = {
  budgetMicros: 5_000_000,
  requestLimit: 100,
  budgetExplicit: false,
  requestLimitExplicit: false,
};

describe("scaledReviewJudgeLimits with an unknown city count", () => {
  test("a NaN city count scales as one city, not as NaN limits", () => {
    const scaled = scaledReviewJudgeLimits(limits, Number.NaN);
    expect(scaled).toEqual(scaledReviewJudgeLimits(limits, 1));
    for (const value of Object.values(scaled)) expect(Number.isFinite(value)).toBe(true);
  });

  test("finite and infinite city counts keep their scaling", () => {
    expect(scaledReviewJudgeLimits(limits, 2).requestLimit).toBe(200);
    expect(scaledReviewJudgeLimits(limits, Number.POSITIVE_INFINITY).requestLimit).toBeGreaterThan(200);
    expect(scaledReviewJudgeLimits(limits, 0)).toEqual(scaledReviewJudgeLimits(limits, 1));
  });
});
