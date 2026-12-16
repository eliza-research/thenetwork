import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-step-free-entry-accessible-venue", () => {
  test("core-redline-step-free-entry-accessible-venue", () => {
    expect(extractMemberRedLines([], ["step_free_entry"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["accessible_venue"]).wheelchairNeeded).toBe(true);
    expect(extractMemberRedLines([], ["wheelchair"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["coffee"]).wheelchairNeeded).toBe(false);
  });
});
