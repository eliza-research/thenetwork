import { describe, expect, test } from "vitest";
import { MemoryHotCache } from "../src/analytics/cache.ts";
import { SimClock } from "../src/clock.ts";

describe("core-analytics-cache-infinite-cap", () => {
  test("core-analytics-cache-infinite-cap", async () => {
    const cache = new MemoryHotCache({ clock: new SimClock(0), maxEntries: Number.POSITIVE_INFINITY }); for (let i = 0; i < 10_001; i++) await cache.set(`k${i}`, i, 60_000); expect(cache.size()).toBe(10_000);
    { const cache = new MemoryHotCache({ clock: new SimClock(0), maxEntries: 2 }); await cache.set("a", 1, 60_000); await cache.set("b", 2, 60_000); await cache.set("c", 3, 60_000); expect(cache.size()).toBe(2); }
  });
});
