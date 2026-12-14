import { describe, expect, test } from "vitest";
import { ISO_TIMESTAMP, outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-date-only", () => {
  test("mcp-leaks-date-only", () => {
    expect(ISO_TIMESTAMP.test("met on 2026-10-08 at the park")).toBe(true);
    expect(outputLeaks("met on 2026-10-08 at the park")).toContain("iso_timestamp");
    expect(outputLeaks("met last week at the park")).not.toContain("iso_timestamp");
  });
});
