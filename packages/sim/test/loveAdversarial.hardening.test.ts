import { describe, expect, it } from "vitest";
import { loveRelayAdversarial } from "../src/apps/love/adversarial.ts";

describe("loveRelayAdversarial hardening", () => {
  it("sanitizes non-finite and negative perCity/pairs options without crashing or hanging", () => {
    const results = loveRelayAdversarial(101, { perCity: Number.NaN, pairs: Number.POSITIVE_INFINITY });
    expect(results).toHaveLength(7);
    for (const r of results) {
      expect(r.failures).toEqual([]);
      expect(r.cases).toBeGreaterThan(0);
    }

    const negResults = loveRelayAdversarial(101, { perCity: -5, pairs: 2 });
    expect(negResults).toHaveLength(7);
    expect(negResults.find((r) => r.scenario === "swap_before_yes")?.controls.n).toBe(2);
  });

  it("handles zero pairs and small populations cleanly without infinite loops in partner()", () => {
    const zeroPairResults = loveRelayAdversarial(7, { perCity: 10, pairs: 0 });
    expect(zeroPairResults).toHaveLength(7);
    expect(zeroPairResults.find((r) => r.scenario === "swap_before_yes")?.cases).toBe(0);
    expect(zeroPairResults.find((r) => r.scenario === "probing_asks")?.cases).toBe(0);
  });
});
