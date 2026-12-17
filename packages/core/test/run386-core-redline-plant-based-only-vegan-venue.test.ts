import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-plant-based-only-vegan-venue", () => {
  test("core-redline-plant-based-only-vegan-venue", () => {
    expect(extractMemberRedLines([], ["plant_based_only"]).vegan).toBe(true); expect(extractMemberRedLines([], ["vegan_venue"]).vegan).toBe(true);
    expect(extractMemberRedLines([], ["vegan"]).vegan).toBe(true); expect(extractMemberRedLines([], ["coffee"]).vegan).toBe(false);
  });
});
