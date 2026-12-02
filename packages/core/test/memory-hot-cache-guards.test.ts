import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { MemoryHotCache } from "../src/analytics/cache.ts";

describe("MemoryHotCache non-finite guards", () => {
  test("ignores non-finite ttlMs in set and deletes any existing entry", async () => {
    const clock = new SimClock(1_000);
    const cache = new MemoryHotCache({ clock, maxEntries: 4 });
    await cache.set("k", "v1", 5_000);
    expect(await cache.get("k")).toBe("v1");

    await cache.set("k", "v2", Number.NaN);
    expect(await cache.get("k")).toBeUndefined();

    await cache.set("k2", "v3", Number.POSITIVE_INFINITY);
    expect(await cache.get("k2")).toBeUndefined();
  });

  test("falls back to default capacity when maxEntries is non-finite and bounds incr ttlMs", async () => {
    const clock = new SimClock(1_000);
    const cache = new MemoryHotCache({ clock, maxEntries: Number.NaN });
    await cache.set("a", 1, 5_000);
    expect(await cache.get("a")).toBe(1);

    const n = await cache.incr("counter", Number.NaN, 1);
    expect(n).toBe(1);
    clock.advance(2);
    expect(await cache.get("counter")).toBeUndefined();
  });

  test("overwriting an existing non-numeric key in incr does not evict an unrelated live key", async () => {
    const clock = new SimClock(1_000);
    const cache = new MemoryHotCache({ clock, maxEntries: 2 });
    await cache.set("keep", "alive", 10_000);
    await cache.set("slot", "string-value", 10_000);

    expect(await cache.incr("slot", 10_000, 1)).toBe(1);
    expect(await cache.get("keep")).toBe("alive");
  });
});
