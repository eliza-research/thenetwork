import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-halal-friendly-available", () => {
  test("core-redline-halal-friendly-available", () => {
    expect(extractMemberRedLines([], ["halal_friendly"]).halal).toBe(true); expect(extractMemberRedLines([], ["halal_available"]).halal).toBe(true);
    expect(extractMemberRedLines([], ["halal"]).halal).toBe(true); expect(extractMemberRedLines([], ["coffee"]).halal).toBe(false);
  });
});
