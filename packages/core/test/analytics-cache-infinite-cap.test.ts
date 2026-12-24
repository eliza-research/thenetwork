import { describe, expect, test } from "vitest";
import { MemoryHotCache } from "../src/analytics/cache.ts";
import { SimClock } from "../src/clock.ts";

describe("MemoryHotCache capacity bound", () => {
  test("an infinite maxEntries falls back to the default bound, not an unbounded cache", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 18, 12, 0, 0));
    const cache = new MemoryHotCache({ clock, maxEntries: Number.POSITIVE_INFINITY });
    for (let i = 0; i <= 10_000; i++) await cache.set(`k:${i}`, i, 60_000);
    expect(cache.size()).toBe(10_000);
    expect(await cache.get("k:0")).toBeUndefined();
    expect(await cache.get("k:10000")).toBe(10_000);
  });
});
