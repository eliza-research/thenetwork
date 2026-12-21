import { describe, expect, test } from "vitest";
import { MemoryHotCache } from "../src/analytics/cache.ts";
import { SimClock } from "../src/clock.ts";

describe("MemoryHotCache non-finite cap", () => {
  test("an infinite cap is bounded by the default instead of growing without limit", async () => {
    const cache = new MemoryHotCache({ clock: new SimClock(0), maxEntries: Number.POSITIVE_INFINITY });
    for (let i = 0; i < 10_005; i++) await cache.set(`k:${i}`, i, 60_000);
    expect(cache.size()).toBe(10_000);
    expect(await cache.get("k:0")).toBeUndefined();
    expect(await cache.get("k:10004")).toBe(10_004);
  });
  test("finite and NaN caps are unchanged", async () => {
    const clock = new SimClock(0);
    const small = new MemoryHotCache({ clock, maxEntries: 2 });
    await small.set("a", 1, 60_000);
    await small.set("b", 2, 60_000);
    await small.set("c", 3, 60_000);
    expect(small.size()).toBe(2);
    expect(await small.get("a")).toBeUndefined();
    const nanCap = new MemoryHotCache({ clock, maxEntries: Number.NaN });
    await nanCap.set("a", 1, 60_000);
    expect(await nanCap.get("a")).toBe(1);
  });
});
