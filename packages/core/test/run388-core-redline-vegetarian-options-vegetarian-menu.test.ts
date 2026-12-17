import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-vegetarian-options-vegetarian-menu", () => {
  test("core-redline-vegetarian-options-vegetarian-menu", () => {
    expect(extractMemberRedLines([], ["vegetarian_options"]).vegetarian).toBe(true); expect(extractMemberRedLines([], ["vegetarian_menu"]).vegetarian).toBe(true);
    expect(extractMemberRedLines([], ["vegetarian"]).vegetarian).toBe(true); expect(extractMemberRedLines([], ["coffee"]).vegetarian).toBe(false);
  });
});
