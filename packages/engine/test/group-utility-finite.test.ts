import { describe, expect, test } from "vitest";
import { leastMiseryUtility, mfhgMemberUtility } from "../src/group.ts";

describe("group utility bounds", () => {
  test("a NaN group size is zero utility, not NaN", () => {
    expect(mfhgMemberUtility(1, NaN)).toBe(0);
    expect(mfhgMemberUtility(2, 3)).toBe(1);
    expect(mfhgMemberUtility(1, 3)).toBe(0.5);
  });

  test("least misery stays a probability for non-finite fit/pairs", () => {
    expect(leastMiseryUtility(NaN, [1])).toBe(0);
    expect(leastMiseryUtility(Infinity, [1])).toBe(1);
    expect(leastMiseryUtility(1, [NaN])).toBe(0.5);
    expect(leastMiseryUtility(0.8, [1, 0])).toBeCloseTo(0.6);
  });
});
