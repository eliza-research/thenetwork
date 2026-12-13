import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { MemoryHotCache } from "../src/analytics/cache.ts";

describe("MemoryHotCache non-finite ttl", () => {
  test("Infinity ttl stores nothing and incr refuses it", async () => {
    const cache = new MemoryHotCache({ clock: new SimClock(1000) });
    await cache.set("k", "v", Infinity);
    expect(await cache.get("k")).toBeUndefined();
    expect(cache.size()).toBe(0);
    await expect(cache.incr("n", Infinity)).rejects.toThrow(/must be finite/);
    await cache.set("k", "v", 60_000);
    expect(await cache.get("k")).toBe("v");
    expect(await cache.incr("n", 60_000)).toBe(1);
  });
});
