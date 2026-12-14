import { describe, expect, test } from "vitest";
import { DEFAULT_SCOPES, SCOPES } from "../src/store.ts";

describe("mcp-store-scopes-freeze", () => {
  test("mcp-store-scopes-freeze", () => {
    expect(() => (SCOPES as string[]).push("admin:all")).toThrow(); expect(SCOPES).not.toContain("admin:all"); expect(Object.isFrozen(DEFAULT_SCOPES)).toBe(true);
    expect(DEFAULT_SCOPES.length).toBeGreaterThan(0); expect(SCOPES).toContain(DEFAULT_SCOPES[0]);
  });
});
