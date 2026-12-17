import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-sober-living-sober-home", () => {
  test("core-redline-sober-living-sober-home", () => {
    expect(extractMemberRedLines([], ["sober_living"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["sober_home"]).strictSober).toBe(true);
    expect(extractMemberRedLines([], ["strict_sober"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["coffee"]).strictSober).toBe(false);
    expect(extractMemberRedLines([], ["sober-living"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["sober-home"]).strictSober).toBe(true);
  });
});
