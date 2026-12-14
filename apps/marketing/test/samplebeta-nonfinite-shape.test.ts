import { describe, expect, test } from "vitest";
import { Rng } from "../../../packages/core/src/rng.ts";
import { sampleBeta } from "../src/bandit.ts";

describe("sampleBeta shape guards", () => {
  test("a non-finite shape samples instead of throwing", () => {
    for (const [alpha, beta] of [[Number.NaN, 2], [2, Number.NaN], [Number.POSITIVE_INFINITY, 2], [2, Number.POSITIVE_INFINITY]] as const) {
      const value = sampleBeta(new Rng(7), alpha, beta);
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });
});
