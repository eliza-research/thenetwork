import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-womens-only-space", () => {
  test("core-redline-womens-only-space", () => {
    expect(extractMemberRedLines([], ["womens_only"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["women_only_space"]).womenOnly).toBe(true);
    expect(extractMemberRedLines([], ["women_only"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).womenOnly).toBe(false);
  });
});
