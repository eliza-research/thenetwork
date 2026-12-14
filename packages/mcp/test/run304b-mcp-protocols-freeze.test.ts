import { describe, expect, test } from "vitest";
import { LEGACY_PROTOCOLS, MODERN_PROTOCOLS } from "../src/handler.ts";

describe("mcp protocols freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(MODERN_PROTOCOLS)).toBe(true);
    expect(Object.isFrozen(LEGACY_PROTOCOLS)).toBe(true);
    expect(() => (LEGACY_PROTOCOLS as unknown as string[]).push("2099-01-01")).toThrow();
    expect(MODERN_PROTOCOLS).toEqual(["2026-07-28"]);
  });
});
