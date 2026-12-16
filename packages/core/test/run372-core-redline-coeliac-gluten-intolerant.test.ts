import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-coeliac-gluten-intolerant", () => {
  test("core-redline-coeliac-gluten-intolerant", () => {
    expect(extractMemberRedLines([], ["coeliac"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["gluten_intolerant"]).glutenFree).toBe(true);
    expect(extractMemberRedLines([], ["gluten_free"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).glutenFree).toBe(false);
  });
});
