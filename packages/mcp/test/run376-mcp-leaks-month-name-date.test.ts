import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-month-name-date", () => {
  test("mcp-leaks-month-name-date", () => {
    expect(outputLeaks("the record from Oct 8, 2026 19:30 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
  });
});
