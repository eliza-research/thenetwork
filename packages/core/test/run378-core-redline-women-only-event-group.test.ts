import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-women-only-event-group", () => {
  test("core-redline-women-only-event-group", () => {
    expect(extractMemberRedLines([], ["women_only_event"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["women_only_group"]).womenOnly).toBe(true);
    expect(extractMemberRedLines([], ["women_only"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).womenOnly).toBe(false);
  });
});
