import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leak-space-timestamp", () => {
  test("mcp-leak-space-timestamp", () => {
    expect(outputLeaks("met at 2026-10-08 19:30 sharp")).toContain("iso_timestamp");
    expect(outputLeaks("met at 2026-10-08T19:30 sharp")).toContain("iso_timestamp");
    expect(outputLeaks("see you on Friday evening")).toEqual([]);
  });
});
