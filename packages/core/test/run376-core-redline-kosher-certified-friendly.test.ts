import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-kosher-certified-friendly", () => {
  test("core-redline-kosher-certified-friendly", () => {
    expect(extractMemberRedLines([], ["kosher_certified"]).kosher).toBe(true); expect(extractMemberRedLines([], ["kosher_friendly"]).kosher).toBe(true);
    expect(extractMemberRedLines([], ["kosher"]).kosher).toBe(true); expect(extractMemberRedLines([], ["coffee"]).kosher).toBe(false);
  });
});
