import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-gluten-free-events-gluten-free-meetups", () => {
  test("core-redline-gluten-free-events-gluten-free-meetups", () => {
    expect(extractMemberRedLines([], ["gluten_free_events"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["gluten_free_meetups"]).glutenFree).toBe(true);
    expect(extractMemberRedLines([], ["gluten_free"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["not:gluten_free_events"]).glutenFree).toBe(false); expect(extractMemberRedLines([], ["coffee"]).glutenFree).toBe(false); expect(extractMemberRedLines([], ["gluten_free_events"]).severeAllergen).toBe(false);
  });
});
