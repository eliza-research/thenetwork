import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-plant-based-menu-plant-based-options", () => {
  test("core-redline-plant-based-menu-plant-based-options", () => {
    expect(extractMemberRedLines([], ["plant_based_menu"]).vegan).toBe(true); expect(extractMemberRedLines([], ["plant_based_options"]).vegan).toBe(true);
    expect(extractMemberRedLines([], ["vegan"]).vegan).toBe(true); expect(extractMemberRedLines([], ["coffee"]).vegan).toBe(false);
    expect(extractMemberRedLines([], ["not:plant_based_menu"]).vegan).toBe(false); expect(extractMemberRedLines([], ["vegetarian"]).vegan).toBe(false); expect(extractMemberRedLines([], ["flexitarian"]).vegan).toBe(false); expect(extractMemberRedLines([], ["plant_based_options"]).vegetarian).toBe(false);
  });
});
