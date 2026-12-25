import { describe, expect, it } from "vitest";
import {
  buildSkewedCohortProfile,
  computeTemporalActivityFactor,
  evaluateViralReferralAndLaneExpansion,
  evaluateWeatherAndClosurePivot,
  revealPreferencesOverTurns,
  sampleAttendanceRealism,
} from "../src/realism/calibratedWorld.ts";

describe("calibratedWorld hardening", () => {
  it("falls back safely on prototype-named city keys in computeTemporalActivityFactor", () => {
    const noonUtc = Date.UTC(2026, 10, 5, 17, 0, 0);
    const res = computeTemporalActivityFactor(noonUtc, "constructor" as never, "sms");
    expect(Number.isFinite(res.activityMultiplier)).toBe(true);
    expect(res.localHour).toBeGreaterThanOrEqual(0);
    expect(res.localHour).toBeLessThanOrEqual(23);
  });

  it("refuses self-id, blank backup venue ids, and non-finite timestamps in evaluateWeatherAndClosurePivot", () => {
    const startMs = Date.UTC(2026, 10, 5, 22, 0, 0);
    const clear = { city: "nyc" as const, dayIndex: 1, condition: "clear" as const, outdoorBlocked: false, transitFlakeDelta: 0 };

    const sameId = evaluateWeatherAndClosurePivot({
      primaryVenue: { id: "v-1", weatherSensitive: false, status: "active" },
      backupVenue: { id: "v-1", weatherSensitive: false, status: "active" },
      weather: clear,
      reportedClosed: true,
      nowMs: startMs - 600_000,
      meetingStartMs: startMs,
    });
    expect(sameId.shouldPivot).toBe(false);
    expect(sameId.resolvedVenueId).toBeNull();
    expect(sameId.cancelled).toBe(true);

    const blankId = evaluateWeatherAndClosurePivot({
      primaryVenue: { id: "v-1", weatherSensitive: false, status: "active" },
      backupVenue: { id: "   ", weatherSensitive: false, status: "active" },
      weather: clear,
      reportedClosed: true,
      nowMs: startMs - 600_000,
      meetingStartMs: startMs,
    });
    expect(blankId.shouldPivot).toBe(false);
    expect(blankId.cancelled).toBe(true);

    const badTime = evaluateWeatherAndClosurePivot({
      primaryVenue: { id: "v-1", weatherSensitive: false, status: "active" },
      backupVenue: { id: "v-2", weatherSensitive: false, status: "active" },
      weather: clear,
      reportedClosed: true,
      nowMs: Number.NaN,
      meetingStartMs: startMs,
    });
    expect(badTime.shouldPivot).toBe(false);
    expect(badTime.cancelled).toBe(true);
  });

  it("sanitizes non-finite flakiness/turn/count inputs across realism helpers", () => {
    const storm = {
      city: "nyc" as const,
      dayIndex: 1,
      condition: "storm" as const,
      outdoorBlocked: true,
      transitFlakeDelta: Number.NaN,
    };
    const att = sampleAttendanceRealism({
      seed: 1,
      memberId: "m-1",
      meetingId: "mt-1",
      baseFlakiness: Number.NaN,
      weather: storm,
    });
    expect(typeof att.showed).toBe("boolean");
    expect(Number.isFinite(att.lateArrivalMinutes)).toBe(true);

    const rev = revealPreferencesOverTurns(
      {
        broadInterests: ["coffee", "jazz"],
        logisticsConstraints: ["weeknights"],
        softPreferences: ["quiet"],
        dealbreakers: ["strict_sober"],
      },
      Number.NaN,
    );
    expect(rev.turn).toBe(1);
    expect(rev.newlyRevealedCount).toBe(2);
    expect(rev.revealedDealbreakers).toEqual([]);

    const cohort = buildSkewedCohortProfile({
      seed: 2,
      city: "nyc",
      count: Number.POSITIVE_INFINITY,
      preset: "balanced",
    });
    expect(cohort.members.length).toBe(4);
    expect(Number.isFinite(cohort.desertShare)).toBe(true);
  });

  it("fails closed on non-finite age, referral cap, prior count, rating, and prototype triggerEvent", () => {
    const nanCap = evaluateViralReferralAndLaneExpansion({
      seed: 1,
      memberId: "a-1",
      memberAge: 28,
      triggerEvent: "irl_intro",
      enjoymentOrRating: 0.95,
      currentLanes: ["friendship"],
      priorReferralsCount: 0,
      invitesMonthlyCap: Number.NaN,
    });
    expect(nanCap.referralProbability).toBe(0);
    expect(nanCap.shouldReferFriend).toBe(false);

    const nanPrior = evaluateViralReferralAndLaneExpansion({
      seed: 1,
      memberId: "a-2",
      memberAge: 28,
      triggerEvent: "irl_intro",
      enjoymentOrRating: 0.95,
      currentLanes: ["friendship"],
      priorReferralsCount: Number.NaN,
    });
    expect(nanPrior.referralProbability).toBe(0);
    expect(nanPrior.shouldReferFriend).toBe(false);

    const protoEvent = evaluateViralReferralAndLaneExpansion({
      seed: 1,
      memberId: "a-3",
      memberAge: 28,
      triggerEvent: "toString" as never,
      enjoymentOrRating: 0.95,
      currentLanes: ["friendship"],
      priorReferralsCount: 0,
    });
    expect(protoEvent.referralProbability).toBe(0);
    expect(protoEvent.shouldReferFriend).toBe(false);

    const nanAge = evaluateViralReferralAndLaneExpansion({
      seed: 1,
      memberId: "a-4",
      memberAge: Number.NaN,
      triggerEvent: "irl_intro",
      enjoymentOrRating: 0.95,
      currentLanes: [],
      priorReferralsCount: 0,
    });
    expect(nanAge.referralProbability).toBe(0);
    expect(nanAge.expandedLane).toBeNull();
  });
});
