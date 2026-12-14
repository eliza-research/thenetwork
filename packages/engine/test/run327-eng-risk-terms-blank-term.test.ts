import { describe, expect, test } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts"; import { riskTerms } from "../src/filters.ts";

describe("eng-risk-terms-blank-term", () => {
  test("eng-risk-terms-blank-term", () => {
    expect(riskTerms({ ...DEFAULT_CONFIG, highRiskTerms: [""], highRiskPatterns: [] }, "hello there")).toEqual([]);
    expect(riskTerms({ ...DEFAULT_CONFIG, highRiskTerms: ["cash"], highRiskPatterns: [] }, "send cash please")).toContain("cash");
  });
});
