import { describe, expect, test } from "vitest";
import { mfhgMemberUtility } from "../src/group.ts";

describe("mfhgMemberUtility size", () => {
  test("a NaN or fractional size yields no utility instead of NaN", () => {
    expect(mfhgMemberUtility(1, Number.NaN)).toBe(0);
    expect(mfhgMemberUtility(1, 2.5)).toBe(0);
    expect(mfhgMemberUtility(1, Number.POSITIVE_INFINITY)).toBe(0);
  });

  test("an integer size still averages the other members", () => {
    expect(mfhgMemberUtility(1, 3)).toBe(0.5);
    expect(mfhgMemberUtility(1, 1)).toBe(0);
  });
});
