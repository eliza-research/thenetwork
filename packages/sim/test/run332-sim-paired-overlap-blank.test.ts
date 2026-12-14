import { describe, expect, test } from "vitest";
import { overlap } from "../src/paired.ts";

describe("sim-paired-overlap-blank", () => {
  test("sim-paired-overlap-blank", () => {
    expect(overlap(["", "a"], ["a"])).toBe(1); expect(overlap(["  ", "a", "b"], ["a", "b"])).toBe(1);
    expect(overlap(["a", "b"], ["b", "c"])).toBeCloseTo(1 / 3); expect(overlap([], [])).toBe(1);
  });
});
