import { describe, expect, test } from "vitest";
import { MemoryHotCache } from "../src/analytics/cache.ts";

describe("core-cache-clear-channels", () => {
  test("core-cache-clear-channels", () => {
    const cache = new MemoryHotCache({ clock: { now: () => 0 } }); let got = 0;
    cache.subscribe("chan", () => { got++; }); cache.clear();
    await expect(cache.publish("chan", "hi")).resolves.toBe(0); expect(got).toBe(0);
  });
});
