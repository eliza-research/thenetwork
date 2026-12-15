import { describe, expect, test } from "vitest";
import { PUBLIC_VENUE } from "../src/packs/dating/plan.ts";

describe("eng-public-venue-frozen", () => {
  test("eng-public-venue-frozen", () => {
    expect(Object.isFrozen(PUBLIC_VENUE)).toBe(true);
    expect(Object.isFrozen(PUBLIC_VENUE.coffee)).toBe(true);
    expect(PUBLIC_VENUE.coffee).toEqual({ venue: "a cafe", minutes: 60 });
  });
});
