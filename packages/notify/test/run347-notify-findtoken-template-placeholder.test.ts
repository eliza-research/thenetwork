import { describe, expect, test } from "vitest";
import { findToken } from "../src/tokens.ts";

describe("notify-findtoken-template-placeholder", () => {
  test("notify-findtoken-template-placeholder", () => {
    { expect(findToken("ask for update T-ZZZZZZ please")).toBeUndefined(); }
    { expect(findToken("template T-ZZZZZZ then update T-7F3K9Q please")).toBe("T-7F3K9Q"); }
  });
});
