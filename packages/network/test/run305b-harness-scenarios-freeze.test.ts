import { describe, expect, test } from "vitest";
import { SCENARIOS } from "../harness/scenarios.ts";

describe("harness scenarios", () => {
  test("cannot be mutated through the export", () => {
    expect(SCENARIOS.length).toBeGreaterThan(0);
    expect(Object.isFrozen(SCENARIOS)).toBe(true);
    expect(Object.isFrozen(SCENARIOS[0])).toBe(true);
    expect(() => (SCENARIOS as unknown[]).push({})).toThrow(TypeError);
  });
});
