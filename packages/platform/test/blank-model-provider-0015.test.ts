import { describe, expect, test } from "vitest";
import { modelProviderFacts } from "../src/env.ts";

describe("modelProviderFacts provider names", () => {
  test("a blank provider name falls back to the default instead of reading as unknown", () => {
    const facts = modelProviderFacts({ JUDGE_PROVIDER: "   ", RECOMMENDER_PROVIDER: "", SURPLUS_API_KEY: "key" });
    expect(facts.unknown).toBe(false);
    expect(facts.modelProvider).toBe(true);
  });
});
