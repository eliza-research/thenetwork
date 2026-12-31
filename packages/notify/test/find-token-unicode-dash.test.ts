import { describe, expect, test } from "vitest";
import { findToken } from "../src/tokens.ts";

describe("findToken unicode-dash and fullwidth spellings", () => {
  test("reads a token whose hyphen was autocorrected to a unicode dash", () => {
    expect(findToken("update T\u20137F3K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("update T\u20147F3K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("update T\u22127F3K9Q please")).toBe("T-7F3K9Q");
  });
  test("reads a token written in fullwidth characters", () => {
    expect(findToken("update \uFF34-\uFF17\uFF26\uFF13\uFF2B\uFF19\uFF31 please")).toBe("T-7F3K9Q");
  });
  test("still rejects glued alphanumerics and non-tokens", () => {
    expect(findToken("XT\u20137F3K9Q")).toBeUndefined();
    expect(findToken("T\u20137F3K9Q7")).toBeUndefined();
    expect(findToken("no token here")).toBeUndefined();
  });
});
