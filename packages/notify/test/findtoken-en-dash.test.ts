import { describe, expect, test } from "vitest";
import { findToken } from "../src/tokens.ts";
describe("findToken dash forms", () => {
  test("en and em dash tokens read like the hyphen form", () => {
    expect(findToken("update T\u20137F3K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("update T\u20147F3K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("update T-7F3K9Q please")).toBe("T-7F3K9Q");
  });
});
