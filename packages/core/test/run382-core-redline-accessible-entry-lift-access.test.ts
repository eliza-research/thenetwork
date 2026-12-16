import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-accessible-entry-lift-access", () => {
  test("core-redline-accessible-entry-lift-access", () => {
    expect(extractMemberRedLines([], ["accessible_entry"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["lift_access"]).wheelchairNeeded).toBe(true);
    expect(extractMemberRedLines([], ["wheelchair"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["coffee"]).wheelchairNeeded).toBe(false);
  });
});
