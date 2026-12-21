import { describe, expect, test } from "vitest";
import { solveChooSiowIPFP } from "../src/sinkhorn.ts";
import type { MemberId } from "@thenetwork/core";

const a = "a" as MemberId;
const b = "b" as MemberId;
const c = "c" as MemberId;

describe("solveChooSiowIPFP median shadow price", () => {
  test("an even market's median is the mean of the two middle shadow prices", () => {
    const res = solveChooSiowIPFP(
      [{ a, b, surplus: 0 }],
      new Map([[a, 1], [b, 4]]),
    );
    const prices = [...res.shadowPrice.values()].sort((x, y) => x - y);
    expect(prices).toHaveLength(2);
    expect(prices[0]).not.toBe(prices[1]);
    expect(res.medianShadowPrice).toBeCloseTo(prices[0]! + (prices[1]! - prices[0]!) / 2, 12);
    expect(res.medianShadowPrice).not.toBe(prices[1]);
  });

  test("an odd market's median is still the middle shadow price", () => {
    const res = solveChooSiowIPFP(
      [{ a, b, surplus: 0 }, { b, c, surplus: 0 }, { a, c, surplus: 0 }],
      new Map([[a, 1], [b, 2], [c, 4]]),
    );
    const prices = [...res.shadowPrice.values()].sort((x, y) => x - y);
    expect(prices).toHaveLength(3);
    expect(res.medianShadowPrice).toBe(prices[1]);
  });
});
