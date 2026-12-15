import { describe, expect, it } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("spendTier case and padding normalization", () => {
  it("normalizes 'High' to 'high'", () => {
    const result = validateUnderstood({ spendTier: "High" });
    expect(result.spendTier).toBe("high");
  });
  it("normalizes '  low  ' to 'low'", () => {
    const result = validateUnderstood({ spendTier: "  low  " });
    expect(result.spendTier).toBe("low");
  });
  it("normalizes 'MODERATE' to 'moderate'", () => {
    const result = validateUnderstood({ spendTier: "MODERATE" });
    expect(result.spendTier).toBe("moderate");
  });
  it("throws on invalid spendTier", () => {
    expect(() => validateUnderstood({ spendTier: "invalid_tier" })).toThrow("bad_spend_tier");
  });
});
