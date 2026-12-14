import { describe, expect, it } from "vitest";
import { effortTier } from "../src/levers.ts";

describe("effortTier non-finite balance", () => {
  it("tiers a finite balance", () => {
    expect(effortTier(0)).toBe(0);
    expect(effortTier(1e9)).toBe(3);
  });
  it("keeps a non-finite balance at the floor tier", () => {
    expect(effortTier(Infinity)).toBe(0);
    expect(effortTier(NaN)).toBe(0);
  });
});
