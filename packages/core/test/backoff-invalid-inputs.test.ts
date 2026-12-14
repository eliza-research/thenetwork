import { describe, expect, test } from "vitest";
import { backoffMs } from "../src/llm.ts";

describe("backoffMs invalid inputs", () => {
  test("NaN step, base and roll still give a bounded delay", () => {
    expect(backoffMs(Number.NaN, 1000, undefined, () => 1)).toBe(1000);
    expect(backoffMs(0, Number.NaN, undefined, () => 1)).toBe(1000);
    expect(backoffMs(0, -500, undefined, () => 1)).toBe(1000);
    expect(backoffMs(-3, 1000, undefined, () => 1)).toBe(1000);
    expect(backoffMs(0, 1000, undefined, () => Number.NaN)).toBe(500);
    expect(backoffMs(0, 1000, undefined, () => 2)).toBe(1000);
  });
  test("ordinary steps and Retry-After keep their delays", () => {
    expect(backoffMs(2, 1000, undefined, () => 1)).toBe(4000);
    expect(backoffMs(0, 1000, undefined, () => 0)).toBe(500);
    expect(backoffMs(0, 1000, 5000, () => 1)).toBe(5000);
    expect(backoffMs(20, 1000, undefined, () => 1)).toBe(30_000);
  });
});
