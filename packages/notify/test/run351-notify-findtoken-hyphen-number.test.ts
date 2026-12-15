import { describe, expect, test } from "vitest";
import { findToken } from "../src/tokens.ts";

describe("notify-findtoken-hyphen-number", () => {
  test("notify-findtoken-hyphen-number", () => {
    { expect(findToken("reference T-7F3K9Q-2 please")).toBeUndefined(); expect(findToken("reference 2-T-7F3K9Q please")).toBeUndefined(); }
    { expect(findToken("update T-7F3K9Q please")).toBe("T-7F3K9Q"); }
  });
});
