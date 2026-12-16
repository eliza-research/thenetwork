import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-morning-only-daylight-hours", () => {
  test("core-redline-morning-only-daylight-hours", () => {
    expect(extractMemberRedLines([], ["morning_only"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["daylight_hours"]).daytimeOnly).toBe(true);
    expect(extractMemberRedLines([], ["daytime"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).daytimeOnly).toBe(false);
  });
});
