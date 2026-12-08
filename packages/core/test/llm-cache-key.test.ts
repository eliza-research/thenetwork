import { describe, expect, it } from "vitest";
import { defaultLLMCacheKey, InMemoryLLMCache, withLLMCache } from "../src/llmCache.js";
import type { LLM } from "../src/llm.js";

const messages = [{ role: "user" as const, content: "hello" }];

describe("defaultLLMCacheKey", () => {
  it("separates temperature, fallback, and singleRequest", () => {
    const base = defaultLLMCacheKey("model", messages, { temperature: 0 });
    expect(defaultLLMCacheKey("model", messages, { temperature: 1 })).not.toBe(base);
    expect(defaultLLMCacheKey("model", messages, { temperature: 0, fallback: false })).not.toBe(base);
    expect(defaultLLMCacheKey("model", messages, { temperature: 0, singleRequest: true })).not.toBe(base);
  });

  it("shares a key across deadlineMs", () => {
    expect(defaultLLMCacheKey("model", messages, { deadlineMs: 1000 })).toBe(
      defaultLLMCacheKey("model", messages, { deadlineMs: 5000 }),
    );
  });

  it("does not serve a warmer call from the deterministic cache entry", async () => {
    let calls = 0;
    const inner: LLM = {
      model: "fake",
      async chat() {
        calls += 1;
        return `answer ${calls}`;
      },
    };
    const cached = withLLMCache(inner, new InMemoryLLMCache(), { now: () => 0 });
    await cached.chat(messages, { temperature: 0 });
    await cached.chat(messages, { temperature: 0 });
    await cached.chat(messages, { temperature: 1 });
    expect(calls).toBe(2);
  });
});
