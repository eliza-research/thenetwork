import { describe, expect, test } from "vitest";
import { hasActiveLocalAgent, RECENT_MS } from "../src/surface.ts";

describe("notify-hasactivelocalagent-window", () => {
  test("notify-hasactivelocalagent-window", () => {
    const now = 10000000000; const sig = { surface: "local_agent", active: true, lastUsedAt: now - RECENT_MS - 1, acted: 0, ignored: 0, ignoredStreak: 0 } as never; expect(hasActiveLocalAgent([sig], now, Number.POSITIVE_INFINITY)).toBe(false); expect(hasActiveLocalAgent([sig], now, Number.NaN)).toBe(false);
    expect(hasActiveLocalAgent([sig], now, RECENT_MS * 2)).toBe(true); expect(hasActiveLocalAgent([{ ...sig, lastUsedAt: now } as never], now)).toBe(true);
  });
});
