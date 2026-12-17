import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-alcohol-free-options-low-abv-options", () => {
  test("core-redline-alcohol-free-options-low-abv-options", () => {
    expect(extractMemberRedLines([], ["alcohol_free_options"]).alcoholOptional).toBe(true); expect(extractMemberRedLines([], ["low_abv_options"]).alcoholOptional).toBe(true);
    expect(extractMemberRedLines([], ["alcohol_optional"]).alcoholOptional).toBe(true); expect(extractMemberRedLines([], ["coffee"]).alcoholOptional).toBe(false);
  });
});
