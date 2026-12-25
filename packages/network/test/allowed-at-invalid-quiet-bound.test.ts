import { describe, expect, test } from "vitest";
import { allowedAt } from "../src/outreach.ts";

const noonNy = Date.UTC(2026, 0, 15, 17, 0);
const earlyNy = Date.UTC(2026, 0, 15, 8, 0);

describe("allowedAt invalid quiet bound", () => {
  test("a non-finite or out-of-range bound, or a non-finite time, is not allowed", () => {
    expect(allowedAt(earlyNy, [22, Number.NaN])).toBe(false);
    expect(allowedAt(noonNy, [Number.NaN, 7])).toBe(false);
    expect(allowedAt(earlyNy, [22, 25])).toBe(false);
    expect(allowedAt(noonNy, [-1, 7])).toBe(false);
    expect(allowedAt(noonNy, [22, Number.POSITIVE_INFINITY])).toBe(false);
    expect(allowedAt(Number.NaN, [22, 7])).toBe(false);
  });

  test("a plain quiet window keeps its reading", () => {
    expect(allowedAt(noonNy, [22, 7])).toBe(true);
    expect(allowedAt(earlyNy, [22, 7])).toBe(false);
    expect(allowedAt(noonNy, [22.5, 7.5])).toBe(true);
    expect(allowedAt(earlyNy, [0, 24])).toBe(false);
  });
});
