import { describe, expect, test } from "vitest";
import { fromLocal } from "../src/time.ts";
describe("fromLocal invalid parts", () => {
  test("out-of-range parts are NaN and a real wall time still resolves", () => {
    expect(fromLocal(2026, 13, 1, 9, "America/New_York")).toBeNaN();
    expect(fromLocal(2026, 2, 30, 9, "America/New_York")).toBeNaN();
    expect(fromLocal(2026, 1, 1, 25, "America/New_York")).toBeNaN();
    expect(fromLocal(Number.NaN, 1, 1, 9, "America/New_York")).toBeNaN();
    expect(Number.isFinite(fromLocal(2026, 1, 15, 9, "America/New_York"))).toBe(true);
  });
});
