import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-negated-earlier-segment", () => {
  test("core-redline-negated-earlier-segment", () => {
    expect(extractMemberRedLines([], ["not:diet:vegan"]).vegan).toBe(false);
    expect(extractMemberRedLines([], ["diet:vegan"]).vegan).toBe(true);
    expect(extractMemberRedLines([], ["not:vegan"]).vegan).toBe(false);
  });
});
