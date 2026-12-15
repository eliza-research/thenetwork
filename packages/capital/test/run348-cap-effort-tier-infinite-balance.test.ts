import { describe, expect, test } from "vitest";
import { effortTier } from "../src/levers.ts";

describe("cap-effort-tier-infinite-balance", () => {
  test("cap-effort-tier-infinite-balance", () => {
    expect(effortTier(Number.POSITIVE_INFINITY)).toBe(0);
    expect(effortTier(Number.NaN)).toBe(0);
    expect(effortTier(1000)).toBe(3);
    expect(effortTier(0)).toBe(0);
  });
});
