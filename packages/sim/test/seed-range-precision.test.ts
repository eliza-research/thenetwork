import { describe, expect, test } from "vitest";
import { simulationSeeds } from "../src/input.ts";

describe("simulationSeeds range precision", () => {
  test("a range past 2^53 does not report a seed twice", () => {
    expect(() => simulationSeeds("9007199254740992-9007199254740994")).toThrow(/--seeds/);
  });

  test("ordinary and fractional selections still read as selected", () => {
    expect(simulationSeeds("-3--1")).toEqual([-3, -2, -1]);
    expect(simulationSeeds("1e-3")).toEqual([0.001]);
    expect(simulationSeeds("9007199254740991")).toEqual([9007199254740991]);
  });
});
