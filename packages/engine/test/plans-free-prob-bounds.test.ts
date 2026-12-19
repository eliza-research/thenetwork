import { describe, expect, test } from "vitest";
import { planFreeProb, type PlanEvidence } from "../src/plans.ts";
import type { MemberId } from "@thenetwork/core";

const slot = { start: Date.UTC(2026, 11, 14, 15), end: Date.UTC(2026, 11, 14, 17) };
const now = slot.start - 86_400_000;
const ev = (confidence: number): PlanEvidence => ({
  memberId: "m1" as MemberId, tz: "America/New_York",
  stated: { windows: [slot], at: now - 1000, until: slot.end + 1000, confidence },
});

describe("planFreeProb stated-confidence bounds", () => {
  test("confidence above 1 cannot push P(free) above 1", () => {
    const r = planFreeProb(ev(2), slot, now);
    expect(r.source).toBe("stated");
    expect(r.p).toBeLessThanOrEqual(1);
    expect(r.p).toBeGreaterThan(0);
  });

  test("NaN confidence falls back instead of returning NaN", () => {
    const r = planFreeProb(ev(NaN), slot, now);
    expect(Number.isFinite(r.p)).toBe(true);
    expect(r.p).toBe(planFreeProb(ev(0.8), slot, now).p);
  });

  test("negative confidence cannot push P(free) below the prior direction", () => {
    const r = planFreeProb(ev(-1), slot, now);
    expect(r.p).toBeGreaterThanOrEqual(0);
    expect(r.p).toBeLessThanOrEqual(1);
  });
});
