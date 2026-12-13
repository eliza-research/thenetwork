import { describe, expect, it } from "vitest";
import { shadowPrice } from "../src/attention.ts";
const m = { state: "normal", age: 30 } as never;
describe("shadowPrice readings", () => {
  it("fails closed on a non-finite cap and clamps used/r", () => {
    expect(shadowPrice(m, 0, Number.NaN, 1)).toBe(Number.POSITIVE_INFINITY);
    expect(shadowPrice(m, -5, 2, 1)).toBe(shadowPrice(m, 0, 2, 1));
    expect(shadowPrice(m, 0, 2, -1)).toBe(0);
    expect(shadowPrice(m, 0, 2, Number.NaN)).toBe(0);
  });
});
