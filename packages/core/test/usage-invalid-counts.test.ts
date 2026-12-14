import { describe, expect, test } from "vitest";
import { usageOf } from "../src/llm.ts";

describe("usageOf provider counts", () => {
  test("negative, non-finite and non-numeric counts read as zero", () => {
    const out = usageOf({
      model: "unknown-model",
      usage: {
        prompt_tokens: -100,
        completion_tokens: Infinity,
        buyer_cost_micro: -500,
        prompt_tokens_details: { cached_tokens: -5, cache_write_tokens: "300" },
        completion_tokens_details: { reasoning_tokens: "40" },
      },
    });
    expect(out.usage).toEqual({
      promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedPromptTokens: 0, cacheWriteTokens: 0,
    });
    expect(out.costMicro).toBe(0);
  });

  test("cached and written tokens cannot exceed the prompt, and real counts are kept", () => {
    const over = usageOf({
      model: "gpt-6-luna",
      usage: {
        prompt_tokens: 100, completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 500, cache_write_tokens: 500 },
      },
    });
    expect(over.usage.cachedPromptTokens).toBe(100);
    expect(over.usage.cacheWriteTokens).toBe(0);
    const real = usageOf({
      model: "gpt-6-luna",
      usage: {
        prompt_tokens: 2000, completion_tokens: 100,
        prompt_tokens_details: { cached_tokens: 1200, cache_write_tokens: 300 },
        completion_tokens_details: { reasoning_tokens: 40 },
      },
    });
    expect(real.usage).toEqual({
      promptTokens: 2000, completionTokens: 100, reasoningTokens: 40, cachedPromptTokens: 1200, cacheWriteTokens: 300,
    });
    expect(real.costMicro).toBeGreaterThan(0);
  });
});
