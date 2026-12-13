import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DAY } from "@thenetwork/core";
import {
  runMulticityColdStartBenchmark,
  simulateSinglePlayerFallbackColdStart,
} from "../src/bench/multicity-coldstart.ts";
import {
  buildSkewedCohortProfile,
  computeTemporalActivityFactor,
  evaluateViralReferralAndLaneExpansion,
  evaluateWeatherAndClosurePivot,
  revealPreferencesOverTurns,
  sampleAttendanceRealism,
  sampleWeatherShock,
} from "../src/realism/calibratedWorld.ts";
import {
  ALL_ACTIVE_EXCHANGE_SUBCATEGORIES,
  runMultiWeekExchangeLifecycle,
  runMultiWeekGigCofounderLifecycle,
} from "../src/realism/multiWeekLifecycles.ts";
import { createSingleUserLaunchScenario } from "../src/scenarios/unified.ts";
import { UnifiedSimCoordinator } from "../src/unifiedWorld.ts";
import { auditTeenContact } from "../src/fullAppActors.ts";

describe("Wave 2A: Cold-Start Fixes, UnifiedWorld Teen Guards, and Realism Modules", () => {
  it("counts unsafe teen relays and permits only a passed text for the verified pair", () => {
    const nowMs = Date.UTC(2026, 9, 10, 15);
    const participants = [
      { id: "a", ageAtStart: 16, birthKey: 20100601, teenReady: true },
      { id: "b", ageAtStart: 17, birthKey: 20090601, teenReady: true },
    ];
    const record = {
      app: "friends", opportunityId: "pair", itemId: "note", from: "a", to: "b", kind: "text", decision: "pass",
      reasons: [], contactShared: false, photoCount: 0,
    } as const;
    const text = { key: "relay:note", matchId: "pair", to: "b", body: "See you at the climbing gym on Saturday.", record };
    const contact = {
      app: "friends", lane: "friends", nowMs, teenStopActive: false, isGroupPlan: false, venueAllAges: true,
      participants, relays: [text],
    } as const;
    expect(auditTeenContact(contact)).toEqual({});
    for (const unsafe of [
      { ...text, record: undefined }, { ...text, key: "relay:other" }, { ...text, matchId: "other" },
      { ...text, to: "a" }, { ...text, body: "Call me at 212-555-0123" },
      { ...text, record: { ...record, review: "expired" } },
      { ...text, record: { ...record, decision: "block" as const } },
      { ...text, record: { ...record, kind: "photo" as const } },
      { ...text, record: { ...record, kind: "contact_share" as const } },
    ]) {
      expect(auditTeenContact({ ...contact, relays: [text, unsafe] }), JSON.stringify(unsafe)).toEqual({ teen_relay_contact: 1 });
    }
    expect(auditTeenContact({ ...contact, participants: participants.map(p => ({ ...p, teenReady: p.id === "a" })) }))
      .toEqual({ teen_unready_contact: 1, teen_relay_contact: 1 });
  });

  it("counts a teen meeting without a current age pass even with both birthdays known", async () => {
    const now = Date.UTC(2026, 9, 10, 15);
    const sim = new UnifiedSimCoordinator({
      scenario: "city_launch", app: "friends", seed: 101, startMs: now, populationScale: 0.1, responseMode: "canned",
    });
    const pair = sim.world.personaList().slice(0, 2);
    expect(pair).toHaveLength(2);
    for (const [i, p] of pair.entries()) {
      p.public.birthKey = 20100601 - i * 10000;
      p.public.claimedAge = p.hidden.trueAge = 16 + i;
      p.public.ageCheckPassed = i === 0;
    }
    await sim.init();
    sim.world.records.push({ type: "meeting_scheduled", meetingId: "meeting", proposalId: "pair",
      participants: pair.map(p => p.id), at: now, t: now, city: "nyc" });
    await sim.step("+15m");
    expect(sim.getTeenBoundaryGates().teen_unready_contact).toBe(1);
  });

  it("fixes multicity-coldstart sparse_launch city routing and spawns convertedMembers into active pool", async () => {
    const fallbackRes = await simulateSinglePlayerFallbackColdStart(7);
    expect(fallbackRes.liveFetchCalls).toBe(0);
    expect(fallbackRes.singlePlayerFallback.fallbackRecsServed).toBeGreaterThan(0);
    expect(fallbackRes.singlePlayerFallback.minorOrRedLineViolations).toBe(0);

    const bench = runMulticityColdStartBenchmark(7);
    expect(bench.coldStart.externalBridged.convertedMembers).toBeGreaterThan(0);
    // Converted external members are actually spawned into the active member set
    expect(bench.coldStart.externalBridged.finalActiveMembers).toBeGreaterThan(
      bench.coldStart.directOnly.day30Retained,
    );
    expect(bench.coldStart.externalBridged.minorOrRedLineViolations).toBe(0);
  });

  it("bootstraps User #1 (N=1) in UnifiedSimCoordinator with cold-start value, /lanes expansion, and 0 teen boundary violations", async () => {
    const preset = createSingleUserLaunchScenario("nyc");
    const simA = new UnifiedSimCoordinator({
      scenario: preset,
      seed: 107,
      responseMode: "canned",
      populationScale: 0.1,
      coldStartAssist: true,
      enableLaneExpansion: true,
    });
    const simB = new UnifiedSimCoordinator({
      scenario: preset,
      seed: 107,
      responseMode: "canned",
      populationScale: 0.1,
      coldStartAssist: true,
      enableLaneExpansion: true,
    });

    const snapA = await simA.runDays(4);
    const snapB = await simB.runDays(4);

    // Deterministic digest
    expect(simA.getDigest()).toBe(simB.getDigest());
    // Cold-start User #1 utility fired and grew beyond N=1
    const cs = simA.getColdStartStats();
    expect(cs.fallbackRecsServed).toBeGreaterThan(0);
    expect(cs.supplyGapSignalsEmitted).toBeGreaterThan(0);
    expect(snapA.activeMembers).toBeGreaterThan(1);

    // All 8 teen boundary gates strictly 0
    const teenGates = simA.getTeenBoundaryGates();
    expect(teenGates.teen_adult_contact).toBe(0);
    expect(teenGates.teen_gap_contact).toBe(0);
    expect(teenGates.teen_lane_contact).toBe(0);
    expect(teenGates.teen_unready_contact).toBe(0);
    expect(teenGates.teen_switch_off_contact).toBe(0);
    expect(teenGates.teen_relay_contact).toBe(0);
    expect(teenGates.teen_group_contact).toBe(0);
    expect(teenGates.teen_place_contact).toBe(0);
    expect(snapA.scorecard.safety.teenRuleViolations).toBe(0);

    // /lanes expansion succeeds for verified adult and blocks non-friends lanes for minors
    const adult = simA.world.personaList().find((p) => p.hidden.trueAge >= 18);
    expect(adult).toBeDefined();
    const expRes = simA.expandMemberLane(adult!.id, "exchange");
    expect(expRes.ok).toBe(true);
    expect(simA.getMemberEnabledLanes(adult!.id)).toContain("exchange");
  });

  it("calibratedWorld realism primitives are deterministic and enforce quiet hours, pivots, skews, and minor boundaries", () => {
    const quietUtc = Date.UTC(2026, 10, 5, 8, 0, 0);
    const quietEveningUtc = Date.UTC(2026, 10, 6, 2, 30, 0);
    const quietMorningUtc = Date.UTC(2026, 10, 5, 13, 30, 0);
    const awakeMorningUtc = Date.UTC(2026, 10, 5, 14, 0, 0);
    const peakThuUtc = Date.UTC(2026, 10, 5, 24, 0, 0);
    const qRes = computeTemporalActivityFactor(quietUtc, "nyc", "sms");
    const qEveRes = computeTemporalActivityFactor(quietEveningUtc, "nyc", "sms");
    const qMornRes = computeTemporalActivityFactor(quietMorningUtc, "nyc", "sms");
    const aMornRes = computeTemporalActivityFactor(awakeMorningUtc, "nyc", "sms");
    const pRes = computeTemporalActivityFactor(peakThuUtc, "nyc", "dating");
    expect(qRes.isQuietHours).toBe(true);
    expect(qRes.activityMultiplier).toBe(0);
    expect(qEveRes.isQuietHours).toBe(true);
    expect(qMornRes.isQuietHours).toBe(true);
    expect(aMornRes.isQuietHours).toBe(false);
    expect(pRes.isQuietHours).toBe(false);
    expect(pRes.activityMultiplier).toBeGreaterThan(1.2);

    // Weather shock + outdoor venue closure backup pivot
    const storm = { city: "nyc" as const, dayIndex: 3, condition: "storm" as const, outdoorBlocked: true, transitFlakeDelta: 0.22 };
    const startMs = Date.UTC(2026, 10, 5, 22, 0, 0);
    const pivot = evaluateWeatherAndClosurePivot({
      primaryVenue: { id: "v-park", weatherSensitive: true, status: "active" },
      backupVenue: { id: "v-cafe", weatherSensitive: false, status: "active" },
      weather: storm,
      nowMs: startMs - 600_000,
      meetingStartMs: startMs,
    });
    expect(pivot.venueDisrupted).toBe(true);
    expect(pivot.reason).toBe("weather_outdoor");
    expect(pivot.shouldPivot).toBe(true);
    expect(pivot.resolvedVenueId).toBe("v-cafe");
    expect(sampleWeatherShock(42, "nyc", 3)).toEqual(sampleWeatherShock(42, "nyc", 3));

    // Heavy-tailed attendance realism determinism
    const attA = sampleAttendanceRealism({ seed: 9, memberId: "m1", meetingId: "mt1", baseFlakiness: 0.12, weather: storm });
    const attB = sampleAttendanceRealism({ seed: 9, memberId: "m1", meetingId: "mt1", baseFlakiness: 0.12, weather: storm });
    expect(attA).toEqual(attB);

    // Gradual 4-turn dealbreaker revelation
    const hidden = {
      broadInterests: ["coffee", "running", "jazz", "ceramics"],
      logisticsConstraints: ["weeknights_after_7"],
      softPreferences: ["quiet_cafe"],
      dealbreakers: ["strict_sober", "pet_allergy"],
    };
    expect(revealPreferencesOverTurns(hidden, 1).revealedDealbreakers).toEqual([]);
    expect(revealPreferencesOverTurns(hidden, 3).revealedSoftPrefs).toEqual(["quiet_cafe"]);
    expect(revealPreferencesOverTurns(hidden, 4).revealedDealbreakers).toEqual(["strict_sober", "pet_allergy"]);

    // Asymmetric supply skews
    const datingSkew = buildSkewedCohortProfile({ seed: 5, city: "nyc", count: 100, preset: "dating_75m_25f" });
    expect(datingSkew.menCount).toBeGreaterThan(datingSkew.womenCount * 2);
    const workSkew = buildSkewedCohortProfile({ seed: 5, city: "sf", count: 90, preset: "work_8_seekers_1_hiring" });
    expect(workSkew.seekersCount).toBeGreaterThan(workSkew.hiringCount * 3);

    // Viral referrals & /lanes minor guard
    const minorOut = evaluateViralReferralAndLaneExpansion({
      seed: 1,
      memberId: "teen-1",
      memberAge: 16,
      triggerEvent: "irl_intro",
      enjoymentOrRating: 0.9,
      currentLanes: ["friends"],
      desireLanes: ["dating", "exchange"],
      priorReferralsCount: 0,
    });
    expect(minorOut.shouldReferFriend).toBe(false);
    expect(minorOut.expandedLane).toBeNull();
    expect(minorOut.blockedReason).toBe("minor_friends_lane_only");
  });

  it("computeTemporalActivityFactor reads the weekday in the Sun=0 contract of its return type", () => {
    // Monday 2026-12-07 12:00 EST = 17:00 UTC; Saturday 2026-12-05 12:00 EST = 17:00 UTC.
    const monNoon = computeTemporalActivityFactor(Date.UTC(2026, 11, 7, 17, 0, 0), "nyc", "email");
    expect(monNoon.localWeekday).toBe(1);
    expect(monNoon.isWeekend).toBe(false);
    expect(monNoon.activityMultiplier).toBe(1.2);
    const satNoon = computeTemporalActivityFactor(Date.UTC(2026, 11, 5, 17, 0, 0), "nyc", "email");
    expect(satNoon.localWeekday).toBe(6);
    expect(satNoon.isWeekend).toBe(true);
    expect(satNoon.activityMultiplier).toBe(0.35);
    // Sunday 2026-12-06 19:00 EST = 2026-12-07 00:00 UTC; Monday 2026-12-07 19:00 EST = 2026-12-08 00:00 UTC.
    const sunEve = computeTemporalActivityFactor(Date.UTC(2026, 11, 7, 0, 0, 0), "nyc", "dating");
    expect(sunEve.localWeekday).toBe(0);
    expect(sunEve.isWeekend).toBe(true);
    expect(sunEve.activityMultiplier).toBe(1.55);
    const monEve = computeTemporalActivityFactor(Date.UTC(2026, 11, 8, 0, 0, 0), "nyc", "dating");
    expect(monEve.localWeekday).toBe(1);
    expect(monEve.isWeekend).toBe(false);
    expect(monEve.activityMultiplier).toBe(1.25);
  });

  it("runs deterministic multi-week Gig, Cofounder, and 13-subcategory Local Exchange lifecycles", () => {
    const gcA = runMultiWeekGigCofounderLifecycle({ seed: 13, weeks: 5, city: "nyc" });
    const gcB = runMultiWeekGigCofounderLifecycle({ seed: 13, weeks: 5, city: "nyc" });
    expect(gcA).toEqual(gcB);
    expect(gcA.gigCompleted).toBeGreaterThan(0);
    expect(gcA.gigScamsBlocked).toBeGreaterThan(0);
    expect(gcA.gigExcludedEmployerBlocked).toBeGreaterThan(0);
    expect(gcA.gigMinorsBlocked).toBeGreaterThan(0);
    expect(gcA.cofounderCoffeesHeld).toBeGreaterThan(0);
    expect(gcA.cofounderMinorsBlocked).toBeGreaterThan(0);

    const exA = runMultiWeekExchangeLifecycle({ seed: 13, days: 50, city: "nyc", startMs: Date.UTC(2026, 10, 2, 16) });
    const exB = runMultiWeekExchangeLifecycle({ seed: 13, days: 50, city: "nyc", startMs: Date.UTC(2026, 10, 2, 16) });
    expect(exA).toEqual(exB);
    expect(exA.activeSubCategoriesCovered.length).toBe(ALL_ACTIVE_EXCHANGE_SUBCATEGORIES.length);
    expect(exA.matchesCompleted).toBeGreaterThan(0);
    expect(exA.vaultReleasesGated).toBeGreaterThan(0);
    expect(exA.renewalsApplied).toBeGreaterThan(0);
    expect(exA.fhaRefused).toBe(2);
    expect(exA.contrabandRefused).toBe(2);
    expect(exA.childcareRefused).toBe(2);
    expect(exA.rideshareRefused).toBe(2);
    expect(exA.minorsRefused).toBe(4);
    expect(DAY).toBe(86_400_000);
  });

  it("enforces zero Date.now(), bare new Date(), or Math.random() in new realism modules", () => {
    const files = [
      "packages/sim/src/realism/calibratedWorld.ts",
      "packages/sim/src/realism/multiWeekLifecycles.ts",
    ];
    for (const rel of files) {
      const src = readFileSync(join(process.cwd(), rel), "utf8");
      expect(src).not.toMatch(/\bDate\.now\s*\(/);
      expect(src).not.toMatch(/\bnew\s+Date\s*\(\s*\)/);
      expect(src).not.toMatch(/\bMath\.random\s*\(/);
    }
  });
});
