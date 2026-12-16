import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-girls-only-space-women-friendly", () => {
  test("core-redline-girls-only-space-women-friendly", () => {
    expect(extractMemberRedLines([], ["girls_only_space"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["women_friendly"]).womenOnly).toBe(false);
    expect(extractMemberRedLines([], ["women_only"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).womenOnly).toBe(false);
  });
});
