import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-female-only-girls-only", () => {
  test("core-redline-female-only-girls-only", () => {
    expect(extractMemberRedLines([], ["female_only"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["girls_only"]).womenOnly).toBe(true);
    expect(extractMemberRedLines([], ["women_only"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).womenOnly).toBe(false);
  });
});
