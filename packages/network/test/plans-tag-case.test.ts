import { describe, expect, test } from "vitest";
import { activityHints, statedWindows } from "../src/plans.ts";

describe("plan tag casing", () => {
  test("availability and interest tags normalise", () => {
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    expect(statedWindows([" evening:sat "], now, "America/New_York")?.windows.length).toBe(1);
    expect(statedWindows(["evening:Sat"], now, "America/New_York")?.windows.length).toBe(1);
    expect(activityHints(["Live Music"])).toContain("live_show");
    expect(activityHints(["live-music"])).toContain("live_show");
    expect(activityHints(["live_music"])).toContain("live_show");
  });
});
