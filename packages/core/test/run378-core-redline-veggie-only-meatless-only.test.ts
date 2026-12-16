import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-veggie-only-meatless-only", () => {
  test("core-redline-veggie-only-meatless-only", () => {
    expect(extractMemberRedLines([], ["veggie_only"]).vegetarian).toBe(true); expect(extractMemberRedLines([], ["meatless_only"]).vegetarian).toBe(true);
    expect(extractMemberRedLines([], ["vegetarian"]).vegetarian).toBe(true); expect(extractMemberRedLines([], ["coffee"]).vegetarian).toBe(false);
  });
});
