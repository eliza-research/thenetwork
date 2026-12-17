import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-rfc-date-time", () => {
  test("mcp-leaks-rfc-date-time", () => {
    expect(outputLeaks("the record from Thu, 8 Oct 2026 19:30 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
  });
});
