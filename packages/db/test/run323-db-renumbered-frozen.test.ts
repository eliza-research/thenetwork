import { describe, expect, test } from "vitest";
import { RENUMBERED } from "../migrate.ts";

describe("db-renumbered-frozen", () => {
  test("db-renumbered-frozen", () => {
    expect(Object.isFrozen(RENUMBERED)).toBe(true);
    expect(Object.isFrozen(RENUMBERED[0])).toBe(true);
    expect(() => (RENUMBERED as unknown[]).push(["x", "y"])).toThrow(TypeError);
  });
});
