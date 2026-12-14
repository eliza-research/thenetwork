import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { MissionsEngine } from "../src/missions.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

function register(engine: MissionsEngine, scheduledAttendees: number): string {
  const reg = engine.registerAgencyActivation({
    agencyId: `agency_${scheduledAttendees}`,
    city: "nyc",
    w2AgencyVerified: true,
    totalFeeCents: 400_000,
    scheduledAttendees,
  });
  if (!reg.ok) throw new Error(reg.code);
  return reg.activation.activationId;
}

describe("agency holdback no-show ceiling rounding", () => {
  it("forfeits when the exact rate is just above 15% but rounds to 1500 bps", () => {
    const engine = new MissionsEngine({ clock: new SimClock(START_MS) });
    // 152/1013 = 15.0049...% = 1500.49 bps: Math.round gave 1500 (<= ceiling)
    // and released the 50% holdback despite exceeding the 15% ceiling.
    const activationId = register(engine, 1_013);
    const res = engine.evaluateAgencyHoldback(activationId, {
      noShowCount: 152,
      explicitDaysSinceActivation: 15,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("AGENCY_NO_SHOW_CEILING_EXCEEDED");
      expect(res.payoutCents).toBe(0);
    }
    const rec = engine.getAgencyActivation(activationId);
    expect(rec?.holdbackStatus).toBe("forfeited");
    expect(rec?.noShowRateBps).toBe(1_501);
    expect(rec?.releasedHoldbackCents).toBe(0);
  });

  it("still releases at exactly 15% and just below it", () => {
    const engine = new MissionsEngine({ clock: new SimClock(START_MS) });
    const exactId = register(engine, 1_000);
    const exact = engine.evaluateAgencyHoldback(exactId, {
      noShowCount: 150,
      explicitDaysSinceActivation: 15,
    });
    expect(exact.ok).toBe(true);
    if (exact.ok) {
      expect(exact.noShowRateBps).toBe(1_500);
      expect(exact.releasedHoldbackCents).toBe(200_000);
    }

    const belowId = register(engine, 1_013);
    const below = engine.evaluateAgencyHoldback(belowId, {
      noShowCount: 151,
      explicitDaysSinceActivation: 15,
    });
    expect(below.ok).toBe(true);
    if (below.ok) expect(below.releasedHoldbackCents).toBe(200_000);
  });
});
