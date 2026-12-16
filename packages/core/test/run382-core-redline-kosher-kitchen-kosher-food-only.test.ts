import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-kosher-kitchen-kosher-food-only", () => {
  test("core-redline-kosher-kitchen-kosher-food-only", () => {
    expect(extractMemberRedLines([], ["kosher_kitchen"]).kosher).toBe(true); expect(extractMemberRedLines([], ["kosher_food_only"]).kosher).toBe(true);
    expect(extractMemberRedLines([], ["kosher"]).kosher).toBe(true); expect(extractMemberRedLines([], ["coffee"]).kosher).toBe(false);
  });
});
