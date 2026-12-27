import { describe, expect, test } from "vitest";
import { HOUR, MINUTE } from "@thenetwork/core";
import { DEFAULT_QUIET_SPREAD_WINDOW_MS } from "../../core/src/pacing/jitter.ts";
import { isQuietAt, nextAllowedAt } from "../src/quiet-hours.ts";

describe("nextAllowedAt quiet-hours spread boundary", () => {
  test("never pushes a valid narrow open window back into quiet hours under the default 75-minute spread", () => {
    const window = { startHour: 22, endHour: 21 };
    const ms = Date.UTC(2026, 0, 5, 12, 0);
    const openAt = Date.UTC(2026, 0, 5, 21, 0);
    const nextQuiet = Date.UTC(2026, 0, 5, 22, 0);
    expect(isQuietAt(ms, "UTC", window)).toBe(true);
    let crossed = 0;
    for (let i = 0; i < 40; i++) {
      const at = nextAllowedAt(ms, "UTC", window, { key: `row-${i}`, windowMs: DEFAULT_QUIET_SPREAD_WINDOW_MS });
      if (at >= nextQuiet || isQuietAt(at, "UTC", window)) crossed++;
      expect(isQuietAt(at, "UTC", window)).toBe(false);
      expect(at).toBeGreaterThanOrEqual(openAt);
      expect(at).toBeLessThan(nextQuiet);
    }
    expect(crossed).toBe(0);
  });

  test("never pushes a valid 30-minute open window back into quiet hours under the default 75-minute spread", () => {
    const window = { startHour: 21.5, endHour: 21 };
    const ms = Date.UTC(2026, 0, 5, 12, 0);
    const openAt = Date.UTC(2026, 0, 5, 21, 0);
    const nextQuiet = Date.UTC(2026, 0, 5, 21, 30);
    for (let i = 0; i < 40; i++) {
      const at = nextAllowedAt(ms, "UTC", window, { key: `half-${i}`, windowMs: DEFAULT_QUIET_SPREAD_WINDOW_MS });
      expect(isQuietAt(at, "UTC", window)).toBe(false);
      expect(at).toBeGreaterThanOrEqual(openAt);
      expect(at).toBeLessThan(nextQuiet);
    }
  });

  test("never skips a day when spread window exceeds 24 hours", () => {
    const window = { startHour: 22, endHour: 21 };
    const ms = Date.UTC(2026, 0, 5, 12, 0);
    const openAt = Date.UTC(2026, 0, 5, 21, 0);
    const nextQuiet = Date.UTC(2026, 0, 5, 22, 0);
    for (let i = 0; i < 20; i++) {
      const at = nextAllowedAt(ms, "UTC", window, { key: `wide-${i}`, windowMs: 25 * HOUR });
      expect(isQuietAt(at, "UTC", window)).toBe(false);
      expect(at).toBeGreaterThanOrEqual(openAt);
      expect(at).toBeLessThan(nextQuiet);
    }
  });

  test("clamps spread before the start of quiet hours on the default 21:00 to 09:00 window", () => {
    const window = { startHour: 21, endHour: 9 };
    const ms = Date.UTC(2026, 0, 5, 3, 0);
    const openAt = Date.UTC(2026, 0, 5, 9, 0);
    const nextQuiet = Date.UTC(2026, 0, 5, 21, 0);
    for (let i = 0; i < 20; i++) {
      const at = nextAllowedAt(ms, "UTC", window, { key: `default-wide-${i}`, windowMs: 14 * HOUR });
      expect(isQuietAt(at, "UTC", window)).toBe(false);
      expect(at).toBeGreaterThanOrEqual(openAt);
      expect(at).toBeLessThan(nextQuiet);
    }
  });

  test("preserves exact spread output when spread fits inside the open window", () => {
    const window = { startHour: 21, endHour: 9 };
    const ms = Date.UTC(2026, 0, 5, 3, 0);
    const openAt = Date.UTC(2026, 0, 5, 9, 0);
    const at = nextAllowedAt(ms, "UTC", window, { key: "normal-row", windowMs: 75 * MINUTE });
    expect(isQuietAt(at, "UTC", window)).toBe(false);
    expect(at).toBeGreaterThanOrEqual(openAt);
    expect(at).toBeLessThanOrEqual(openAt + 75 * MINUTE);
  });

  test("respects DST spring-forward boundary when clamping spread", () => {
    const window = { startHour: 4, endHour: 1 };
    const ms = Date.UTC(2026, 2, 8, 5, 30);
    const openAt = Date.UTC(2026, 2, 8, 6, 0);
    const nextQuiet = Date.UTC(2026, 2, 8, 8, 0);
    for (let i = 0; i < 20; i++) {
      const at = nextAllowedAt(ms, "America/New_York", window, { key: `dst-${i}`, windowMs: 4 * HOUR });
      expect(isQuietAt(at, "America/New_York", window)).toBe(false);
      expect(at).toBeGreaterThanOrEqual(openAt);
      expect(at).toBeLessThan(nextQuiet);
    }
  });

  test("respects DST fall-back open window when clamping spread", () => {
    const window = { startHour: 2, endHour: 1 };
    const ms = Date.UTC(2026, 10, 1, 4, 30);
    const openAt = Date.UTC(2026, 10, 1, 5, 0);
    const nextQuiet = Date.UTC(2026, 10, 1, 7, 0);
    for (let i = 0; i < 20; i++) {
      const at = nextAllowedAt(ms, "America/New_York", window, { key: `fall-${i}`, windowMs: 4 * HOUR });
      expect(isQuietAt(at, "America/New_York", window)).toBe(false);
      expect(at).toBeGreaterThanOrEqual(openAt);
      expect(at).toBeLessThan(nextQuiet);
    }
  });
});
