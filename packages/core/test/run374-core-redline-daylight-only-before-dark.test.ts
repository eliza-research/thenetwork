import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-daylight-only-before-dark", () => {
  test("core-redline-daylight-only-before-dark", () => {
    expect(extractMemberRedLines([], ["daylight_only"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["before_dark"]).daytimeOnly).toBe(true);
    expect(extractMemberRedLines([], ["daytime_only"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).daytimeOnly).toBe(false);
  });
});
