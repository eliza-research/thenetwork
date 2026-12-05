import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { MemoryHotCache } from "../src/analytics/cache.ts";

describe("MemoryHotCache TTL, capacity, and incr LRU guards", () => {
  test("treats NaN and Infinity ttlMs in set() as non-storable instead of never-expiring", async () => {
    const clock = new SimClock(1_000);
    const cache = new MemoryHotCache({ clock });

    await cache.set("k", "initial", 5_000);
    expect(await cache.get("k")).toBe("initial");

    await cache.set("k", "bad-nan", Number.NaN);
    expect(await cache.get("k")).toBeUndefined();

    await cache.set("k2", "bad-inf", Number.POSITIVE_INFINITY);
    expect(await cache.get("k2")).toBeUndefined();
  });

  test("guards NaN/+Infinity maxEntries to default capacity and clamps -Infinity to 1", async () => {
    const clock = new SimClock(1_000);
    const cacheClamp = new MemoryHotCache({ clock, maxEntries: Number.NEGATIVE_INFINITY });
    await cacheClamp.set("a", 1, 10_000);
    await cacheClamp.set("b", 2, 10_000);
    expect(cacheClamp.size()).toBe(1);
    expect(await cacheClamp.get("b")).toBe(2);

    const cacheNaN = new MemoryHotCache({ clock, maxEntries: Number.NaN });
    await cacheNaN.set("a", 1, 10_000);
    expect(await cacheNaN.get("a")).toBe(1);
  });

  test("incr() overwrites an existing non-number key at capacity without evicting an unrelated entry and refreshes LRU order", async () => {
    const clock = new SimClock(1_000);
    const cache = new MemoryHotCache({ clock, maxEntries: 2 });

    await cache.set("first", "not-a-number", 10_000);
    await cache.set("second", "keep-me", 10_000);

    // Overwriting "first" at capacity should keep "second" and move "first" to MRU
    expect(await cache.incr("first", 10_000, 3)).toBe(3);
    expect(await cache.get("second")).toBe("keep-me");
    expect(await cache.get("first")).toBe(3);

    // NaN ttlMs in incr() should expire after 1ms instead of never expiring
    expect(await cache.incr("nan-ttl", Number.NaN, 1)).toBe(1);
    clock.advance(2);
    expect(await cache.get("nan-ttl")).toBeUndefined();
  });
});
