import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-wheelchair-friendly-no-steps", () => {
  test("core-redline-wheelchair-friendly-no-steps", () => {
    expect(extractMemberRedLines([], ["wheelchair_friendly"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["no_steps"]).wheelchairNeeded).toBe(true);
    expect(extractMemberRedLines([], ["wheelchair"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["coffee"]).wheelchairNeeded).toBe(false);
  });
});
