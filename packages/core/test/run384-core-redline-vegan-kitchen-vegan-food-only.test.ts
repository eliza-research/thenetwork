import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-vegan-kitchen-vegan-food-only", () => {
  test("core-redline-vegan-kitchen-vegan-food-only", () => {
    expect(extractMemberRedLines([], ["vegan_kitchen"]).vegan).toBe(true); expect(extractMemberRedLines([], ["vegan_food_only"]).vegan).toBe(true);
    expect(extractMemberRedLines([], ["vegan"]).vegan).toBe(true); expect(extractMemberRedLines([], ["coffee"]).vegan).toBe(false);
  });
});
