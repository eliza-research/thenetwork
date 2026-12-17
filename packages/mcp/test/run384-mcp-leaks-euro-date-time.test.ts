import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-euro-date-time", () => {
  test("mcp-leaks-euro-date-time", () => {
    expect(outputLeaks("the record from 08/10/2026 19:30 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
    expect(outputLeaks("the record from 08/10/2026, 19:30:45 says so")).toContain("iso_timestamp");
    expect(outputLeaks("the record from 08/10/2026 7:30 says so")).toContain("iso_timestamp");
  });
});
