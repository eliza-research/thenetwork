import { describe, expect, test } from "vitest";
import { withLLMCache } from "../src/llmCache.ts";

describe("core-llmcache-nan-ttl", () => {
  test("core-llmcache-nan-ttl", () => {
    let calls = 0;
    const cached = withLLMCache({ chat: async () => { calls++; return "ok"; } } as never, { clock: { now: () => 1000 }, ttlMs: Number.NaN });
    await cached.chat([{ role: "user", content: "hi" }] as never);
    await cached.chat([{ role: "user", content: "hi" }] as never);
    expect(calls).toBe(1);
  });
});
