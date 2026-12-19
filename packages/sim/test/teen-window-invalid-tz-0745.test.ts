import { describe, expect, test } from "vitest";
import { teenWindowAllowed } from "../src/teen.ts";

describe("teenWindowAllowed fails closed", () => {
  const start = Date.UTC(2026, 5, 1, 15, 0); // 11:00 in New York (EDT)
  test("a daytime window in a real zone is allowed", () => {
    expect(teenWindowAllowed("America/New_York", start, start + 60 * 60_000)).toBe(true);
  });
  test("an invalid zone is refused, not thrown", () => {
    expect(teenWindowAllowed("Not/AZone", start, start + 60 * 60_000)).toBe(false);
  });
  test("non-finite bounds are refused, not thrown", () => {
    expect(teenWindowAllowed("America/New_York", Number.NaN, start)).toBe(false);
    expect(teenWindowAllowed("America/New_York", start, Number.POSITIVE_INFINITY)).toBe(false);
    expect(teenWindowAllowed("America/New_York", Number.NEGATIVE_INFINITY, start)).toBe(false);
  });
});
