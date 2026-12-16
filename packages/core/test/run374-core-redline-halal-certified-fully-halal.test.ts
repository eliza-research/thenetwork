import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-halal-certified-fully-halal", () => {
  test("core-redline-halal-certified-fully-halal", () => {
    expect(extractMemberRedLines([], ["halal_certified"]).halal).toBe(true); expect(extractMemberRedLines([], ["fully_halal"]).halal).toBe(true);
    expect(extractMemberRedLines([], ["halal"]).halal).toBe(true); expect(extractMemberRedLines([], ["coffee"]).halal).toBe(false);
  });
});
