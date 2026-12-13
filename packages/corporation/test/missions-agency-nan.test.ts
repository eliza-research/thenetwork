import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { MissionsEngine } from "../src/missions.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

describe("agency activation non-finite amounts", () => {
  it("rejects NaN and infinite fees or attendee counts", () => {
    const engine = new MissionsEngine({ clock: new SimClock(START_MS) });
    for (const input of [
      { totalFeeCents: NaN, scheduledAttendees: 100 },
      { totalFeeCents: Infinity, scheduledAttendees: 100 },
      { totalFeeCents: 100_000, scheduledAttendees: NaN },
    ]) {
      const res = engine.registerAgencyActivation({
        agencyId: "agency_1", city: "nyc", w2AgencyVerified: true, ...input,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("INVALID_AGENCY_ACTIVATION");
    }
  });
  it("a NaN no-show count is invalid input, not a forfeited holdback", () => {
    const engine = new MissionsEngine({ clock: new SimClock(START_MS) });
    const reg = engine.registerAgencyActivation({
      agencyId: "agency_1", city: "nyc", w2AgencyVerified: true,
      totalFeeCents: 100_000, scheduledAttendees: 100,
    });
    if (!reg.ok) throw new Error(reg.code);
    const bad = engine.evaluateAgencyHoldback(reg.activation.activationId, {
      noShowCount: NaN, explicitDaysSinceActivation: 30,
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe("INVALID_NO_SHOW_COUNT");
    expect(engine.getAgencyActivation(reg.activation.activationId)?.holdbackStatus).toBe("held");
    const good = engine.evaluateAgencyHoldback(reg.activation.activationId, {
      noShowCount: 0, explicitDaysSinceActivation: 30,
    });
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.releasedHoldbackCents).toBeGreaterThan(0);
  });
});
