import { describe, expect, test } from "vitest";
import { prob } from "../src/judgeCommon.ts";

describe("prob percent strings", () => {
  test("an explicit percent sign parses, out-of-range percents do not", () => {
    expect(prob("70%")).toBe(0.7);
    expect(prob(" 70 %")).toBe(0.7);
    expect(prob("0.7%")).toBeCloseTo(0.007);
    expect(prob("101%")).toBeUndefined();
    expect(prob("-1%")).toBeUndefined();
    expect(prob("70")).toBe(0.7);
    expect(prob(0.7)).toBe(0.7);
  });
});
