import { describe, expect, test } from "vitest";
import { capitalConfigProblems, resolveCapital } from "../src/config.ts";

describe("cap-config-stake-window-order", () => {
  test("cap-config-stake-window-order", () => {
    expect(capitalConfigProblems(resolveCapital({ vouch: { valueWindowDays: 30, stakeWindowDays: 90 } }))).toEqual([]); expect(() => resolveCapital({ vouch: { valueWindowDays: 60, stakeWindowDays: 30 } })).toThrow(/stakeWindowDays/);
    expect(resolveCapital().vouch.stakeWindowDays).toBeGreaterThanOrEqual(resolveCapital().vouch.valueWindowDays);
  });
});
