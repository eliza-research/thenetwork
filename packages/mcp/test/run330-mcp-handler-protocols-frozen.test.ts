import { describe, expect, test } from "vitest";
import { LEGACY_PROTOCOLS, MODERN_PROTOCOLS } from "../src/handler.ts";

describe("mcp-handler-protocols-frozen", () => {
  test("mcp-handler-protocols-frozen", () => {
    expect(Object.isFrozen(MODERN_PROTOCOLS)).toBe(true); expect(Object.isFrozen(LEGACY_PROTOCOLS)).toBe(true); expect(() => { (MODERN_PROTOCOLS as unknown as string[]).push("1999-01-01"); }).toThrow();
    expect(MODERN_PROTOCOLS).toContain("2026-07-28"); expect(LEGACY_PROTOCOLS).toContain("2025-03-26");
  });
});
