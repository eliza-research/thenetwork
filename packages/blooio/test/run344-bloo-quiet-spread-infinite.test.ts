import { describe, expect, test } from "vitest";
import { nextAllowedAt } from "../src/quiet-hours.ts";

describe("bloo-quiet-spread-infinite", () => {
  test("bloo-quiet-spread-infinite", () => {
    const quiet = Date.UTC(2026, 0, 1, 5, 0, 0);
    expect(nextAllowedAt(quiet, "America/New_York", undefined, { key: "m1", windowMs: Number.POSITIVE_INFINITY })).toBe(Date.UTC(2026, 0, 1, 14, 0, 0));
    const spread = nextAllowedAt(quiet, "America/New_York", undefined, { key: "m1", windowMs: 3600000 });
    expect(spread).toBeGreaterThanOrEqual(Date.UTC(2026, 0, 1, 14, 0, 0));
    expect(spread).toBeLessThan(Date.UTC(2026, 0, 1, 15, 0, 0));
    const huge = nextAllowedAt(quiet, "America/New_York", undefined, { key: "m1", windowMs: 1e13 });
    expect(huge).toBeGreaterThanOrEqual(Date.UTC(2026, 0, 1, 14, 0, 0));
    expect(huge).toBeLessThanOrEqual(Date.UTC(2026, 0, 2, 14, 0, 0));
    const maxSafe = nextAllowedAt(quiet, "America/New_York", undefined, { key: "m1", windowMs: Number.MAX_SAFE_INTEGER });
    expect(maxSafe).toBeLessThanOrEqual(Date.UTC(2026, 0, 2, 14, 0, 0));
  });
});
