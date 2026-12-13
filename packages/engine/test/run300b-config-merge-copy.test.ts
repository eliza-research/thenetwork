import { describe, expect, test } from "vitest";
import { DEFAULT_ATTENTION, DEFAULT_CONFIG, DEFAULT_PLANS, resolveAttention, resolveConfig, resolvePlans } from "../src/config.ts";

describe("config merge default sharing", () => {
  test("mutating a resolved config does not rewrite DEFAULT_CONFIG", () => {
    const before = DEFAULT_CONFIG.budgets.normal.limit;
    const resolved = resolveConfig();
    resolved.budgets.normal.limit = 999;
    resolved.cities.push("la" as never);
    resolved.thresholds.byState.normal = 999;
    expect(DEFAULT_CONFIG.budgets.normal.limit).toBe(before);
    expect(DEFAULT_CONFIG.cities).toEqual(["sf", "nyc"]);
    expect(DEFAULT_CONFIG.thresholds.byState.normal).toBe(0.3);
    expect(resolveConfig().thresholds.byState.normal).toBe(0.3);
  });
  test("mutating resolved attention/plans does not rewrite their defaults, overrides still merge", () => {
    const att = resolveAttention();
    att.caps.normal.limit = 999;
    att.digest.days.normal.length = 0;
    expect(DEFAULT_ATTENTION.caps.normal.limit).not.toBe(999);
    expect(DEFAULT_ATTENTION.digest.days.normal).toHaveLength(7);
    const plans = resolvePlans({ size: { min: 4 } });
    expect(plans.size.min).toBe(4);
    expect(plans.size.max).toBe(DEFAULT_PLANS.size.max);
    plans.runDays.push(0);
    expect(DEFAULT_PLANS.runDays).toEqual([1, 4]);
  });
});
