import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-ramp-access-barrier-free", () => {
  test("core-redline-ramp-access-barrier-free", () => {
    expect(extractMemberRedLines([], ["ramp_access"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["barrier_free"]).wheelchairNeeded).toBe(true);
    expect(extractMemberRedLines([], ["wheelchair"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["coffee"]).wheelchairNeeded).toBe(false);
  });
});
