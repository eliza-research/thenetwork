import { describe, expect, test } from "vitest";
import { findToken } from "../src/tokens.ts";

describe("findToken grouped tokens", () => {
  test("reads a token retyped in two halves as the compact token", () => {
    expect(findToken("update T-7F3 K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("update t-7f3 k9q please")).toBe("T-7F3K9Q");
    expect(findToken("update T-7F3-K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("(T-7F3 K9Q).")).toBe("T-7F3K9Q");
  });

  test("still reads a plain token and rejects uneven or glued groups", () => {
    expect(findToken("update T-7F3K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("XT-7F3 K9Q")).toBeUndefined();
    expect(findToken("T-7F3K9Q7")).toBeUndefined();
    expect(findToken("T-7F3 K9Q7")).toBeUndefined();
    expect(findToken("T-7F K9Q2")).toBeUndefined();
    expect(findToken("T-7F3K 9Q")).toBeUndefined();
    expect(findToken("T-7F3-K9Q-ABC")).toBeUndefined();
    expect(findToken("no token here")).toBeUndefined();
  });
});
