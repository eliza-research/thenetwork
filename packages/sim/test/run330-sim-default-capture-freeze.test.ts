import { describe, expect, test } from "vitest";
import { DEFAULT_CAPTURE } from "../src/plans.ts";

describe("sim-default-capture-freeze", () => {
  test("sim-default-capture-freeze", () => {
    expect(Object.isFrozen(DEFAULT_CAPTURE)).toBe(true); expect(Object.isFrozen(DEFAULT_CAPTURE.checkIn)).toBe(true); expect(() => { (DEFAULT_CAPTURE as Record<string, number>).recall = 0; }).toThrow();
    expect(DEFAULT_CAPTURE).toEqual({ checkIn: { base: 0.25, slope: 0.35 }, recall: 0.8, falsePositive: 0.05 });
  });
});
