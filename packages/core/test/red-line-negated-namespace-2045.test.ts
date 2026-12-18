import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("extractMemberRedLines negated namespaces", () => {
  test("a negation earlier in the namespace still negates the token", () => {
    const lines = extractMemberRedLines([], ["not:diet:halal", "never:food:kosher", "anti:choice:vegan"]);
    expect(lines.halal).toBe(false);
    expect(lines.kosher).toBe(false);
    expect(lines.vegan).toBe(false);
    expect(lines.hasVenueRedLines).toBe(false);
  });

  test("plain and canonical namespaced tokens still set their red lines", () => {
    expect(extractMemberRedLines([], ["diet:halal"]).halal).toBe(true);
    expect(extractMemberRedLines([], ["love:drinking:never"]).nonDrinker).toBe(true);
  });
});
