import { describe, expect, test } from "vitest";
import { teenWindowAllowed } from "../src/teen.ts";

describe("teenWindowAllowed bounds", () => {
  test("infinite and out-of-range windows are refused instead of throwing", () => {
    expect(teenWindowAllowed("America/New_York", Infinity, Infinity)).toBe(false);
    expect(teenWindowAllowed("America/New_York", -Infinity, 0)).toBe(false);
    expect(teenWindowAllowed("America/New_York", 1e16, 1e16 + 3_600_000)).toBe(false);
    expect(teenWindowAllowed("America/New_York", -1e16, -1e16 + 3_600_000)).toBe(false);
    expect(teenWindowAllowed("America/New_York", Date.UTC(2026, 5, 15, 14, 0), NaN)).toBe(false);
  });
  test("an ordinary daytime window still passes and a reversed one does not", () => {
    expect(teenWindowAllowed("America/New_York", Date.UTC(2026, 5, 15, 14, 0), Date.UTC(2026, 5, 15, 23, 0))).toBe(true);
    expect(teenWindowAllowed("America/New_York", Date.UTC(2026, 5, 15, 23, 0), Date.UTC(2026, 5, 15, 14, 0))).toBe(false);
  });
});
