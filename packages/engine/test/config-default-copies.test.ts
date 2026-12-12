import { describe, expect, test } from "vitest";
import {
  DEFAULT_ATTENTION,
  DEFAULT_CONFIG,
  DEFAULT_PLANS,
  resolveAttention,
  resolveConfig,
  resolvePlans,
} from "../src/config.ts";

describe("resolved config copies", () => {
  test("mutating a resolved config does not mutate the defaults", () => {
    const cfg = resolveConfig();
    cfg.group.minSize = 99;
    cfg.cities.push("la");
    cfg.weights.fit = 42;
    expect(DEFAULT_CONFIG.group.minSize).toBe(3);
    expect(DEFAULT_CONFIG.cities).toEqual(["sf", "nyc"]);
    expect(resolveConfig().group.minSize).toBe(3);
    expect(resolveConfig().weights.fit).toBe(DEFAULT_CONFIG.weights.fit);

    const att = resolveAttention();
    att.breakIns.normal.limit = 99;
    att.digest.days.normal.push(9);
    expect(DEFAULT_ATTENTION.breakIns.normal.limit).toBe(1);
    expect(DEFAULT_ATTENTION.digest.days.normal).not.toContain(9);

    const plans = resolvePlans();
    plans.size.min = 99;
    plans.runDays.push(0);
    expect(DEFAULT_PLANS.size.min).toBe(3);
    expect(DEFAULT_PLANS.runDays).toEqual([1, 4]);
  });

  test("overrides still apply and input arrays are not shared", () => {
    const cities = ["sf"];
    const cfg = resolveConfig({ cities, group: { minSize: 4 } });
    expect(cfg.group.minSize).toBe(4);
    expect(cfg.group.maxSize).toBe(6);
    cities.push("nyc");
    expect(cfg.cities).toEqual(["sf"]);
  });
});
