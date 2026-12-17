import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-keeps-kosher-kosher-diet", () => {
  test("core-redline-keeps-kosher-kosher-diet", () => {
    expect(extractMemberRedLines([], ["keeps_kosher"]).kosher).toBe(true); expect(extractMemberRedLines([], ["kosher_diet"]).kosher).toBe(true);
    expect(extractMemberRedLines([], ["kosher"]).kosher).toBe(true); expect(extractMemberRedLines([], ["coffee"]).kosher).toBe(false);
  });
});
