import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-gluten-free-kitchen-gluten-free-menu", () => {
  test("core-redline-gluten-free-kitchen-gluten-free-menu", () => {
    expect(extractMemberRedLines([], ["gluten_free_kitchen"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["gluten_free_menu"]).glutenFree).toBe(true);
    expect(extractMemberRedLines([], ["gluten_free"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).glutenFree).toBe(false);
  });
});
