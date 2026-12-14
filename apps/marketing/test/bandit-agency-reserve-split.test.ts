import { describe, expect, test } from "vitest";
import {
  computeBanditAllocations,
  createDefaultNycBanditArms,
  DEFAULT_BANDIT_POLICY,
} from "../src/bandit.ts";

describe("bandit agency reserve allocation", () => {
  test("splits the locked reserve across agency arms instead of granting it to each", () => {
    const nowIso = "2026-12-14T00:00:00.000Z";
    const base = createDefaultNycBanditArms("camp-agency-split", nowIso);
    const agency = base.find((arm) => arm.track === "agency_reserve");
    if (!agency) throw new Error("Expected default agency reserve arm");
    const arms = [
      ...base,
      { ...agency, id: "camp-agency-split:agency_reserve_2", armKey: "agency_reserve_2" },
    ];

    const result = computeBanditAllocations({
      campaignId: "camp-agency-split",
      arms,
      availableCents: 1_000_000,
      seed: "agency-split-seed",
      nowIso,
      riskDial: "balanced",
      dayOfCampaign: 1,
    });

    const agencyArms = result.arms.filter((arm) => arm.track === "agency_reserve");
    expect(agencyArms).toHaveLength(2);
    expect(agencyArms.reduce((sum, arm) => sum + arm.allocatedCents, 0)).toBe(
      DEFAULT_BANDIT_POLICY.agencyReserveCents,
    );
    expect(result.totalAllocatedCents).toBeLessThanOrEqual(result.availableCents);
    expect(result.arms.reduce((sum, arm) => sum + arm.allocatedCents, 0)).toBe(
      result.totalAllocatedCents,
    );
  });
});
