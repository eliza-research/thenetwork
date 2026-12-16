import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-toddler-baby-friendly", () => {
  test("core-redline-toddler-baby-friendly", () => {
    expect(extractMemberRedLines([], ["toddler_friendly"]).allAgesOnly).toBe(true); expect(extractMemberRedLines([], ["baby_friendly"]).allAgesOnly).toBe(true);
    expect(extractMemberRedLines([], ["all_ages"]).allAgesOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).allAgesOnly).toBe(false);
  });
});
