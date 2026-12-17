import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-women-only-venue-women-only-meetup", () => {
  test("core-redline-women-only-venue-women-only-meetup", () => {
    expect(extractMemberRedLines([], ["women_only_venue"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["women_only_meetup"]).womenOnly).toBe(true);
    expect(extractMemberRedLines([], ["women_only"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).womenOnly).toBe(false);
  });
});
