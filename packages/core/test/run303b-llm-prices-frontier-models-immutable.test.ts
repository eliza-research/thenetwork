import { describe, expect, test } from "vitest";
import { FRONTIER_REVIEW_MODELS, isFrontierReviewModel, OPENAI_PRICES, priceFor } from "../src/llm.ts";

describe("model prices / frontier models immutable", () => {
  test("prices are frozen and frontier models cannot be changed through the export", () => {
    expect(Object.isFrozen(OPENAI_PRICES)).toBe(true);
    expect(Object.isFrozen(OPENAI_PRICES["gpt-6-luna"])).toBe(true);
    expect(() => (OPENAI_PRICES["gpt-6-luna"] as { input: number }).input = 0).toThrow();
    expect(priceFor("gpt-6-luna")?.input).toBe(0.10);
    expect(() => (FRONTIER_REVIEW_MODELS as Set<string>).add("qwen3-32b")).toThrow();
    expect(isFrontierReviewModel("gpt-6-luna")).toBe(true);
    expect(isFrontierReviewModel("qwen3-32b")).toBe(false);
  });
});
