import { describe, expect, it } from "vitest";
import { MemoryHotCache } from "../src/analytics/cache.ts";
describe("MemoryHotCache.incr ttl", () => {
  it("refuses zero and negative ttls", async () => {
    const cache = new MemoryHotCache({ clock: { now: () => 0 } });
    await expect(cache.incr("k", 0)).rejects.toThrow(RangeError);
    await expect(cache.incr("k", -5000)).rejects.toThrow(RangeError);
    await expect(cache.incr("k", 1000)).resolves.toBe(1);
  });
});
