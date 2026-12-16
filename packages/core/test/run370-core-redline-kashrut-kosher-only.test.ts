import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-kashrut-kosher-only", () => {
  test("core-redline-kashrut-kosher-only", () => {
    expect(extractMemberRedLines([], ["kashrut"]).kosher).toBe(true); expect(extractMemberRedLines([], ["kosher_only"]).kosher).toBe(true);
    expect(extractMemberRedLines([], ["kosher"]).kosher).toBe(true); expect(extractMemberRedLines([], ["coffee"]).kosher).toBe(false);
  });
});
