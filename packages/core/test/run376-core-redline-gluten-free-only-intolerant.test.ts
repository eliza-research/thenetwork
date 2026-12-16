import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-gluten-free-only-intolerant", () => {
  test("core-redline-gluten-free-only-intolerant", () => {
    expect(extractMemberRedLines([], ["gluten_free_only"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["gluten_intolerant"]).glutenFree).toBe(true);
    expect(extractMemberRedLines([], ["gluten_free"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).glutenFree).toBe(false);
  });
});
