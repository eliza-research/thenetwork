import { describe, expect, test } from "vitest";
import { MEETUP_CITIES, MEETUP_CITY_COUNTS, MEETUP_PINNED, MEETUP_QUICK } from "../src/apps/meetup/world.ts";

describe("meetup world tables", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(MEETUP_CITIES)).toBe(true);
    expect(Object.isFrozen(MEETUP_CITY_COUNTS)).toBe(true);
    expect(Object.isFrozen(MEETUP_PINNED)).toBe(true);
    expect(Object.isFrozen(MEETUP_PINNED.seeds)).toBe(true);
    expect(Object.isFrozen(MEETUP_QUICK)).toBe(true);
    expect(Object.isFrozen(MEETUP_QUICK.seeds)).toBe(true);
  });
});
