import { describe, expect, test } from "vitest";
import { MemoryHotCache } from "../src/analytics/cache.ts";

describe("core-cache-publish-throwing-listener", () => {
  test("core-cache-publish-throwing-listener", async () => {
    const cache = new MemoryHotCache({ clock: { now: () => 0 } }); const seen: string[] = []; cache.subscribe("c", () => { throw new Error("boom"); }); cache.subscribe("c", m => seen.push(m));
    await expect(cache.publish("c", "hello")).resolves.toBe(1); expect(seen).toEqual(["hello"]);
    const calm = new MemoryHotCache({ clock: { now: () => 0 } }); calm.subscribe("c", m => seen.push(m)); await expect(calm.publish("c", "again")).resolves.toBe(1);
  });
});
