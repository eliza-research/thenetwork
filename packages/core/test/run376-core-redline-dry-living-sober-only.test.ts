import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-dry-living-sober-only", () => {
  test("core-redline-dry-living-sober-only", () => {
    expect(extractMemberRedLines([], ["dry_living"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["sober_only"]).strictSober).toBe(true);
    expect(extractMemberRedLines([], ["strict_sober"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["coffee"]).strictSober).toBe(false);
  });
});
