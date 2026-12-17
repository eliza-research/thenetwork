import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-early-evening-events-early-evening-meetups", () => {
  test("core-redline-early-evening-events-early-evening-meetups", () => {
    expect(extractMemberRedLines([], ["early_evening_events"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["early_evening_meetups"]).daytimeOnly).toBe(true);
    expect(extractMemberRedLines([], ["daytime"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["not:early_evening_events"]).daytimeOnly).toBe(false); expect(extractMemberRedLines([], ["coffee"]).daytimeOnly).toBe(false); expect(extractMemberRedLines([], ["early_evening_events"]).allAgesOnly).toBe(false);
  });
});
