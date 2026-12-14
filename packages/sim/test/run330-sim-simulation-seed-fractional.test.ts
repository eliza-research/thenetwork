import { describe, expect, test } from "vitest";
import { simulationSeed } from "../src/input.ts";

describe("sim-simulation-seed-fractional", () => {
  test("sim-simulation-seed-fractional", () => {
    expect(() => simulationSeed("1.5")).toThrow(/safe integer/); expect(() => simulationSeed("9007199254740993")).toThrow(/safe integer/); expect(() => simulationSeed(undefined)).toThrow(/safe integer/); expect(() => simulationSeed("")).toThrow(/safe integer/); expect(() => simulationSeed("   ")).toThrow(/safe integer/);
    expect(simulationSeed("42")).toBe(42); expect(simulationSeed("-7")).toBe(-7);
  });
});
