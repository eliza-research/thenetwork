import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-weekday-date", () => {
  test("mcp-leaks-weekday-date", () => {
    expect(outputLeaks("the record from Thu, 08 Oct 2026 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
  });
});
