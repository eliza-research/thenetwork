import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-vegan-only-fully-vegan", () => {
  test("core-redline-vegan-only-fully-vegan", () => {
    expect(extractMemberRedLines([], ["vegan_only"]).vegan).toBe(true); expect(extractMemberRedLines([], ["fully_vegan"]).vegan).toBe(true);
    expect(extractMemberRedLines([], ["vegan"]).vegan).toBe(true); expect(extractMemberRedLines([], ["coffee"]).vegan).toBe(false);
  });
});
