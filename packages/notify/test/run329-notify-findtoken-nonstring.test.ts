import { describe, expect, test } from "vitest";
import { findToken } from "../src/tokens.ts";

describe("notify-findtoken-nonstring", () => {
  test("notify-findtoken-nonstring", () => {
    expect(findToken(null as never)).toBeUndefined(); expect(findToken(["update T-7F3K9Q"] as never)).toBeUndefined();
    expect(findToken("update T-7F3K9Q please")).toBe("T-7F3K9Q"); expect(findToken("no token here")).toBeUndefined();
  });
});
