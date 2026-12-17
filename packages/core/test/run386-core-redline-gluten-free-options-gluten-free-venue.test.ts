import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-gluten-free-options-gluten-free-venue", () => {
  test("core-redline-gluten-free-options-gluten-free-venue", () => {
    expect(extractMemberRedLines([], ["gluten_free_options"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["gluten_free_venue"]).glutenFree).toBe(true);
    expect(extractMemberRedLines([], ["gluten_free"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).glutenFree).toBe(false);
  });
});
