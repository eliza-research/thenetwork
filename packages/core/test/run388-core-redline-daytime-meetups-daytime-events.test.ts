import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-daytime-meetups-daytime-events", () => {
  test("core-redline-daytime-meetups-daytime-events", () => {
    expect(extractMemberRedLines([], ["daytime_meetups"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["daytime_events"]).daytimeOnly).toBe(true);
    expect(extractMemberRedLines([], ["daytime_only"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).daytimeOnly).toBe(false);
    expect(extractMemberRedLines([], ["not:daytime_events"]).daytimeOnly).toBe(false); expect(extractMemberRedLines([], ["evening_events"]).daytimeOnly).toBe(false); expect(extractMemberRedLines([], ["daytime"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["no_after_dark"]).daytimeOnly).toBe(true);
  });
});
