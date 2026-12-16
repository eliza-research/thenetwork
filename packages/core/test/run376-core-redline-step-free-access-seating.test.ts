import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-step-free-access-seating", () => {
  test("core-redline-step-free-access-seating", () => {
    expect(extractMemberRedLines([], ["step_free_access"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["accessible_seating"]).wheelchairNeeded).toBe(true);
    expect(extractMemberRedLines([], ["wheelchair"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["coffee"]).wheelchairNeeded).toBe(false);
  });
});
