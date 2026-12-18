import { describe, expect, test } from "vitest";
import { MemoryHotCache } from "../src/analytics/cache.ts";
import { SimClock } from "../src/clock.ts";

describe("MemoryHotCache.incr ttl", () => {
  test("a zero or negative ttl is refused instead of creating a live counter", async () => {
    const cache = new MemoryHotCache({ clock: new SimClock(0) });
    await expect(cache.incr("k", 0)).rejects.toThrow(RangeError);
    await expect(cache.incr("k", -1000)).rejects.toThrow(RangeError);
    expect(await cache.get("k")).toBeUndefined();
    expect(cache.size()).toBe(0);
  });

  test("a positive ttl still creates and increments the counter", async () => {
    const cache = new MemoryHotCache({ clock: new SimClock(0) });
    expect(await cache.incr("k", 1000)).toBe(1);
    expect(await cache.incr("k", 1000)).toBe(2);
    expect(await cache.get("k")).toBe(2);
  });
});
