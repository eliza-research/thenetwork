import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-afternoon-only-daytime-meetup", () => {
  test("core-redline-afternoon-only-daytime-meetup", () => {
    expect(extractMemberRedLines([], ["afternoon_only"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["daytime_meetup"]).daytimeOnly).toBe(true);
    expect(extractMemberRedLines([], ["daytime"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).daytimeOnly).toBe(false);
  });
});
