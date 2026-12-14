import { describe, expect, test } from "vitest";
import { VENUE_RED_LINE_TAGS } from "../src/redLines.ts";

describe("venue red-line tags", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(VENUE_RED_LINE_TAGS)).toBe(true);
  });
});
