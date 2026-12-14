import { describe, expect, test } from "vitest";
import { defaultLLMCacheKey } from "../src/llmCache.ts";

describe("core-llmcache-key-nonfinite-options", () => {
  test("core-llmcache-key-nonfinite-options", () => {
    const messages = [{ role: "user", content: "hi" }] as never; expect(defaultLLMCacheKey(messages, { temperature: Number.NaN })).not.toBe(defaultLLMCacheKey(messages)); expect(defaultLLMCacheKey(messages, { maxTokens: Number.POSITIVE_INFINITY })).not.toBe(defaultLLMCacheKey(messages)); expect(defaultLLMCacheKey(messages, { temperature: Number.NaN })).not.toBe(defaultLLMCacheKey(messages, { temperature: Number.POSITIVE_INFINITY }));
    expect(defaultLLMCacheKey(messages, { temperature: 0.5 })).toBe(defaultLLMCacheKey(messages, { temperature: 0.5 })); expect(defaultLLMCacheKey(messages)).toBe(defaultLLMCacheKey(messages, {}));
  });
});
