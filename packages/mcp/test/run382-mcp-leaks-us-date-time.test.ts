import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-us-date-time", () => {
  test("mcp-leaks-us-date-time", () => {
    expect(outputLeaks("the record from 10/8/2026 7:30 pm says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
    expect(outputLeaks("the record from 10/8/2026, 7:30:00 PM says so")).toContain("iso_timestamp");
    expect(outputLeaks("the record from 10/8/2026, 7:30 pm says so")).toContain("iso_timestamp");
    expect(outputLeaks("the record from 10/8/2026 7:30:00 pm says so")).toContain("iso_timestamp");
  });
});
