import { describe, expect, test } from "vitest";
import type { LLM } from "../src/llm.ts";
import { withLLMCache } from "../src/llmCache.ts";

describe("withLLMCache with NaN bounds", () => {
  test("a NaN ttlMs uses the default TTL and entries expire and hit normally", async () => {
    let now = 1_700_000_000_000;
    let calls = 0;
    const llm: LLM = { chat: async () => `answer-${++calls}` };
    const cached = withLLMCache(llm, { clock: { now: () => now }, ttlMs: Number.NaN, maxEntries: Number.NaN });
    const msgs = [{ role: "user" as const, content: "classify" }];

    expect(await cached.chat(msgs)).toBe("answer-1");
    expect(await cached.chat(msgs)).toBe("answer-1");
    expect(cached.cacheStats()).toEqual({ hits: 1, misses: 1, coalesced: 0, size: 1 });

    now += 15 * 60_000;
    expect(await cached.chat(msgs)).toBe("answer-2");
    expect(cached.cacheStats().size).toBe(1);
  });

  test("a NaN maxEntries uses the default cap instead of growing without bound", async () => {
    const llm: LLM = { chat: async (messages) => `answer:${messages[0]!.content}` };
    const cached = withLLMCache(llm, { clock: { now: () => 1_700_000_000_000 }, maxEntries: Number.NaN });

    for (let i = 0; i < 513; i++) {
      await cached.chat([{ role: "user", content: `request-${i}` }]);
    }
    expect(cached.cacheStats().size).toBe(512);
  });
});
