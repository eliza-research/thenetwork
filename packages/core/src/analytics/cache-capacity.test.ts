import { describe, expect, it } from "vitest";
import { MemoryHotCache } from "./cache.ts";

describe("MemoryHotCache capacity", () => {
  it("a non-finite maxEntries falls back to the default bound, not an unbounded cache", async () => {
    const cache = new MemoryHotCache({ clock: { now: () => 1_000 } as never, maxEntries: Infinity });
    for (let i = 0; i < 10_001; i++) await cache.set(`k${i}`, i, 60_000);
    expect(cache.size()).toBe(10_000);
  });
});
