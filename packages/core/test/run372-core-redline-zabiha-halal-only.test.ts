import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-zabiha-halal-only", () => {
  test("core-redline-zabiha-halal-only", () => {
    expect(extractMemberRedLines([], ["zabiha_halal"]).halal).toBe(true); expect(extractMemberRedLines([], ["halal_only"]).halal).toBe(true);
    expect(extractMemberRedLines([], ["halal"]).halal).toBe(true); expect(extractMemberRedLines([], ["coffee"]).halal).toBe(false);
  });
});
