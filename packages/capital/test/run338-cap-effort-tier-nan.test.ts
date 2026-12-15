import { describe, expect, test } from "vitest";
import { effortTier } from "../src/levers.ts";

describe("cap-effort-tier-nan", () => {
  test("cap-effort-tier-nan", () => {
    expect(effortTier(NaN)).toBe(0); expect(effortTier(0)).toBe(0); expect(effortTier(1000)).toBe(3);
  });
});
