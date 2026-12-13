import { describe, expect, it } from "vitest";
import { hasActiveLocalAgent } from "../src/surface.ts";
const sig = (active: boolean) => ({
  surface: "local_agent", active, lastUsedAt: 1000, acted: 0, ignored: 0, ignoredStreak: 0,
}) as never;
describe("hasActiveLocalAgent signals", () => {
  it("finds an active grant behind an inactive duplicate", () => {
    expect(hasActiveLocalAgent([sig(false), sig(true)], 2000)).toBe(true);
    expect(hasActiveLocalAgent([sig(false)], 2000)).toBe(false);
  });
});
