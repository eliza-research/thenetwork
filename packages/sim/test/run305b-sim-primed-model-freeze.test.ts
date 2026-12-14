import { describe, expect, test } from "vitest";
import { PRIMED_MODEL } from "../src/oracle.ts";

describe("primed model", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PRIMED_MODEL)).toBe(true);
    expect(() => { (PRIMED_MODEL as { met: number }).met = 0; }).toThrow(TypeError);
  });
});
