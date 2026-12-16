import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-child-friendly-family-welcome", () => {
  test("core-redline-child-friendly-family-welcome", () => {
    expect(extractMemberRedLines([], ["child_friendly"]).allAgesOnly).toBe(true); expect(extractMemberRedLines([], ["family_welcome"]).allAgesOnly).toBe(true);
    expect(extractMemberRedLines([], ["all_ages"]).allAgesOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).allAgesOnly).toBe(false);
  });
});
