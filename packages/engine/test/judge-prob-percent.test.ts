import { describe, expect, test } from "vitest";
import { prob } from "../src/judgeCommon.ts";

describe("prob percent spelling", () => {
  test("a percent-signed probability reads as the percent", () => {
    expect(prob("70%")).toBe(0.7);
    expect(prob(" 70 % ")).toBe(0.7);
    expect(prob("0.7")).toBe(0.7);
  });
  test("plain probabilities still parse", () => {
    expect(prob(70)).toBe(0.7);
    expect(prob("70")).toBe(0.7);
    expect(prob("150%")).toBeUndefined();
    expect(prob("%")).toBeUndefined();
    expect(prob(" % ")).toBeUndefined();
  });
});
