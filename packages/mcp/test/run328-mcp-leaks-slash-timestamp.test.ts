import { describe, expect, test } from "vitest";
import { ISO_TIMESTAMP } from "../src/leaks.ts";

describe("mcp-leaks-slash-timestamp", () => {
  test("mcp-leaks-slash-timestamp", () => {
    expect(ISO_TIMESTAMP.test("seen 2026/10/08 19:30 at the venue")).toBe(true);
    expect(ISO_TIMESTAMP.test("seen 2026-10-08T19:30 at the venue")).toBe(true); expect(ISO_TIMESTAMP.test("seen 2026-10-08 19:30 at the venue")).toBe(true); expect(ISO_TIMESTAMP.test("doors at 19:30")).toBe(false);
  });
});
