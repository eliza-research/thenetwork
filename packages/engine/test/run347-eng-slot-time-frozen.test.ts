import { describe, expect, test } from "vitest";
import { SLOT_TIME } from "../src/packs/friendship/info.ts";

describe("eng-slot-time-frozen", () => {
  test("eng-slot-time-frozen", () => {
    expect(Object.isFrozen(SLOT_TIME)).toBe(true);
    expect(Object.isFrozen(SLOT_TIME.mon_eve)).toBe(true);
    expect(SLOT_TIME.sat_am).toEqual({ day: 6, hour: 10 });
  });
});
