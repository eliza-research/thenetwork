import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-gluten-free-bakery-gluten-free-cafe", () => {
  test("core-redline-gluten-free-bakery-gluten-free-cafe", () => {
    expect(extractMemberRedLines([], ["gluten_free_bakery"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["gluten_free_cafe"]).glutenFree).toBe(true);
    expect(extractMemberRedLines([], ["gluten_free"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).glutenFree).toBe(false);
    expect(extractMemberRedLines([], ["not:gluten_free_cafe"]).glutenFree).toBe(false); expect(extractMemberRedLines([], ["bakery"]).glutenFree).toBe(false); expect(extractMemberRedLines([], ["cafe"]).glutenFree).toBe(false); expect(extractMemberRedLines([], ["celiac"]).glutenFree).toBe(true);
  });
});
