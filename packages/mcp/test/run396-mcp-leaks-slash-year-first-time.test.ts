import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-slash-year-first-time", () => {
  test("mcp-leaks-slash-year-first-time", () => {
    expect(outputLeaks("the record from 2026/10/08 19:30 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
  });
});
