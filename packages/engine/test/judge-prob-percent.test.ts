import { describe, expect, test } from "vitest";
import { prob } from "../src/judgeCommon.ts";

describe("judge probability parsing", () => {
  test("a percent-signed string reads as that percent", () => {
    expect(prob("70%")).toBe(0.7);
    expect(prob("70 %")).toBe(0.7);
    expect(prob("1.5%")).toBe(0.015);
    expect(prob("0%")).toBe(0);
    expect(prob("100%")).toBe(1);
  });

  test("the existing forms keep their meaning", () => {
    expect(prob(0.7)).toBe(0.7);
    expect(prob("0.7")).toBe(0.7);
    expect(prob(70)).toBe(0.7);
    expect(prob("70")).toBe(0.7);
  });

  test("out-of-range and ambiguous forms stay rejected", () => {
    expect(prob("150%")).toBeUndefined();
    expect(prob("-5%")).toBeUndefined();
    expect(prob("%")).toBeUndefined();
    expect(prob(1.5)).toBeUndefined();
    expect(prob("abc")).toBeUndefined();
  });
});
