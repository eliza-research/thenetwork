import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-daytime-hours-before-sunset", () => {
  test("core-redline-daytime-hours-before-sunset", () => {
    expect(extractMemberRedLines([], ["daytime_hours"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["before_sunset"]).daytimeOnly).toBe(true);
    expect(extractMemberRedLines([], ["daytime"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).daytimeOnly).toBe(false);
  });
});
