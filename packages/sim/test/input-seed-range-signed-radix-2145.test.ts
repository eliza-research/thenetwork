import { describe, expect, test } from "vitest";
import { simulationSeeds } from "../src/input.ts";

describe("simulation seed ranges with signed radix bounds", () => {
  test("a signed hex range selects the seeds its single bounds name", () => {
    expect(simulationSeeds("-0x10")).toEqual([-16]);
    expect(simulationSeeds("-0x10--0x0e")).toEqual([-16, -15, -14]);
    expect(simulationSeeds("+0x10-+0x12")).toEqual([16, 17, 18]);
  });

  test("signed binary and octal bounds range the same way", () => {
    expect(simulationSeeds("+0b101-+0b111")).toEqual([5, 6, 7]);
    expect(simulationSeeds("-0o10--0o7")).toEqual([-8, -7]);
  });

  test("decimal and unsigned radix ranges are unchanged", () => {
    expect(simulationSeeds("-3--1")).toEqual([-3, -2, -1]);
    expect(simulationSeeds("0x10-0x12")).toEqual([16, 17, 18]);
    expect(simulationSeeds("2-4")).toEqual([2, 3, 4]);
  });
});
