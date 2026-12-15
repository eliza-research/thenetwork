import { describe, expect, test } from "vitest";
import { MemoryHotCache } from "../src/analytics/cache.ts";

describe("core-cache-subscribe-nonfunction", () => {
  test("core-cache-subscribe-nonfunction", async () => {
    { const cache = new MemoryHotCache({ clock: { now: () => 0 } }); expect(() => cache.subscribe("x", null as never)).toThrow(/handler/); }
    { const cache = new MemoryHotCache({ clock: { now: () => 0 } }); const seen: string[] = []; cache.subscribe("x", (m) => seen.push(m)); await cache.publish("x", "hi"); expect(seen).toEqual(["hi"]); }
  });
});
