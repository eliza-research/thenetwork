import { describe, expect, test } from "vitest";
import { slotStart } from "../service/packs.ts";

describe("slotStart unknown slots", () => {
  test("a slot named like an Object member is unknown, not a concrete time", () => {
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    for (const slot of ["constructor", "toString", "hasOwnProperty", "__proto__", "nope"]) {
      expect(slotStart(slot, now)).toBeUndefined();
    }
  });

  test("a real slot still resolves at least a day out", () => {
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    const start = slotStart("sat_day", now);
    expect(start).toBeDefined();
    expect(start!).toBeGreaterThan(now + 24 * 60 * 60 * 1000);
  });
});
