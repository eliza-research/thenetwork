import { describe, expect, test } from "vitest";
import { defaultLLMCacheKey, withLLMCache } from "../src/llmCache.ts";
import type { ChatMessage, ChatOptions, LLM } from "../src/llm.ts";
const messages: ChatMessage[] = [{ role: "user", content: "hi" }];
describe("defaultLLMCacheKey", () => {
  test("separates answers by temperature and provider-fallback permission", () => {
    const base = defaultLLMCacheKey(messages, { temperature: 0 });
    expect(defaultLLMCacheKey(messages, { temperature: 1 })).not.toBe(base);
    expect(defaultLLMCacheKey(messages, {})).not.toBe(base);
    expect(defaultLLMCacheKey(messages, { temperature: 0, fallback: false })).not.toBe(base);
    expect(defaultLLMCacheKey(messages, { temperature: 0, singleRequest: true })).not.toBe(base);
    expect(defaultLLMCacheKey(messages, { temperature: 0, deadlineMs: 5 })).toBe(base);
  });
  test("a warmer call is not served the cached deterministic answer", async () => {
    let calls = 0;
    const llm: LLM = { async chat(_messages: ChatMessage[], opts?: ChatOptions) { calls += 1; return `call ${calls} at temperature ${opts?.temperature}`; } };
    const cached = withLLMCache(llm, { clock: { now: () => 1_000 } });
    await expect(cached.chat(messages, { temperature: 0 })).resolves.toBe("call 1 at temperature 0");
    await expect(cached.chat(messages, { temperature: 1 })).resolves.toBe("call 2 at temperature 1");
    await expect(cached.chat(messages, { temperature: 0 })).resolves.toBe("call 1 at temperature 0");
    expect(calls).toBe(2);
  });
});
