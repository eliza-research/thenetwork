import { describe, expect, test } from "vitest";
import { MEETUP_CITIES, MEETUP_CITY_COUNTS, MEETUP_PINNED, MEETUP_QUICK } from "../src/apps/meetup/world.ts";

describe("sim-meetup-presets-frozen", () => {
  test("sim-meetup-presets-frozen", () => {
    expect(Object.isFrozen(MEETUP_CITIES)).toBe(true); expect(Object.isFrozen(MEETUP_CITY_COUNTS)).toBe(true); expect(Object.isFrozen(MEETUP_PINNED)).toBe(true); expect(Object.isFrozen(MEETUP_PINNED.seeds)).toBe(true); expect(Object.isFrozen(MEETUP_QUICK)).toBe(true);
    expect(MEETUP_CITY_COUNTS.nyc).toBe(80); expect(MEETUP_PINNED.weeks).toBe(4);
  });
});
