import { describe, expect, test } from "vitest";
import { FRONTIER_REVIEW_MODELS, isFrontierReviewModel } from "../src/llm.ts";

describe("core-frontier-models-frozen", () => {
  test("core-frontier-models-frozen", () => {
    { expect(() => (FRONTIER_REVIEW_MODELS as Set<string>).add("qwen3-32b")).toThrow(/fixed/); expect(isFrontierReviewModel("qwen3-32b")).toBe(false); }
    { expect(isFrontierReviewModel("gpt-6-luna")).toBe(true); }
  });
});
