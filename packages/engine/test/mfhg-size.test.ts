import { describe, expect, it } from "vitest";
import { mfhgMemberUtility } from "../src/group.ts";
describe("mfhgMemberUtility size", () => {
  it("refuses a non-finite size and floors a fractional one", () => {
    expect(mfhgMemberUtility(1, Number.NaN)).toBe(0);
    expect(mfhgMemberUtility(1, Number.POSITIVE_INFINITY)).toBe(0);
    expect(mfhgMemberUtility(1, 2.5)).toBe(1);
    expect(mfhgMemberUtility(1, 3)).toBe(0.5);
  });
});
