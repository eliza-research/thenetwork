import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-step-free-accessible-entrance", () => {
  test("core-redline-step-free-accessible-entrance", () => {
    expect(extractMemberRedLines([], ["step_free_access"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["accessible_entrance"]).wheelchairNeeded).toBe(true);
    expect(extractMemberRedLines([], ["wheelchair"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["coffee"]).wheelchairNeeded).toBe(false);
  });
});
