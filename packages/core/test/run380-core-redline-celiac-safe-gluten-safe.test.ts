import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-celiac-safe-gluten-safe", () => {
  test("core-redline-celiac-safe-gluten-safe", () => {
    expect(extractMemberRedLines([], ["celiac_safe"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["gluten_safe"]).glutenFree).toBe(true);
    expect(extractMemberRedLines([], ["gluten_free"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).glutenFree).toBe(false);
  });
});
