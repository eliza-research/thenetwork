import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-sober-venue-recovery-friendly", () => {
  test("core-redline-sober-venue-recovery-friendly", () => {
    expect(extractMemberRedLines([], ["sober_venue"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["recovery_friendly"]).strictSober).toBe(true);
    expect(extractMemberRedLines([], ["strict_sober"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["coffee"]).strictSober).toBe(false);
  });
});
