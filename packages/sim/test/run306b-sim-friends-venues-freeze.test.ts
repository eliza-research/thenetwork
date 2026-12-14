import { describe, expect, test } from "vitest";
import { VENUES, VENUE_BY_ID } from "../src/apps/friends/world.ts";

describe("friends venues", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(VENUES)).toBe(true);
    expect(VENUE_BY_ID.size).toBe(VENUES.length);
    expect(VENUE_BY_ID.get(VENUES[0]!.id)).toBe(VENUES[0]);
    expect(() => (VENUE_BY_ID as Map<string, unknown>).set("x", undefined)).toThrow(TypeError);
    expect(() => (VENUE_BY_ID as Map<string, unknown>).clear()).toThrow(TypeError);
  });
});
