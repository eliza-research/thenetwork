import { describe, expect, test } from "vitest";
import { BASELINES } from "../src/apps/friends/baselines.ts";

describe("friends baselines", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.keys(BASELINES).length).toBeGreaterThan(0);
    expect(Object.isFrozen(BASELINES)).toBe(true);
    expect(() => { (BASELINES as Record<string, unknown>).random = undefined; }).toThrow(TypeError);
  });
});
