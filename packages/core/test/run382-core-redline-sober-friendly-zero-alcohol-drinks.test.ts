import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-sober-friendly-zero-alcohol-drinks", () => {
  test("core-redline-sober-friendly-zero-alcohol-drinks", () => {
    expect(extractMemberRedLines([], ["sober_friendly"]).alcoholOptional).toBe(true); expect(extractMemberRedLines([], ["zero_alcohol_drinks"]).alcoholOptional).toBe(true);
    expect(extractMemberRedLines([], ["alcohol_optional"]).alcoholOptional).toBe(true); expect(extractMemberRedLines([], ["coffee"]).alcoholOptional).toBe(false);
  });
});
