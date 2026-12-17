import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-year-first-dotted", () => {
  test("mcp-leaks-year-first-dotted", () => {
    expect(outputLeaks("the record from 2026.10.08 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
  });
});
