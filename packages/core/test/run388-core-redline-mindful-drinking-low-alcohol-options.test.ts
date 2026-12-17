import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-mindful-drinking-low-alcohol-options", () => {
  test("core-redline-mindful-drinking-low-alcohol-options", () => {
    expect(extractMemberRedLines([], ["mindful_drinking"]).alcoholOptional).toBe(true); expect(extractMemberRedLines([], ["low_alcohol_options"]).alcoholOptional).toBe(true);
    expect(extractMemberRedLines([], ["alcohol_optional"]).alcoholOptional).toBe(true); expect(extractMemberRedLines([], ["coffee"]).alcoholOptional).toBe(false);
    expect(extractMemberRedLines([], ["mindful_drinking"]).strictSober).toBe(false); expect(extractMemberRedLines([], ["mindful_drinking"]).nonDrinker).toBe(false); expect(extractMemberRedLines([], ["not:mindful_drinking"]).alcoholOptional).toBe(false); expect(extractMemberRedLines([], ["sober_curious"]).alcoholOptional).toBe(true);
  });
});
