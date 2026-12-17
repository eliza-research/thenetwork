import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-all-ages-venue-all-ages-group", () => {
  test("core-redline-all-ages-venue-all-ages-group", () => {
    expect(extractMemberRedLines([], ["all_ages_venue"]).allAgesOnly).toBe(true); expect(extractMemberRedLines([], ["all_ages_group"]).allAgesOnly).toBe(true);
    expect(extractMemberRedLines([], ["all_ages"]).allAgesOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).allAgesOnly).toBe(false);
  });
});
