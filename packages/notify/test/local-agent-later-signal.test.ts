import { describe, expect, test } from "vitest";
import { hasActiveLocalAgent, type SurfaceSignal } from "../src/surface.ts";

const sig = (over: Partial<SurfaceSignal> = {}): SurfaceSignal => ({
  surface: "local_agent", active: true, acted: 0, ignored: 0, ignoredStreak: 0, ...over,
});

describe("hasActiveLocalAgent duplicate signals", () => {
  const now = Date.UTC(2026, 11, 9, 12);
  const recent = sig({ lastUsedAt: now });
  const stale = sig({ lastUsedAt: now - 365 * 24 * 60 * 60 * 1000 });

  test("a later stale row supersedes an earlier recent one", () => {
    expect(hasActiveLocalAgent([recent, stale], now)).toBe(false);
    expect(hasActiveLocalAgent([recent, sig({ active: false, lastUsedAt: now })], now)).toBe(false);
  });

  test("a later recent row supersedes an earlier stale one", () => {
    expect(hasActiveLocalAgent([stale, recent], now)).toBe(true);
    expect(hasActiveLocalAgent([recent], now)).toBe(true);
    expect(hasActiveLocalAgent([stale], now)).toBe(false);
  });
});
