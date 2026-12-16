import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-iso-date-only", () => {
  test("mcp-leaks-iso-date-only", () => {
    expect(outputLeaks("the record from 2026-10-08 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
  });
});
