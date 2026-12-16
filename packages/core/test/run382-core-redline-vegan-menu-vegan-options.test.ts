import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-vegan-menu-vegan-options", () => {
  test("core-redline-vegan-menu-vegan-options", () => {
    expect(extractMemberRedLines([], ["vegan_menu"]).vegan).toBe(true); expect(extractMemberRedLines([], ["vegan_options"]).vegan).toBe(true);
    expect(extractMemberRedLines([], ["vegan"]).vegan).toBe(true); expect(extractMemberRedLines([], ["coffee"]).vegan).toBe(false);
  });
});
