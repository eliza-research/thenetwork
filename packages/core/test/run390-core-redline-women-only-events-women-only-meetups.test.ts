import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-women-only-events-women-only-meetups", () => {
  test("core-redline-women-only-events-women-only-meetups", () => {
    expect(extractMemberRedLines([], ["women_only_events"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["women_only_meetups"]).womenOnly).toBe(true);
    expect(extractMemberRedLines([], ["women_only"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["not:women_only_events"]).womenOnly).toBe(false); expect(extractMemberRedLines([], ["coffee"]).womenOnly).toBe(false); expect(extractMemberRedLines([], ["women_only_events"]).allAgesOnly).toBe(false);
  });
});
