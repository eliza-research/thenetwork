import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-zabiha-glatt", () => {
  test("core-redline-zabiha-glatt", () => {
    expect(extractMemberRedLines([], ["zabiha_halal"]).halal).toBe(true); expect(extractMemberRedLines([], ["halal_only"]).halal).toBe(true); expect(extractMemberRedLines([], ["glatt_kosher"]).kosher).toBe(true); expect(extractMemberRedLines([], ["kosher_only"]).kosher).toBe(true);
    expect(extractMemberRedLines([], ["halal"]).halal).toBe(true); expect(extractMemberRedLines([], ["coffee"]).kosher).toBe(false);
  });
});
