import { describe, expect, test } from "vitest";
import { planAllowanceConfig } from "../src/plans.ts";
import { DEFAULT_ATTENTION, DEFAULT_PLANS, type PlansConfig } from "../src/config.ts";

const withAllowance = (limit: number, periodDays: number): PlansConfig =>
  ({ ...DEFAULT_PLANS, allowance: { enabled: true, limit, periodDays } });

describe("planAllowanceConfig non-finite allowance", () => {
  test("Infinity limit does not un-cap plan invites", () => {
    const cfg = planAllowanceConfig(DEFAULT_ATTENTION, withAllowance(Infinity, 7));
    for (const cap of Object.values(cfg.caps)) {
      expect(Number.isFinite(cap.limit)).toBe(true);
      expect(Number.isFinite(cap.periodDays)).toBe(true);
    }
  });

  test("NaN limit/period fall back to the documented allowance", () => {
    const cfg = planAllowanceConfig(DEFAULT_ATTENTION, withAllowance(NaN, NaN));
    for (const cap of Object.values(cfg.caps)) {
      expect(Number.isFinite(cap.limit)).toBe(true);
      expect(Number.isFinite(cap.periodDays)).toBe(true);
      expect(cap.periodDays).toBeGreaterThan(0);
    }
  });
});
