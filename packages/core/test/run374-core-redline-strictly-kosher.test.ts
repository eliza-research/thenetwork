import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-strictly-kosher", () => {
  test("core-redline-strictly-kosher", () => {
    expect(extractMemberRedLines([], ["strictly_kosher"]).kosher).toBe(true);
    expect(extractMemberRedLines([], ["kosher"]).kosher).toBe(true); expect(extractMemberRedLines([], ["coffee"]).kosher).toBe(false);
  });
});
