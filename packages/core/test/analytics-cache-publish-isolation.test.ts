import { describe, expect, test } from "vitest";
import { MemoryHotCache } from "../src/analytics/cache.ts";
import { SimClock } from "../src/clock.ts";

describe("MemoryHotCache publish isolation", () => {
  test("a throwing subscriber does not starve later subscribers or the publisher", async () => {
    const cache = new MemoryHotCache({ clock: new SimClock(0) });
    const seen: string[] = [];
    cache.subscribe("obs:love", () => { throw new Error("boom"); });
    cache.subscribe("obs:love", msg => { seen.push(msg); });
    await expect(cache.publish("obs:love", "tick")).resolves.toBe(1);
    expect(seen).toEqual(["tick"]);
  });
});
