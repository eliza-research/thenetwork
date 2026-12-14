import { describe, expect, test } from "vitest";
import { fromLocal } from "../src/time.ts";

describe("core-fromlocal-invalid-date", () => {
  test("core-fromlocal-invalid-date", () => {
    expect(() => fromLocal(2026, 2, 30, 9, "America/New_York")).toThrow(RangeError);
    expect(() => fromLocal(2026, 13, 1, 9, "America/New_York")).toThrow(RangeError);
    expect(Number.isFinite(fromLocal(2024, 2, 29, 9, "America/New_York"))).toBe(true);
  });
});
