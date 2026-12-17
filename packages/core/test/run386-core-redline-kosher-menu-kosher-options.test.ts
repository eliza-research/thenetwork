import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-kosher-menu-kosher-options", () => {
  test("core-redline-kosher-menu-kosher-options", () => {
    expect(extractMemberRedLines([], ["kosher_menu"]).kosher).toBe(true); expect(extractMemberRedLines([], ["kosher_options"]).kosher).toBe(true);
    expect(extractMemberRedLines([], ["kosher"]).kosher).toBe(true); expect(extractMemberRedLines([], ["coffee"]).kosher).toBe(false);
  });
});
