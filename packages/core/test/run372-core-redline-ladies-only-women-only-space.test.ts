import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-ladies-only-women-only-space", () => {
  test("core-redline-ladies-only-women-only-space", () => {
    expect(extractMemberRedLines([], ["ladies_only"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["women_only_space"]).womenOnly).toBe(true);
    expect(extractMemberRedLines([], ["women_only"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).womenOnly).toBe(false);
  });
});
