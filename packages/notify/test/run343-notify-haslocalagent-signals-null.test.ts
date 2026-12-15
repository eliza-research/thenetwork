import { describe, expect, test } from "vitest";
import { hasActiveLocalAgent } from "../src/surface.ts";

describe("notify-haslocalagent-signals-null", () => {
  test("notify-haslocalagent-signals-null", () => {
    { expect(hasActiveLocalAgent(null as never, 10000)).toBe(false); }
    { const sig = { surface: "local_agent", active: true, lastUsedAt: 9000, acted: 0, ignored: 0, ignoredStreak: 0 } as never; expect(hasActiveLocalAgent([sig], 10000)).toBe(true); }
  });
});
