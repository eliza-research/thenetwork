import { describe, expect, test } from "vitest";
import { holdExpiry } from "../src/attention.ts";
import { DEFAULT_ATTENTION } from "../src/config.ts";

const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);
const DAY = 86_400_000;
const plain = { window: undefined, anchor: undefined, participants: [] } as never;

describe("holdExpiry bounds", () => {
  test("a NaN day count expires now instead of never", () => {
    const cfg = { ...DEFAULT_ATTENTION, expiry: { ...DEFAULT_ATTENTION.expiry, introProbeDays: NaN } };
    expect(holdExpiry(plain, "intro_probe", NOW, cfg)).toBe(NOW);
  });

  test("a NaN event window does not poison the probe deadline", () => {
    const p = { window: { start: NaN, end: NaN }, anchor: { type: "event" }, participants: [] } as never;
    expect(holdExpiry(p, "intro_probe", NOW)).toBe(NOW + 14 * DAY);
  });

  test("normal expiries are unchanged", () => {
    expect(holdExpiry(plain, "intro_probe", NOW)).toBe(NOW + 14 * DAY);
    const p = { window: { start: NOW + 2 * DAY, end: NOW + 2 * DAY }, anchor: { type: "event" }, participants: [] } as never;
    expect(holdExpiry(p, "intro_probe", NOW)).toBe(NOW + DAY);
  });
});
