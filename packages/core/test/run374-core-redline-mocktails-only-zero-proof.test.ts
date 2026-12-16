import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-mocktails-only-zero-proof", () => {
  test("core-redline-mocktails-only-zero-proof", () => {
    expect(extractMemberRedLines([], ["mocktails_only"]).alcoholOptional).toBe(true); expect(extractMemberRedLines([], ["zero_proof"]).alcoholOptional).toBe(true);
    expect(extractMemberRedLines([], ["alcohol_optional"]).alcoholOptional).toBe(true); expect(extractMemberRedLines([], ["coffee"]).alcoholOptional).toBe(false);
  });
});
