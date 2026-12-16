import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-family-friendly-no-age-limit", () => {
  test("core-redline-family-friendly-no-age-limit", () => {
    expect(extractMemberRedLines([], ["family_friendly"]).allAgesOnly).toBe(true); expect(extractMemberRedLines([], ["no_age_limit"]).allAgesOnly).toBe(true);
    expect(extractMemberRedLines([], ["all_ages"]).allAgesOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).allAgesOnly).toBe(false);
  });
});
