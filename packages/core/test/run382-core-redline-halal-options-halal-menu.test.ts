import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-halal-options-halal-menu", () => {
  test("core-redline-halal-options-halal-menu", () => {
    expect(extractMemberRedLines([], ["halal_options"]).halal).toBe(true); expect(extractMemberRedLines([], ["halal_menu"]).halal).toBe(true);
    expect(extractMemberRedLines([], ["halal"]).halal).toBe(true); expect(extractMemberRedLines([], ["coffee"]).halal).toBe(false);
  });
});
