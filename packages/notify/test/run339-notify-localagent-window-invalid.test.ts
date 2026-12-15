import { describe, expect, test } from "vitest";
import { hasActiveLocalAgent } from "../src/surface.ts";

describe("notify-localagent-window-invalid", () => {
  test("notify-localagent-window-invalid", () => {
    const sig = [{ surface: "local_agent", active: true, lastUsedAt: 9000, acted: 0, ignored: 0, ignoredStreak: 0 }] as never; expect(hasActiveLocalAgent(sig, 10000, Number.NaN)).toBe(true); expect(hasActiveLocalAgent(sig, 10000, -5)).toBe(true);
    expect(hasActiveLocalAgent(sig, 10000, 500)).toBe(false); expect(hasActiveLocalAgent(sig, 10000)).toBe(true);
  });
});
