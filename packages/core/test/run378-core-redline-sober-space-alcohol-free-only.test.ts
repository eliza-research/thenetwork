import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-sober-space-alcohol-free-only", () => {
  test("core-redline-sober-space-alcohol-free-only", () => {
    expect(extractMemberRedLines([], ["sober_space"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["alcohol_free_only"]).strictSober).toBe(true);
    expect(extractMemberRedLines([], ["strict_sober"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["coffee"]).strictSober).toBe(false);
  });
});
