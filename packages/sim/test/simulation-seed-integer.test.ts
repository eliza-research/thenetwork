import { describe, expect, test } from "vitest";
import { simulationSeed } from "../src/input.ts";

describe("simulationSeed range", () => {
  test("fractional, negative and wrapping seeds are refused", () => {
    for (const raw of ["1.5", "1.9", "-1", "4294967296", "9007199254740993", "NaN", "Infinity", undefined]) {
      expect(() => simulationSeed(raw)).toThrow(/--seed must be a finite number/);
    }
  });

  test("integer seeds in the generator range are kept", () => {
    expect(simulationSeed("0")).toBe(0);
    expect(simulationSeed("1")).toBe(1);
    expect(simulationSeed(" 42 ")).toBe(42);
    expect(simulationSeed("4294967295")).toBe(4294967295);
  });
});
