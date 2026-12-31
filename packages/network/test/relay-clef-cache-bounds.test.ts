import { describe, expect, test } from "vitest";
import { createRelayClefCache, RELAY_CLEF_CACHE_MAX, RELAY_CLEF_CACHE_TTL_MS } from "../service/relay-endpoint.ts";

const result = { answers: {} } as never;

describe("createRelayClefCache bounds", () => {
  test("a corrupt entry bound falls back to the default cap, not no cap", () => {
    for (const maxEntries of [Number.NaN, Number.POSITIVE_INFINITY, 0, -3]) {
      const cache = createRelayClefCache({ maxEntries, now: () => 0 });
      for (let i = 0; i < RELAY_CLEF_CACHE_MAX + 5; i++) cache.record(`k${i}`, result);
      expect(cache.size).toBe(RELAY_CLEF_CACHE_MAX);
    }
  });

  test("a corrupt ttl falls back to the default expiry, not forever", () => {
    let now = 0;
    const cache = createRelayClefCache({ ttlMs: Number.NaN, now: () => now });
    cache.record("k", result);
    now = RELAY_CLEF_CACHE_TTL_MS - 1;
    expect(cache.answers("k")).toBe(result);
    now = RELAY_CLEF_CACHE_TTL_MS;
    expect(cache.answers("k")).toBeUndefined();
  });

  test("a sub-1 bound falls back instead of flooring to a zero bound", () => {
    let now = 0;
    const cache = createRelayClefCache({ maxEntries: 0.5, ttlMs: 0.5, now: () => now });
    cache.record("k", result);
    expect(cache.size).toBe(1);
    now = 1;
    expect(cache.answers("k")).toBe(result);
  });

  test("a real bound is honoured as a whole count", () => {
    const cache = createRelayClefCache({ maxEntries: 2.9, ttlMs: 1000, now: () => 0 });
    cache.record("a", result);
    cache.record("b", result);
    cache.record("c", result);
    expect(cache.size).toBe(2);
    expect(cache.answers("a")).toBeUndefined();
  });
});
