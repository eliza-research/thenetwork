import { describe, expect, test } from "vitest";
import { MemoryHotCache } from "../src/analytics/cache.ts"; import { SimClock } from "../src/clock.ts";

describe("core-cache-incr-negative-ttl", () => {
  test("core-cache-incr-negative-ttl", () => {
    const cache = new MemoryHotCache({ clock: new SimClock(0) });
    await expect(cache.incr("k", -1000)).rejects.toThrow(RangeError);
    await expect(cache.incr("k", 1000)).resolves.toBe(1);
  });
});
