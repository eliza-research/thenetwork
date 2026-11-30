import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { MemoryHotCache } from "../src/analytics/cache.ts";

describe("MemoryHotCache.incr LRU and capacity handling", () => {
  test("does not evict an unrelated live entry when overwriting an existing non-numeric key at maxEntries", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const cache = new MemoryHotCache({ clock, maxEntries: 2 });

    await cache.set("keep", "live-value", 60_000);
    await cache.set("counter", "non-numeric", 60_000);

    expect(await cache.incr("counter", 60_000, 1)).toBe(1);
    expect(cache.size()).toBe(2);
    expect(await cache.get("keep")).toBe("live-value");
    expect(await cache.get("counter")).toBe(1);
  });

  test("refreshes LRU recency when incr resets an existing non-numeric key below capacity", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const cache = new MemoryHotCache({ clock, maxEntries: 3 });

    await cache.set("counter", "non-numeric", 60_000);
    await cache.set("second", "v", 60_000);

    // Resetting "counter" via incr should mark it most-recently-used so "second" is evicted first.
    expect(await cache.incr("counter", 60_000, 5)).toBe(5);
    await cache.set("third", "t", 60_000);
    await cache.set("fourth", "f", 60_000);

    expect(await cache.get("counter")).toBe(5);
    expect(await cache.get("third")).toBe("t");
    expect(await cache.get("fourth")).toBe("f");
    expect(await cache.get("second")).toBeUndefined();
  });
});
