import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-keeps-halal-halal-diet", () => {
  test("core-redline-keeps-halal-halal-diet", () => {
    expect(extractMemberRedLines([], ["keeps_halal"]).halal).toBe(true); expect(extractMemberRedLines([], ["halal_diet"]).halal).toBe(true);
    expect(extractMemberRedLines([], ["halal"]).halal).toBe(true); expect(extractMemberRedLines([], ["coffee"]).halal).toBe(false);
  });
});
