import { describe, expect, test } from "vitest";
import { NYC_ACTIVATION_CORRIDORS, NYC_LAUNCH_CAMPAIGN, NYC_MONTH1_BUDGET_TRACKS, NYC_MONTH1_WEEKLY_ROLLOUT, NYC_TIER2_DEVICES } from "../src/nyc-seed.ts";

describe("NYC campaign tables freeze", () => {
  test("the campaign tables and campaign record are frozen", () => {
    for (const table of [NYC_TIER2_DEVICES, NYC_MONTH1_BUDGET_TRACKS, NYC_MONTH1_WEEKLY_ROLLOUT, NYC_ACTIVATION_CORRIDORS]) {
      expect(Object.isFrozen(table)).toBe(true);
      if (table.length) expect(Object.isFrozen(table[0])).toBe(true);
    }
    expect(Object.isFrozen(NYC_LAUNCH_CAMPAIGN)).toBe(true);
    expect(() => (NYC_MONTH1_BUDGET_TRACKS as unknown[]).push({})).toThrow();
  });
});
