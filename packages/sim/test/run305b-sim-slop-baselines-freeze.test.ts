import { describe, expect, test } from "vitest";
import { BASELINES } from "../src/apps/slop/baselines.ts";

describe("slop baselines", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.keys(BASELINES).length).toBeGreaterThan(0);
    expect(Object.isFrozen(BASELINES)).toBe(true);
    expect(() => { (BASELINES as Record<string, unknown>).random = undefined; }).toThrow(TypeError);
  });
});
