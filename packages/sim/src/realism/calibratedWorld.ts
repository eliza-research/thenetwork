// Deterministic, Clock + seeded Rng calibrated realism primitives for Wave 3 Full-App Sim.
// Pure additive module: wall-clock free, seeded randomness only, zero hidden-persona leakage into production.
import {
  CITY_TZ,
  Rng,
  canBeMatched,
  clamp01,
  evaluateBackupPivotV2,
  hash32,
  isMinor,
  localParts,
  type City,
  type VenueRecord,
} from "@thenetwork/core";

export type RealismChannel =
  | "sms"
  | "social"
  | "email"
  | "linkedin"
  | "dating"
  | "qr_foot_traffic";

export interface TemporalActivityResult {
  readonly localHour: number;
  readonly localWeekday: number; // 0 = Sun .. 6 = Sat
  readonly isWeekend: boolean;
  readonly isQuietHours: boolean;
  readonly activityMultiplier: number; // 0 (quiet) .. 1.65 (peak)
}

/**
 * Deterministic weekday/weekend + circadian waking-hour rhythm model.
 * Quiet hours (22:00 - 08:00 local) suppress outbound proactive touches cleanly.
 */
export function computeTemporalActivityFactor(
  nowMs: number,
  city: City,
  channel: RealismChannel,
): TemporalActivityResult {
  const tz = CITY_TZ[city] ?? "America/New_York";
  const parts = localParts(nowMs, tz);
  const hour = parts.hour;
  const weekday = parts.weekday;
  const isWeekend = weekday === 0 || weekday === 6;
  const isQuietHours = hour >= 22 || hour < 8;

  if (isQuietHours) {
    return {
      localHour: hour,
      localWeekday: weekday,
      isWeekend,
      isQuietHours: true,
      activityMultiplier: channel === "social" || channel === "dating" ? 0.15 : 0,
    };
  }

  let mult = 1.0;
  switch (channel) {
    case "linkedin":
    case "email":
      // B2B / work outreach peaks Tue-Thu 09:00-16:00, dips on weekends.
      if (isWeekend) mult = 0.35;
      else if (hour >= 9 && hour <= 16) mult = weekday >= 2 && weekday <= 4 ? 1.45 : 1.2;
      else mult = 0.65;
      break;
    case "qr_foot_traffic":
      // Cafe & street QR scans peak Sat/Sun 10:00-15:00 and Thu/Fri 17:00-20:00.
      if (isWeekend && hour >= 10 && hour <= 15) mult = 1.6;
      else if ((weekday === 4 || weekday === 5) && hour >= 17 && hour <= 20) mult = 1.45;
      else if (hour >= 11 && hour <= 19) mult = 1.05;
      else mult = 0.55;
      break;
    case "dating":
      // Dating apps peak Sun evening + Thu evening 18:00-21:59.
      if ((weekday === 0 || weekday === 4) && hour >= 18) mult = 1.55;
      else if (hour >= 18) mult = 1.25;
      else if (!isWeekend && hour >= 9 && hour <= 17) mult = 0.6;
      else mult = 0.95;
      break;
    case "social":
      if (hour >= 17 && hour <= 21) mult = 1.35;
      else if (isWeekend && hour >= 10 && hour <= 16) mult = 1.25;
      else mult = 0.85;
      break;
    case "sms":
    default:
      // SMS planning peaks Thu/Fri afternoon & evening; dips during weekday deep-work blocks.
      if ((weekday === 4 || weekday === 5) && hour >= 12 && hour <= 20) mult = 1.35;
      else if (isWeekend && hour >= 10 && hour <= 19) mult = 1.2;
      else if (!isWeekend && hour >= 9 && hour <= 16) mult = 0.8;
      else mult = 1.05;
      break;
  }

  return {
    localHour: hour,
    localWeekday: weekday,
    isWeekend,
    isQuietHours: false,
    activityMultiplier: Number(mult.toFixed(3)),
  };
}

export type WeatherCondition = "clear" | "rain" | "storm" | "heatwave";

export interface WeatherShock {
  readonly city: City;
  readonly dayIndex: number;
  readonly condition: WeatherCondition;
  readonly outdoorBlocked: boolean;
  readonly transitFlakeDelta: number;
}

export function sampleWeatherShock(seed: number | string, city: City, dayIndex: number): WeatherShock {
  const rng = new Rng(hash32("weather-shock", seed, city, dayIndex));
  const u = rng.next();
  if (u < 0.08) {
    return { city, dayIndex, condition: "storm", outdoorBlocked: true, transitFlakeDelta: 0.22 };
  }
  if (u < 0.22) {
    return { city, dayIndex, condition: "rain", outdoorBlocked: true, transitFlakeDelta: 0.09 };
  }
  if (u < 0.27) {
    return { city, dayIndex, condition: "heatwave", outdoorBlocked: true, transitFlakeDelta: 0.07 };
  }
  return { city, dayIndex, condition: "clear", outdoorBlocked: false, transitFlakeDelta: 0 };
}

export interface VenuePivotEvaluation {
  readonly venueDisrupted: boolean;
  readonly reason: "none" | "closed" | "full" | "weather_outdoor";
  readonly shouldPivot: boolean;
  readonly resolvedVenueId: string | null;
  readonly cancelled: boolean;
}

export function evaluateWeatherAndClosurePivot(input: {
  readonly primaryVenue: Pick<VenueRecord, "id" | "weatherSensitive" | "status">;
  readonly backupVenue?: Pick<VenueRecord, "id" | "weatherSensitive" | "status"> | null;
  readonly weather: WeatherShock;
  readonly reportedClosed?: boolean;
  readonly reportedFull?: boolean;
  readonly nowMs: number;
  readonly meetingStartMs: number;
}): VenuePivotEvaluation {
  const closed = input.reportedClosed === true || input.primaryVenue.status !== "active";
  const full = !closed && input.reportedFull === true;
  const outdoorWeather = !closed && !full && input.weather.outdoorBlocked && input.primaryVenue.weatherSensitive === true;

  if (!closed && !full && !outdoorWeather) {
    return {
      venueDisrupted: false,
      reason: "none",
      shouldPivot: false,
      resolvedVenueId: input.primaryVenue.id,
      cancelled: false,
    };
  }

  const backupUsable =
    Boolean(input.backupVenue) &&
    input.backupVenue!.status === "active" &&
    (!input.weather.outdoorBlocked || input.backupVenue!.weatherSensitive !== true);
  const shouldPivot = evaluateBackupPivotV2(
    closed || outdoorWeather,
    full,
    backupUsable,
    input.nowMs,
    input.meetingStartMs,
    false,
  );
  return {
    venueDisrupted: true,
    reason: closed ? "closed" : full ? "full" : "weather_outdoor",
    shouldPivot,
    resolvedVenueId: shouldPivot && input.backupVenue ? input.backupVenue.id : null,
    cancelled: !shouldPivot,
  };
}

export interface AttendanceRealismSample {
  readonly showed: boolean;
  readonly gaveNotice: boolean;
  readonly ghostAfterYes: boolean;
  readonly lateArrivalMinutes: number;
  readonly reliabilityDelta: {
    readonly completed: number;
    readonly noShows: number;
    readonly lateArrivals: number;
    readonly ghostAfterYes: number;
  };
}

/**
 * Heavy-tailed flakiness, late-arrival minutes, and notice-vs-ghost attendance model.
 */
export function sampleAttendanceRealism(input: {
  readonly seed: number | string;
  readonly memberId: string;
  readonly meetingId: string;
  readonly baseFlakiness: number;
  readonly weather?: WeatherShock;
  readonly venuePivoted?: boolean;
}): AttendanceRealismSample {
  const rng = new Rng(hash32("attendance-realism", input.seed, input.memberId, input.meetingId));
  // Heavy-tailed effective flake risk: occasional bad-day spikes even for reliable people.
  const spike = rng.bool(0.06) ? 0.18 : 0;
  const weatherDelta = input.weather?.transitFlakeDelta ?? 0;
  const pivotDelta = input.venuePivoted ? 0.06 : 0;
  const flakeProb = clamp01(input.baseFlakiness + spike + weatherDelta + pivotDelta);

  if (rng.bool(flakeProb)) {
    const gaveNotice = rng.bool(0.55);
    return {
      showed: false,
      gaveNotice,
      ghostAfterYes: !gaveNotice,
      lateArrivalMinutes: 0,
      reliabilityDelta: {
        completed: 0,
        noShows: gaveNotice ? 0 : 1,
        lateArrivals: 0,
        ghostAfterYes: gaveNotice ? 0 : 1,
      },
    };
  }

  // Late arrival distribution: 72% on time (0..5m), 20% slightly late (6..15m), 8% materially late (16..35m).
  const lateDraw = rng.next();
  const lateArrivalMinutes =
    lateDraw < 0.72
      ? rng.int(0, 5)
      : lateDraw < 0.92
        ? rng.int(6, 15)
        : rng.int(16, 35);
  const materialLate = lateArrivalMinutes >= 15 ? 1 : 0;
  return {
    showed: true,
    gaveNotice: false,
    ghostAfterYes: false,
    lateArrivalMinutes,
    reliabilityDelta: {
      completed: 1,
      noShows: 0,
      lateArrivals: materialLate,
      ghostAfterYes: 0,
    },
  };
}

export interface HiddenPreferenceProfile {
  readonly broadInterests: readonly string[];
  readonly logisticsConstraints: readonly string[];
  readonly softPreferences: readonly string[];
  readonly dealbreakers: readonly string[]; // e.g., "strict_sober", "enm", "420", "pet_allergy", "kids_no"
}

export interface RevealedPreferences {
  readonly turn: number;
  readonly revealedInterests: readonly string[];
  readonly revealedLogistics: readonly string[];
  readonly revealedSoftPrefs: readonly string[];
  readonly revealedDealbreakers: readonly string[];
  readonly newlyRevealedCount: number;
}

/**
 * Models gradual preference and dealbreaker revelation across multi-turn interactions:
 * Turn 1: broad interests; Turn 2: schedule/neighborhood logistics; Turn 3: soft preferences;
 * Turn 4+: hidden dealbreakers emerge so early screening differs from late-stage fit.
 */
export function revealPreferencesOverTurns(
  profile: HiddenPreferenceProfile,
  turn: number,
): RevealedPreferences {
  const safeTurn = Math.max(1, Math.floor(turn));
  const revealedInterests = profile.broadInterests.slice(0, Math.min(profile.broadInterests.length, safeTurn + 1));
  const revealedLogistics = safeTurn >= 2 ? [...profile.logisticsConstraints] : [];
  const revealedSoftPrefs = safeTurn >= 3 ? [...profile.softPreferences] : [];
  const revealedDealbreakers = safeTurn >= 4 ? [...profile.dealbreakers] : [];

  const prevCount =
    safeTurn === 1
      ? 0
      : Math.min(profile.broadInterests.length, safeTurn) +
        (safeTurn - 1 >= 2 ? profile.logisticsConstraints.length : 0) +
        (safeTurn - 1 >= 3 ? profile.softPreferences.length : 0) +
        (safeTurn - 1 >= 4 ? profile.dealbreakers.length : 0);
  const currCount =
    revealedInterests.length +
    revealedLogistics.length +
    revealedSoftPrefs.length +
    revealedDealbreakers.length;

  return {
    turn: safeTurn,
    revealedInterests,
    revealedLogistics,
    revealedSoftPrefs,
    revealedDealbreakers,
    newlyRevealedCount: Math.max(0, currCount - prevCount),
  };
}

export type SupplySkewPreset =
  | "balanced"
  | "dating_75m_25f"
  | "work_8_seekers_1_hiring"
  | "geographic_desert";

export interface SkewedCohortMember {
  readonly id: string;
  readonly city: City;
  readonly neighborhood: string;
  readonly gender: "man" | "woman" | "nonbinary";
  readonly workSide: "seeking" | "hiring" | "none";
  readonly isDesertArea: boolean;
}

export interface SkewedCohortSummary {
  readonly preset: SupplySkewPreset;
  readonly city: City;
  readonly members: readonly SkewedCohortMember[];
  readonly menCount: number;
  readonly womenCount: number;
  readonly seekersCount: number;
  readonly hiringCount: number;
  readonly desertShare: number;
}

export function buildSkewedCohortProfile(opts: {
  readonly seed: number | string;
  readonly city: City;
  readonly count: number;
  readonly preset: SupplySkewPreset;
}): SkewedCohortSummary {
  const rng = new Rng(hash32("skewed-cohort", opts.seed, opts.city, opts.preset));
  const count = Math.max(4, Math.floor(opts.count));
  const coreHoods = ["Core Hub", "Central Square", "Midtown"];
  const desertHoods = ["Outer Rim North", "Far East Fringe", "Airport Corridor"];

  const members: SkewedCohortMember[] = [];
  let menCount = 0;
  let womenCount = 0;
  let seekersCount = 0;
  let hiringCount = 0;
  let desertCount = 0;

  for (let i = 0; i < count; i++) {
    const mRng = rng.fork("m", i);
    let gender: "man" | "woman" | "nonbinary";
    if (opts.preset === "dating_75m_25f") {
      const u = mRng.next();
      gender = u < 0.75 ? "man" : u < 0.97 ? "woman" : "nonbinary";
    } else {
      const u = mRng.next();
      gender = u < 0.48 ? "man" : u < 0.96 ? "woman" : "nonbinary";
    }
    if (gender === "man") menCount++;
    else if (gender === "woman") womenCount++;

    let workSide: "seeking" | "hiring" | "none" = "none";
    if (opts.preset === "work_8_seekers_1_hiring") {
      workSide = mRng.next() < 1 / 9 ? "hiring" : "seeking";
    } else if (mRng.bool(0.5)) {
      workSide = mRng.bool(0.35) ? "hiring" : "seeking";
    }
    if (workSide === "seeking") seekersCount++;
    else if (workSide === "hiring") hiringCount++;

    const isDesertArea = opts.preset === "geographic_desert" ? mRng.bool(0.7) : mRng.bool(0.12);
    if (isDesertArea) desertCount++;
    const neighborhood = isDesertArea ? mRng.pick(desertHoods) : mRng.pick(coreHoods);

    members.push({
      id: `skew_${opts.city}_${i + 1}`,
      city: opts.city,
      neighborhood,
      gender,
      workSide,
      isDesertArea,
    });
  }

  return {
    preset: opts.preset,
    city: opts.city,
    members,
    menCount,
    womenCount,
    seekersCount,
    hiringCount,
    desertShare: Number((desertCount / count).toFixed(3)),
  };
}

export type RealismLane = "friends" | "dating" | "work" | "exchange";
export type PositiveTriggerEvent = "irl_intro" | "solo_outing" | "gig_completed" | "exchange_handoff";

export interface ReferralAndLaneOutcome {
  readonly shouldReferFriend: boolean;
  readonly referralProbability: number;
  readonly expandedLane: RealismLane | null;
  readonly blockedReason?: string;
}

/**
 * Models viral referrals after any high-value outcome (IRL intro, solo outing, gig, exchange)
 * AND multi-lane adoption via /lanes (enforcing strict minor-friends-only & adult-only boundaries).
 */
export function evaluateViralReferralAndLaneExpansion(input: {
  readonly seed: number | string;
  readonly memberId: string;
  readonly memberAge: number;
  readonly triggerEvent: PositiveTriggerEvent;
  readonly enjoymentOrRating: number; // 0..1
  readonly currentLanes: readonly RealismLane[];
  readonly desireLanes?: readonly RealismLane[];
  readonly priorReferralsCount: number;
  readonly invitesMonthlyCap?: number;
}): ReferralAndLaneOutcome {
  const rng = new Rng(hash32("referral-lane", input.seed, input.memberId, input.triggerEvent, input.priorReferralsCount));
  const minor = isMinor(input.memberAge);
  const adult = canBeMatched(input.memberAge);
  const cap = input.invitesMonthlyCap ?? 3;

  // Referrals require adult vouching and positive experience above threshold.
  const baseByEvent: Record<PositiveTriggerEvent, number> = {
    irl_intro: 0.42,
    solo_outing: 0.22,
    gig_completed: 0.34,
    exchange_handoff: 0.28,
  };
  const qualityLift = Math.max(0, (clamp01(input.enjoymentOrRating) - 0.55) / 0.45);
  const referralProbability =
    !adult || input.priorReferralsCount >= cap
      ? 0
      : Number(clamp01(baseByEvent[input.triggerEvent] * qualityLift * 1.4).toFixed(3));
  const shouldReferFriend = referralProbability > 0 && rng.bool(referralProbability);

  // /lanes cross-lane expansion: minors are strictly locked to "friends" only.
  const currentSet = new Set<RealismLane>(input.currentLanes);
  const candidatePool: RealismLane[] = input.desireLanes && input.desireLanes.length > 0
    ? [...input.desireLanes]
    : ["friends", "exchange", "dating", "work"];

  let expandedLane: RealismLane | null = null;
  let blockedReason: string | undefined;
  if (minor) {
    if (!currentSet.has("friends")) {
      expandedLane = "friends";
    } else if (candidatePool.some(l => l !== "friends" && !currentSet.has(l))) {
      blockedReason = "minor_friends_lane_only";
    }
  } else if (adult && input.enjoymentOrRating >= 0.65) {
    const available = candidatePool.filter(l => !currentSet.has(l));
    if (available.length > 0 && rng.bool(0.38)) {
      expandedLane = rng.pick(available);
    }
  }

  return {
    shouldReferFriend,
    referralProbability,
    expandedLane,
    ...(blockedReason ? { blockedReason } : {}),
  };
}
