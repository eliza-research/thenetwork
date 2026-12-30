import { describe, expect, test } from "vitest";
import { usageOf } from "../src/llm.ts";

describe("usageOf cost accounting", () => {
  test("a negative provider-reported cost does not credit the budget", () => {
    const u = usageOf({
      model: "gpt-6-luna",
      usage: { prompt_tokens: 1000, completion_tokens: 100, buyer_cost_micro: -5000 },
    });
    // Falls back to the price table: 1000 input + 100 output tokens.
    expect(u.costMicro).toBeCloseTo(150, 6);
    expect(u.costKnown).toBe(true);
  });

  test("a non-finite or negative usage.cost falls back to the price table", () => {
    for (const cost of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const u = usageOf({ model: "gpt-6-luna", usage: { prompt_tokens: 1000, completion_tokens: 0, cost } });
      expect(u.costMicro).toBeCloseTo(100, 6);
    }
  });

  test("malformed token counts read as zero, never as a negative or string count", () => {
    const u = usageOf({
      model: "gpt-6-luna",
      usage: {
        prompt_tokens: "1000",
        completion_tokens: -100,
        completion_tokens_details: { reasoning_tokens: Number.NaN },
        prompt_tokens_details: { cached_tokens: -5, cache_write_tokens: "10" },
      },
    });
    expect(u.usage).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      cachedPromptTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(u.costMicro).toBe(0);
  });

  test("cached and cache-write tokens cannot exceed the prompt they came from", () => {
    const u = usageOf({
      model: "gpt-6-luna",
      usage: {
        prompt_tokens: 100,
        completion_tokens: 0,
        prompt_tokens_details: { cached_tokens: 10_000, cache_write_tokens: 10_000 },
      },
    });
    expect(u.usage.cachedPromptTokens).toBe(100);
    expect(u.usage.cacheWriteTokens).toBe(0);
    expect(u.costMicro).toBeCloseTo(1, 6);
  });
});
