import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-vegetarian-only-friendly", () => {
  test("core-redline-vegetarian-only-friendly", () => {
    expect(extractMemberRedLines([], ["vegetarian_only"]).vegetarian).toBe(true); expect(extractMemberRedLines([], ["vegetarian_friendly"]).vegetarian).toBe(true);
    expect(extractMemberRedLines([], ["vegetarian"]).vegetarian).toBe(true); expect(extractMemberRedLines([], ["coffee"]).vegetarian).toBe(false);
  });
});
