import { describe, expect, test } from "vitest";
import { VENUE_RED_LINE_TAGS } from "../src/redLines.ts";

describe("core-venue-red-line-tags-frozen", () => {
  test("core-venue-red-line-tags-frozen", () => {
    expect(Object.isFrozen(VENUE_RED_LINE_TAGS)).toBe(true);
    expect(VENUE_RED_LINE_TAGS).toContain("halal"); expect(VENUE_RED_LINE_TAGS).toContain("wheelchair");
  });
});
