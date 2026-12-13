import { describe, expect, it } from "vitest";
import { riskTerms } from "../src/filters.ts";

describe("riskTerms blank configured term", () => {
  it("matches nothing for blank terms and still matches real terms", () => {
    const blank = { highRiskTerms: ["", "  "], highRiskPatterns: [], homeEntryTerms: [] } as never;
    expect(riskTerms(blank, "hello world, coffee on saturday")).toEqual([]);
    const real = { highRiskTerms: ["", "babysit"], highRiskPatterns: [], homeEntryTerms: [] } as never;
    expect(riskTerms(real, "please babysit tonight").length).toBeGreaterThan(0);
  });
});
