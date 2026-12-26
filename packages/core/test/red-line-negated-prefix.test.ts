import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("extractMemberRedLines negated colon prefixes", () => {
  test("a negated token does not set the red line it names", () => {
    const lines = extractMemberRedLines([], ["not:vegan", "false:halal", "never:kosher", "diet:not:vegetarian"]);
    expect(lines.vegan).toBe(false);
    expect(lines.halal).toBe(false);
    expect(lines.kosher).toBe(false);
    expect(lines.vegetarian).toBe(false);
    expect(lines.hasVenueRedLines).toBe(false);
  });

  test("a plain facet prefix still sets the red line", () => {
    expect(extractMemberRedLines([], ["diet:vegan"]).vegan).toBe(true);
    expect(extractMemberRedLines([], ["vegan"]).vegan).toBe(true);
    expect(extractMemberRedLines([], ["no_alcohol"]).nonDrinker).toBe(true);
  });
});
