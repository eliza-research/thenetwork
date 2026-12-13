import { describe, expect, it } from "vitest";
import { withLLMCache } from "../src/llmCache.ts";
describe("withLLMCache infinite bounds", () => {
  it("expires entries instead of keeping them forever", async () => {
    let now = 0;
    let calls = 0;
    const llm = { chat: async () => `reply-${++calls}` } as never;
    const cached = withLLMCache(llm, { clock: { now: () => now }, maxEntries: Infinity, ttlMs: Infinity });
    expect(await cached.chat([{ role: "user", content: "hi" }])).toBe("reply-1");
    now += 16 * 60_000;
    expect(await cached.chat([{ role: "user", content: "hi" }])).toBe("reply-2");
  });
});
