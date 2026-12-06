import { describe, expect, test } from "vitest";
import { defaultLLMCacheKey } from "../src/llmCache.ts";

describe("defaultLLMCacheKey request-shaping options", () => {
  test("separates fallback and temperature choices for the same messages", () => {
    const messages = [{ role: "user" as const, content: "hi" }];
    expect(defaultLLMCacheKey(messages, { fallback: false })).not.toBe(defaultLLMCacheKey(messages, { fallback: true }));
    expect(defaultLLMCacheKey(messages, { temperature: 0 })).not.toBe(defaultLLMCacheKey(messages, { temperature: 1 }));
    expect(defaultLLMCacheKey(messages, { fallback: false, temperature: 0 })).toBe(
      defaultLLMCacheKey(messages, { fallback: false, temperature: 0 }),
    );
  });
});
