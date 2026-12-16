import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-na-drinks-na-options", () => {
  test("core-redline-na-drinks-na-options", () => {
    expect(extractMemberRedLines([], ["na_drinks"]).alcoholOptional).toBe(true); expect(extractMemberRedLines([], ["na_options"]).alcoholOptional).toBe(true);
    expect(extractMemberRedLines([], ["alcohol_optional"]).alcoholOptional).toBe(true); expect(extractMemberRedLines([], ["coffee"]).alcoholOptional).toBe(false);
  });
});
