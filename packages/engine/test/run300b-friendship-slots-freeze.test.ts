import { describe, expect, test } from "vitest";
import { FRIENDSHIP_SLOTS, FT, FTT, SLOT_TIME } from "../src/packs/friendship/info.ts";

describe("friendship tag/slot freeze", () => {
  test("facet tags, slot list and slot times are frozen", () => {
    expect(Object.isFrozen(FT)).toBe(true);
    expect(Object.isFrozen(FTT)).toBe(true);
    expect(Object.isFrozen(FRIENDSHIP_SLOTS)).toBe(true);
    expect(Object.isFrozen(SLOT_TIME)).toBe(true);
    expect(Object.isFrozen(SLOT_TIME.mon_eve)).toBe(true);
    expect(() => (FT as { age: string }).age = "verify:other:").toThrow();
    expect(() => (SLOT_TIME.mon_eve as { hour: number }).hour = 3).toThrow();
    expect(FT.age).toBe("verify:age:");
    expect(SLOT_TIME.mon_eve).toEqual({ day: 1, hour: 19 });
  });
});
