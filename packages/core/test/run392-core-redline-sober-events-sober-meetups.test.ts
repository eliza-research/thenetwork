import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-sober-events-sober-meetups", () => {
  test("core-redline-sober-events-sober-meetups", () => {
    expect(extractMemberRedLines([], ["sober_events"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["sober_meetups"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["sober_events"]).nonDrinker).toBe(true);
    expect(extractMemberRedLines([], ["sober"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["not:sober_events"]).strictSober).toBe(false); expect(extractMemberRedLines([], ["coffee"]).strictSober).toBe(false); expect(extractMemberRedLines([], ["sober_events"]).smokeFree).toBe(false);
  });
});
