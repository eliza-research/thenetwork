import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-coeliac-no-gluten", () => {
  test("core-redline-coeliac-no-gluten", () => {
    expect(extractMemberRedLines([], ["coeliac"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["no_gluten"]).glutenFree).toBe(true);
    expect(extractMemberRedLines([], ["celiac"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).glutenFree).toBe(false);
  });
});
