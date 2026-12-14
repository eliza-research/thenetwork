import { describe, expect, test } from "vitest";
import { findToken } from "../src/tokens.ts";

describe("notify-findtoken-en-dash", () => {
  test("notify-findtoken-en-dash", () => {
    expect(findToken("update T\u20137F3K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("update T\u22127F3K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("update T-7F3K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("update T\u20137F3K9Q7 please")).toBeUndefined();
  });
});
