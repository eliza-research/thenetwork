import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-morning-meetups-morning-events", () => {
  test("core-redline-morning-meetups-morning-events", () => {
    expect(extractMemberRedLines([], ["morning_meetups"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["morning_events"]).daytimeOnly).toBe(true);
    expect(extractMemberRedLines([], ["daytime_only"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["not:morning_meetups"]).daytimeOnly).toBe(false); expect(extractMemberRedLines([], ["coffee"]).daytimeOnly).toBe(false); expect(extractMemberRedLines([], ["morning_meetups"]).womenOnly).toBe(false);
  });
});
