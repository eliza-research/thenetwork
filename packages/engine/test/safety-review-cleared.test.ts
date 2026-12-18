import { describe, expect, test } from "vitest";
import { safetyReviewCleared } from "../src/packs/safety.ts";

const facet = (tags: string[], observedAt: number, provenance = "vouched") =>
  ({ tags, observedAt, provenance }) as never;

describe("safetyReviewCleared", () => {
  test("a minor signal with a non-finite time is not closed by an earlier clear", () => {
    const now = 10_000;
    const cleared = facet(["review:cleared"], 5_000);
    expect(safetyReviewCleared([cleared, facet(["safety:minor"], Number.NaN)], now)).toBe(false);
    expect(safetyReviewCleared([cleared, facet(["safety:minor"], Number.NEGATIVE_INFINITY)], now)).toBe(false);
    expect(safetyReviewCleared([cleared, facet(["verify:age:fail"], Number.NaN)], now)).toBe(false);
  });

  test("a later clear still closes an earlier finite signal", () => {
    const now = 10_000;
    expect(safetyReviewCleared([facet(["safety:minor"], 4_000), facet(["review:cleared"], 5_000)], now)).toBe(true);
    expect(safetyReviewCleared([facet(["safety:minor"], 6_000), facet(["review:cleared"], 5_000)], now)).toBe(false);
  });
});
