import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-compact-ymd-time", () => {
  test("mcp-leaks-compact-ymd-time", () => {
    expect(outputLeaks("the record from 20261008 1930 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
  });
});
