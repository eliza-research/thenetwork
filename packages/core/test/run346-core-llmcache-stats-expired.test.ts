import { describe, expect, test } from "vitest";
import { withLLMCache } from "../src/llmCache.ts";

describe("core-llmcache-stats-expired", () => {
  test("core-llmcache-stats-expired", async () => {
    { let now = 1000; const clock = { now: () => now }; const cached = withLLMCache({ chat: async () => "ok" } as never, { clock, ttlMs: 100 }); await cached.chat([{ role: "user", content: "x" }]); now = 2000; expect(cached.cacheStats().size).toBe(0); }
    { let now = 1000; const clock = { now: () => now }; const cached = withLLMCache({ chat: async () => "ok" } as never, { clock, ttlMs: 10000 }); await cached.chat([{ role: "user", content: "x" }]); expect(cached.cacheStats().size).toBe(1); }
  });
});
