import { describe, expect, test } from "vitest";
import { effectiveReviewShardCount, pickReviewJudgeShard } from "../service/review-judge.ts";

describe("review judge shard counts", () => {
  test("a non-finite shard count still names a real shard", () => {
    expect(pickReviewJudgeShard("opp-1", 1, Number.NaN)).toBe(0);
    expect(pickReviewJudgeShard("opp-1", 1, Number.POSITIVE_INFINITY)).toBeGreaterThanOrEqual(0);
    expect(effectiveReviewShardCount(Number.NaN, Number.NaN, Number.NaN, Number.NaN)).toBe(1);
  });

  test("finite shard counts keep their reading", () => {
    const shard = pickReviewJudgeShard("opp-1", 1, 4);
    expect(shard).toBeGreaterThanOrEqual(0);
    expect(shard).toBeLessThan(4);
    expect(effectiveReviewShardCount(10, 1_000_000, 1_000, 4)).toBe(4);
  });
});
