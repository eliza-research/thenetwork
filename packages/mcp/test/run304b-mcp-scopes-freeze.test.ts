import { describe, expect, test } from "vitest";
import { DEFAULT_SCOPES, SCOPES } from "../src/store.ts";

describe("mcp scopes freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DEFAULT_SCOPES)).toBe(true);
    expect(Object.isFrozen(SCOPES)).toBe(true);
    expect(() => (SCOPES as string[]).push("admin")).toThrow();
    expect(SCOPES.length).toBeGreaterThan(0);
  });
});
