import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-space-iso-seconds", () => {
  test("mcp-leaks-space-iso-seconds", () => {
    expect(outputLeaks("the record from 2026-10-08 19:30:00 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
    expect(outputLeaks("the record from 2026-10-08 19:30 says so")).toContain("iso_timestamp");
    expect(outputLeaks("the record from 2026-10-08 19:30:00Z says so")).toContain("iso_timestamp");
    expect(outputLeaks("the record from 2026-10-08 19:30:00.123+00:00 says so")).toContain("iso_timestamp");
  });
});
