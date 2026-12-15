import { describe, expect, test } from "vitest";
import { breakInLimit } from "../src/attention.ts";
import { DEFAULT_ATTENTION } from "../src/config.ts";

describe("eng-breakin-negative-limit", () => {
  test("eng-breakin-negative-limit", () => {
    const cfg = { ...DEFAULT_ATTENTION, breakIns: { ...DEFAULT_ATTENTION.breakIns, normal: { limit: -2, periodDays: 7 } } };
    const m = { age: 30, state: "normal", newcomer: false, onlyWhenAsked: false, prefs: { mode: "digest" } } as never;
    expect(breakInLimit(m, cfg).limit).toBe(0);
    expect(breakInLimit(m).limit).toBeGreaterThanOrEqual(0);
  });
});
