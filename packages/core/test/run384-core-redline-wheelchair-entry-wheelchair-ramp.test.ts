import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-wheelchair-entry-wheelchair-ramp", () => {
  test("core-redline-wheelchair-entry-wheelchair-ramp", () => {
    expect(extractMemberRedLines([], ["wheelchair_entry"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["wheelchair_ramp"]).wheelchairNeeded).toBe(true);
    expect(extractMemberRedLines([], ["wheelchair"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["coffee"]).wheelchairNeeded).toBe(false);
  });
});
