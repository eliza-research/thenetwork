import { describe, expect, it } from "vitest";
import { nyHour } from "../blocks/pipeline-love.ts";

describe("pipeline-love nyHour hardening", () => {
  it("returns 0 (never 24) for midnight in America/New_York across EDT and EST", () => {
    // 2026-07-15 00:30 EDT = 04:30 UTC
    expect(nyHour(Date.UTC(2026, 6, 15, 4, 30))).toBe(0);
    // 2026-01-15 00:30 EST = 05:30 UTC
    expect(nyHour(Date.UTC(2026, 0, 15, 5, 30))).toBe(0);
    // 2026-07-15 09:00 EDT = 13:00 UTC
    expect(nyHour(Date.UTC(2026, 6, 15, 13, 0))).toBe(9);
    // 2026-07-15 22:00 EDT = 2026-07-16 02:00 UTC
    expect(nyHour(Date.UTC(2026, 6, 16, 2, 0))).toBe(22);
  });
});
