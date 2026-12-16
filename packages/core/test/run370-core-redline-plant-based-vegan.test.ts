import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-plant-based-vegan", () => {
  test("core-redline-plant-based-vegan", () => {
    expect(extractMemberRedLines([], ["plant_based"]).vegan).toBe(true); expect(extractMemberRedLines([], ["whole_food_plant_based"]).vegan).toBe(true);
    expect(extractMemberRedLines([], ["vegan"]).vegan).toBe(true); expect(extractMemberRedLines([], ["coffee"]).vegan).toBe(false);
  });
});
