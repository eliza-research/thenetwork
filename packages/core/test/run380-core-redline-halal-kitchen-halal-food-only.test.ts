import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-halal-kitchen-halal-food-only", () => {
  test("core-redline-halal-kitchen-halal-food-only", () => {
    expect(extractMemberRedLines([], ["halal_kitchen"]).halal).toBe(true); expect(extractMemberRedLines([], ["halal_food_only"]).halal).toBe(true);
    expect(extractMemberRedLines([], ["halal"]).halal).toBe(true); expect(extractMemberRedLines([], ["coffee"]).halal).toBe(false);
  });
});
