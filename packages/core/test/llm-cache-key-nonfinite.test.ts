import { describe, expect, test } from "vitest";
import { defaultLLMCacheKey } from "../src/llmCache.ts";

const messages = [{ role: "user" as const, content: "hello" }];

describe("defaultLLMCacheKey non-finite options", () => {
  test("a NaN or infinite option keys apart from an absent one", () => {
    expect(defaultLLMCacheKey(messages, { temperature: Number.NaN })).not.toBe(defaultLLMCacheKey(messages));
    expect(defaultLLMCacheKey(messages, { maxTokens: Number.POSITIVE_INFINITY })).not.toBe(defaultLLMCacheKey(messages));
    expect(defaultLLMCacheKey(messages, { temperature: Number.NaN }))
      .not.toBe(defaultLLMCacheKey(messages, { temperature: Number.POSITIVE_INFINITY }));
  });

  test("absent and finite options keep their key", () => {
    expect(defaultLLMCacheKey(messages)).toBe(defaultLLMCacheKey(messages, {}));
    expect(defaultLLMCacheKey(messages, { temperature: 0.5, maxTokens: 10 }))
      .toBe(defaultLLMCacheKey(messages, { temperature: 0.5, maxTokens: 10 }));
    expect(defaultLLMCacheKey(messages, { temperature: 0.5 })).not.toBe(defaultLLMCacheKey(messages));
  });
});
