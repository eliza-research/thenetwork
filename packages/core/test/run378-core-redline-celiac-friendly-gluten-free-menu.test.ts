import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-celiac-friendly-gluten-free-menu", () => {
  test("core-redline-celiac-friendly-gluten-free-menu", () => {
    expect(extractMemberRedLines([], ["celiac_friendly"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["gluten_free_menu"]).glutenFree).toBe(true);
    expect(extractMemberRedLines([], ["gluten_free"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).glutenFree).toBe(false);
  });
});
