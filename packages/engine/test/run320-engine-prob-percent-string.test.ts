import { describe, expect, test } from "vitest";
import { prob } from "../src/judgeCommon.ts";

describe("engine-prob-percent-string", () => {
  test("engine-prob-percent-string", () => {
    expect(prob("70%")).toBe(0.7);
    expect(prob(" 70 % ")).toBe(0.7);
    expect(prob("0.7")).toBe(0.7);
    expect(prob(70)).toBe(0.7);
    expect(prob("150%")).toBeUndefined();
  });
});
