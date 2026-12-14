import { describe, expect, test } from "vitest";
import { findToken } from "../src/tokens.ts";

describe("notify-findtoken-zero-width", () => {
  test("notify-findtoken-zero-width", () => {
    expect(findToken("update T-7F3\u200bK9Q please")).toBe("T-7F3K9Q"); expect(findToken("update \ufeffT-7F3K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("update T-7F3K9Q please")).toBe("T-7F3K9Q"); expect(findToken("update T-7F3K9Q7 please")).toBeUndefined();
  });
});
