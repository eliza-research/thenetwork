import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-zero-proof-options-non-alcoholic-options", () => {
  test("core-redline-zero-proof-options-non-alcoholic-options", () => {
    expect(extractMemberRedLines([], ["zero_proof_options"]).alcoholOptional).toBe(true); expect(extractMemberRedLines([], ["non_alcoholic_options"]).alcoholOptional).toBe(true);
    expect(extractMemberRedLines([], ["alcohol_optional"]).alcoholOptional).toBe(true); expect(extractMemberRedLines([], ["coffee"]).alcoholOptional).toBe(false);
  });
});
