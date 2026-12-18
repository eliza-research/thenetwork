import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-compact-ymd-time", () => {
  test("mcp-leaks-compact-ymd-time", () => {
    expect(outputLeaks("the record from 20261008 1930 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
    expect(outputLeaks("the record from 12345678 1234 says so")).not.toContain("iso_timestamp");
    expect(outputLeaks("the record from 99999999 9999 says so")).not.toContain("iso_timestamp");
    expect(outputLeaks("the record from 20261008 2460 says so")).not.toContain("iso_timestamp");
  });
});
