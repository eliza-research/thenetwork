import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-alcohol-free-venue-sober-event", () => {
  test("core-redline-alcohol-free-venue-sober-event", () => {
    expect(extractMemberRedLines([], ["alcohol_free_venue"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["sober_event"]).strictSober).toBe(true);
    expect(extractMemberRedLines([], ["strict_sober"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["coffee"]).strictSober).toBe(false);
  });
});
