import { describe, expect, test } from "vitest";
import { findToken } from "../src/tokens.ts";

describe("notify-findtoken-underscore-boundary", () => {
  test("notify-findtoken-underscore-boundary", () => {
    { expect(findToken("ref x_T-7F3K9Q_2 please")).toBeUndefined(); }
    { expect(findToken("update T-7F3K9Q please")).toBe("T-7F3K9Q"); }
  });
});
