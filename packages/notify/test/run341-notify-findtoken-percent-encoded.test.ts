import { describe, expect, test } from "vitest";
import { findToken } from "../src/tokens.ts";

describe("notify-findtoken-percent-encoded", () => {
  test("notify-findtoken-percent-encoded", () => {
    expect(findToken("update T%2D7F3K9Q please")).toBe("T-7F3K9Q"); expect(findToken("update t%2d7f3k9q please")).toBe("T-7F3K9Q");
    expect(findToken("update T-7F3K9Q please")).toBe("T-7F3K9Q"); expect(findToken("no token here")).toBeUndefined();
  });
});
