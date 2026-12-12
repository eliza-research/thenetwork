import { describe, expect, test } from "vitest";
import { resolveAttention, resolveConfig, resolvePlans } from "../src/config.ts";

describe("engine config finite guards", () => {
  test("resolveConfig rejects NaN/Infinity/fractional guarded fields", () => {
    expect(() => resolveConfig({ exploration: { rate: Number.NaN } })).toThrow(/exploration\.rate/);
    expect(() => resolveConfig({ exploration: { rate: Infinity, maxShare: Infinity } })).toThrow(/exploration\.rate/);
    expect(() => resolveConfig({ group: { minSize: Number.NaN } })).toThrow(/group size/);
    expect(() => resolveConfig({ group: { minSize: 3.5 } })).toThrow(/group size/);
    expect(resolveConfig().group.minSize).toBeGreaterThanOrEqual(3);
  });

  test("resolveAttention rejects NaN caps and maxItems", () => {
    expect(() => resolveAttention({ maxItems: { normal: Number.NaN } })).toThrow(/maxItems/);
    expect(() => resolveAttention({ caps: { normal: { limit: Number.NaN } } })).toThrow(/attention caps/);
    expect(() => resolveAttention({ caps: { normal: { limit: -1 } } })).toThrow(/attention caps/);
    expect(resolveAttention().maxItems.normal).toBe(3);
  });

  test("resolvePlans rejects NaN size/minPlans/quorum", () => {
    expect(() => resolvePlans({ size: { min: Number.NaN } })).toThrow(/plans\.size/);
    expect(() => resolvePlans({ crews: { minPlans: Number.NaN } })).toThrow(/minPlans/);
    expect(() => resolvePlans({ quorum: { group: Number.NaN } })).toThrow(/quorum/);
    expect(resolvePlans().size.min).toBe(3);
  });
});
