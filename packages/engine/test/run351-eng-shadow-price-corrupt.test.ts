import { describe, expect, test } from "vitest";
import { shadowPrice } from "../src/attention.ts";

describe("eng-shadow-price-corrupt", () => {
  test("eng-shadow-price-corrupt", () => {
    const m = { state: "normal", age: 30 } as never;
    expect(shadowPrice(m, -1, 2, 1)).toBe(shadowPrice(m, 0, 2, 1));
    expect(Number.isFinite(shadowPrice(m, Number.NaN, 2, Number.NaN))).toBe(true);
    expect(shadowPrice(m, 2, 2, 1)).toBeGreaterThan(shadowPrice(m, 0, 2, 1));
  });
});
