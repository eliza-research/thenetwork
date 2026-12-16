import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-strictly-vegan-friendly", () => {
  test("core-redline-strictly-vegan-friendly", () => {
    expect(extractMemberRedLines([], ["strictly_vegan"]).vegan).toBe(true); expect(extractMemberRedLines([], ["vegan_friendly"]).vegan).toBe(true);
    expect(extractMemberRedLines([], ["vegan"]).vegan).toBe(true); expect(extractMemberRedLines([], ["coffee"]).vegan).toBe(false);
  });
});
