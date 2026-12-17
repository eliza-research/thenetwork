import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-dotted-day-first", () => {
  test("mcp-leaks-dotted-day-first", () => {
    expect(outputLeaks("the record from 08.10.2026 19:30 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
  });
});
