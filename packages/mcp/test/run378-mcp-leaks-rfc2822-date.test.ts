import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-rfc2822-date", () => {
  test("mcp-leaks-rfc2822-date", () => {
    expect(outputLeaks("the record from Thu, 08 Oct 2026 19:30 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
  });
});
