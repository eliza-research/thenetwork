import { describe, expect, test } from "vitest";
import { MemoryHotCache } from "../src/analytics/cache.ts";
import { SimClock } from "../src/clock.ts";

describe("core-cache-duplicate-subscribe", () => {
  test("core-cache-duplicate-subscribe", async () => {
    const cache = new MemoryHotCache({ clock: new SimClock(1000) }); let seen = 0; const handler = () => { seen += 1; }; cache.subscribe("chan", handler); cache.subscribe("chan", handler); expect(await cache.publish("chan", "hi")).toBe(1); expect(seen).toBe(1);
    let other = 0; cache.subscribe("chan", () => { other += 1; }); expect(await cache.publish("chan", "again")).toBe(2); expect(other).toBe(1);
  });
});
