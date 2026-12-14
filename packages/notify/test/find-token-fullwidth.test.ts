import { describe, expect, test } from "vitest";
import { findToken } from "../src/tokens.ts";
describe("findToken fullwidth and dash variants", () => {
  test("reads a token typed with fullwidth characters or a unicode dash", () => {
    expect(findToken("update Ｔ-７Ｆ３Ｋ９Ｑ please")).toBe("T-7F3K9Q");
    expect(findToken("update T–7F3K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("update ｔ－７ｆ３ｋ９ｑ please")).toBe("T-7F3K9Q");
  });
  test("plain tokens and glued codes are unchanged", () => {
    expect(findToken("update T-7F3K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("XT-7F3K9Q")).toBeUndefined();
    expect(findToken("T-7F3K9Q7")).toBeUndefined();
    expect(findToken("no token here")).toBeUndefined();
  });
});
