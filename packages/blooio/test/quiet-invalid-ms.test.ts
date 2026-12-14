import { describe, expect, test } from "vitest";
import { isQuietAt, localMinutes } from "../src/quiet-hours.ts";

describe("quiet hours invalid timestamps", () => {
  test("non-finite and out-of-range timestamps are quiet instead of throwing", () => {
    expect(isQuietAt(Number.NaN, "America/New_York")).toBe(true);
    expect(isQuietAt(Number.POSITIVE_INFINITY, "America/New_York")).toBe(true);
    expect(isQuietAt(9_000_000_000_000_000, "America/New_York")).toBe(true);
    expect(Number.isNaN(localMinutes(Number.NaN, "America/New_York"))).toBe(true);
  });
  test("ordinary timestamps keep their window result", () => {
    expect(isQuietAt(Date.UTC(2026, 0, 15, 17, 0), "America/New_York")).toBe(false);
    expect(isQuietAt(Date.UTC(2026, 0, 15, 7, 0), "America/New_York")).toBe(true);
    expect(isQuietAt(Number.NaN, "America/New_York", { startHour: 9, endHour: 9 })).toBe(false);
    expect(localMinutes(Date.UTC(2026, 0, 15, 17, 30), "America/New_York")).toBe(12 * 60 + 30);
  });
});
