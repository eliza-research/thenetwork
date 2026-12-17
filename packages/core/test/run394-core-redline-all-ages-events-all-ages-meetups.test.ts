import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-all-ages-events-all-ages-meetups", () => {
  test("core-redline-all-ages-events-all-ages-meetups", () => {
    expect(extractMemberRedLines([], ["all_ages_events"]).allAgesOnly).toBe(true); expect(extractMemberRedLines([], ["all_ages_meetups"]).allAgesOnly).toBe(true);
    expect(extractMemberRedLines([], ["all_ages"]).allAgesOnly).toBe(true); expect(extractMemberRedLines([], ["not:all_ages_events"]).allAgesOnly).toBe(false); expect(extractMemberRedLines([], ["coffee"]).allAgesOnly).toBe(false); expect(extractMemberRedLines([], ["all_ages_events"]).womenOnly).toBe(false);
  });
});
