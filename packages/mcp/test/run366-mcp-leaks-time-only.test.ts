import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-time-only", () => {
  test("mcp-leaks-time-only", () => {
    expect(outputLeaks("the record from 19:30:45 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet at 7:30 for dinner")).not.toContain("iso_timestamp");
  });
});
