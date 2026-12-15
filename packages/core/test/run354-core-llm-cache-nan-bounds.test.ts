import { describe, expect, test } from "vitest";
import { withLLMCache } from "../src/llmCache.ts";

describe("core-llm-cache-nan-bounds", () => {
  test("core-llm-cache-nan-bounds", async () => {
    { let calls = 0; const llm = { chat: async () => "v" + ++calls }; const cache = withLLMCache(llm as never, { clock: { now: () => 1000 }, maxEntries: NaN, ttlMs: NaN } as never); await cache.chat([{ role: "user", content: "a" }] as never); await cache.chat([{ role: "user", content: "a" }] as never); expect(calls).toBe(1); expect(cache.cacheStats().size).toBe(1); }
    { let calls = 0; const llm = { chat: async () => "v" + ++calls }; const cache = withLLMCache(llm as never, { clock: { now: () => 1000 }, maxEntries: 1, ttlMs: 60000 }); await cache.chat([{ role: "user", content: "a" }] as never); await cache.chat([{ role: "user", content: "b" }] as never); expect(cache.cacheStats().size).toBe(1); }
  });
});
