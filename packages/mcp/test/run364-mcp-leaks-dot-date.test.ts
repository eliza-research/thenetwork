import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-dot-date", () => {
  test("mcp-leaks-dot-date", () => {
    expect(outputLeaks("the record from 2026.10.08 says so")).toContain("iso_timestamp");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("iso_timestamp");
    expect(outputLeaks("the value 9999.99.99 is not a date")).not.toContain("iso_timestamp");
    expect(outputLeaks("the value 2026.10.08.1 is not a date")).not.toContain("iso_timestamp");
    expect(outputLeaks("version 2026.10.081 build")).not.toContain("iso_timestamp");
    expect(outputLeaks("the value 2026.02.31 is not a date")).not.toContain("iso_timestamp");
    expect(outputLeaks("the value 2026.04.31 is not a date")).not.toContain("iso_timestamp");
    expect(outputLeaks("the value 2025.02.29 is not a date")).not.toContain("iso_timestamp");
    expect(outputLeaks("the record from 2024.02.29 says so")).toContain("iso_timestamp");
  });
});
