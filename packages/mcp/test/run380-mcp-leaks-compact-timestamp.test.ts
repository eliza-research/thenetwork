import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-compact-timestamp", () => {
  test("mcp-leaks-compact-timestamp", () => {
    expect(outputLeaks("the record from 20261008t1930 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
    expect(outputLeaks("the record from 20261008t193045 says so")).toContain("iso_timestamp");
  });
});
