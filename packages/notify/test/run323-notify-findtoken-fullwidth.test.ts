import { describe, expect, test } from "vitest";
import { findToken } from "../src/tokens.ts";

describe("notify-findtoken-fullwidth", () => {
  test("notify-findtoken-fullwidth", () => {
    expect(findToken("update Ｔ-７Ｆ３Ｋ９Ｑ please")).toBe("T-7F3K9Q");
    expect(findToken("update t-7f3k9q please")).toBe("T-7F3K9Q");
    expect(findToken("no token here")).toBeUndefined();
  });
});
