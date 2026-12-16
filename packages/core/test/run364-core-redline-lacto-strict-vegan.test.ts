import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-lacto-strict-vegan", () => {
  test("core-redline-lacto-strict-vegan", () => {
    expect(extractMemberRedLines([], ["lacto_vegetarian"]).vegetarian).toBe(true); expect(extractMemberRedLines([], ["ovo_vegetarian"]).vegetarian).toBe(true); expect(extractMemberRedLines([], ["strict_vegan"]).vegan).toBe(true); expect(extractMemberRedLines([], ["ethical_vegan"]).vegan).toBe(true);
    expect(extractMemberRedLines([], ["vegetarian"]).vegetarian).toBe(true); expect(extractMemberRedLines([], ["coffee"]).vegan).toBe(false);
  });
});
