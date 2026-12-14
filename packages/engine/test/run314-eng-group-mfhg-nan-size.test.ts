import { describe, expect, test } from "vitest";
import { mfhgMemberUtility } from "../src/group.ts";

describe("eng-group-mfhg-nan-size", () => {
  test("eng-group-mfhg-nan-size", () => {
    expect(mfhgMemberUtility(1, NaN)).toBe(0);
    expect(mfhgMemberUtility(1, 2.5)).toBe(0);
    expect(mfhgMemberUtility(1, 2)).toBe(1);
  });
});
