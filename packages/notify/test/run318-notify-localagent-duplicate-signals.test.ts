import { describe, expect, test } from "vitest";
import { hasActiveLocalAgent } from "../src/surface.ts";

describe("notify-localagent-duplicate-signals", () => {
  test("notify-localagent-duplicate-signals", () => {
    const now = 1_700_000_000_000;
    const sig = (active: boolean, lastUsedAt: number) => ({ surface: "local_agent", active, lastUsedAt, acted: 0, ignored: 0, ignoredStreak: 0 }) as never;
    expect(hasActiveLocalAgent([sig(false, now), sig(true, now)], now)).toBe(true);
    expect(hasActiveLocalAgent([sig(false, now)], now)).toBe(false);
  });
});
