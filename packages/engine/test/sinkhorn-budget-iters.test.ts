import { describe, expect, test } from "vitest";
import { solveChooSiowIPFP } from "../src/sinkhorn.ts";
import type { MemberId } from "@thenetwork/core";

const a = "a" as MemberId;
const b = "b" as MemberId;
const edge = { a, b, surplus: 0 };

describe("solveChooSiowIPFP input bounds", () => {
  test("an Infinity budget does not produce NaN equilibrium mass", () => {
    const res = solveChooSiowIPFP([edge], new Map([[a, Infinity], [b, 1]]));
    expect(res.mu.size).toBe(0);
    for (const v of res.shadowPrice.values()) expect(Number.isFinite(v)).toBe(true);
  });

  test("NaN iterations fall back to the default instead of zero iterations", () => {
    const res = solveChooSiowIPFP([edge], new Map([[a, 1], [b, 1]]), 0.25, NaN);
    expect(res.iterations).toBeGreaterThan(0);
    expect(res.mu.size).toBe(1);
    for (const v of res.mu.values()) expect(Number.isFinite(v) && v > 0).toBe(true);
  });

  test("a huge finite beta keeps shadow prices finite", () => {
    const res = solveChooSiowIPFP([edge], new Map([[a, 1], [b, 1]]), 1e308);
    expect(res.mu.size).toBe(1);
    for (const v of res.shadowPrice.values()) expect(Number.isFinite(v)).toBe(true);
    expect(Number.isFinite(res.p80ShadowPrice)).toBe(true);
    expect(Number.isFinite(res.medianShadowPrice)).toBe(true);
  });

  test("extreme directed utilities keep shadow prices finite", () => {
    const res = solveChooSiowIPFP(
      [{ a, b, surplus: 0, uA: -1e308, uB: 1e308 }],
      new Map([[a, 1], [b, 1]]),
    );
    for (const v of res.shadowPrice.values()) expect(Number.isFinite(v)).toBe(true);
  });
});
