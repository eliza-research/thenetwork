import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { withLLMCache } from "../src/llmCache.ts";
import type { LLM } from "../src/llm.ts";

describe("withLLMCache non-finite option guards", () => {
  test("falls back to DEFAULT_TTL_MS when ttlMs is NaN or Infinity so hits and expiration still work", async () => {
    const clock = new SimClock(1_000);
    let calls = 0;
    const llm: LLM = {
      async chat() {
        calls += 1;
        return `reply-${calls}`;
      },
    };

    const cachedNaN = withLLMCache(llm, { clock, ttlMs: Number.NaN });
    expect(await cachedNaN.chat([{ role: "user", content: "hello" }])).toBe("reply-1");
    expect(await cachedNaN.chat([{ role: "user", content: "hello" }])).toBe("reply-1");
    expect(calls).toBe(1);
    expect(cachedNaN.cacheStats().hits).toBe(1);

    clock.advance(60 * 60 * 1000 + 1);
    expect(await cachedNaN.chat([{ role: "user", content: "hello" }])).toBe("reply-2");
    expect(calls).toBe(2);

    const cachedInf = withLLMCache(llm, { clock, ttlMs: Number.POSITIVE_INFINITY });
    expect(await cachedInf.chat([{ role: "user", content: "inf" }])).toBe("reply-3");
    clock.advance(60 * 60 * 1000 + 1);
    expect(await cachedInf.chat([{ role: "user", content: "inf" }])).toBe("reply-4");
  });

  test("falls back to DEFAULT_MAX_ENTRIES when maxEntries is NaN or Infinity so eviction remains bounded", async () => {
    const clock = new SimClock(1_000);
    let calls = 0;
    const llm: LLM = {
      async chat() {
        calls += 1;
        return `reply-${calls}`;
      },
    };

    const cached = withLLMCache(llm, { clock, maxEntries: Number.NaN });
    for (let i = 0; i < 2050; i += 1) {
      await cached.chat([{ role: "user", content: `msg-${i}` }]);
    }
    expect(cached.cacheStats().size).toBeLessThanOrEqual(2048);
  });

  test("clamps -Infinity maxEntries and ttlMs to 1 like finite negative values", async () => {
    const clock = new SimClock(1_000);
    let calls = 0;
    const llm: LLM = {
      async chat() {
        calls += 1;
        return `reply-${calls}`;
      },
    };

    const cached = withLLMCache(llm, {
      clock,
      maxEntries: Number.NEGATIVE_INFINITY,
      ttlMs: Number.NEGATIVE_INFINITY,
    });
    expect(await cached.chat([{ role: "user", content: "a" }])).toBe("reply-1");
    expect(await cached.chat([{ role: "user", content: "b" }])).toBe("reply-2");
    expect(cached.cacheStats().size).toBe(1);

    clock.advance(1);
    expect(await cached.chat([{ role: "user", content: "b" }])).toBe("reply-3");
  });
});
