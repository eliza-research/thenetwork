import { describe, expect, test } from "vitest";
import { MemoryHotCache } from "../src/analytics/cache.ts";
describe("MemoryHotCache publish isolation", () => {
  test("a throwing subscriber does not starve later subscribers", async () => {
    const cache = new MemoryHotCache({ clock: { now: () => 1000 }, maxEntries: Number.POSITIVE_INFINITY });
    const seen: string[] = [];
    cache.subscribe("chan", () => { throw new Error("boom"); });
    cache.subscribe("chan", (message) => { seen.push(message); });
    expect(await cache.publish("chan", "hello")).toBe(1);
    expect(seen).toEqual(["hello"]);
  });
});
