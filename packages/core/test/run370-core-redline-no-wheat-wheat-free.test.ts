import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-no-wheat-wheat-free", () => {
  test("core-redline-no-wheat-wheat-free", () => {
    expect(extractMemberRedLines([], ["no_wheat"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["wheat_free"]).glutenFree).toBe(true);
    expect(extractMemberRedLines([], ["gluten_free"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).glutenFree).toBe(false);
  });
});
