import { describe, expect, test } from "vitest";
import { defaultLLMCacheKey } from "../src/llmCache.ts";
describe("llm cache key non-finite options", () => {
  test("NaN and Infinity options do not collide with unset", () => {
    const msgs = [{ role: "user", content: "hi" }] as never;
    expect(defaultLLMCacheKey(msgs, { temperature: Number.NaN } as never)).not.toBe(defaultLLMCacheKey(msgs));
    expect(defaultLLMCacheKey(msgs, { temperature: Number.POSITIVE_INFINITY } as never)).not.toBe(defaultLLMCacheKey(msgs));
    expect(defaultLLMCacheKey(msgs, { maxTokens: Number.NaN } as never)).not.toBe(defaultLLMCacheKey(msgs));
    expect(defaultLLMCacheKey(msgs, { temperature: 0.5 } as never)).toBe(defaultLLMCacheKey(msgs, { temperature: 0.5 } as never));
  });
});
