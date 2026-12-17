import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-slash-meridiem", () => {
  test("mcp-leaks-slash-meridiem", () => {
    expect(outputLeaks("the record from 10/8/2026 7:30:45 pm says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
    expect(outputLeaks("meet on 10/8/2026 7:30 pm for dinner")).not.toContain("iso_timestamp");
  });
});
