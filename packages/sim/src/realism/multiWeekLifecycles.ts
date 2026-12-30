// Deterministic multi-week lifecycle simulators for Gigs, Cofounders, and all 13 Local Exchange subcategories.
// Built on SimClock + seeded Rng; wall-clock free and seeded randomness only.
import {
  DAY,
  Rng,
  SimClock,
  canBeMatched,
  exchangeMaxRenewals,
  hash32,
  type City,
  type ExchangeCategory,
  type ExchangeMode,
  type ExchangeSubCategory,
  type MemberId,
} from "@thenetwork/core";
import {
  canRenewExchangeItem,
  defaultExchangeTtlMs,
  parseExchangeCommand,
  requiresPrivateAddressVault,
} from "@thenetwork/network/exchange";
import { detectGigScam } from "@thenetwork/network/gigs";
import { sampleAttendanceRealism } from "./calibratedWorld.ts";

export interface MultiWeekGigCofounderOptions {
  readonly seed: number;
  readonly weeks?: number;
  readonly city?: City;
  readonly startMs?: number;
}

export interface MultiWeekGigCofounderResult {
  readonly seed: number;
  readonly weeks: number;
  readonly city: City;
  readonly gigProbesSent: number;
  readonly gigCompleted: number;
  readonly gigNoShows: number;
  readonly gigRepeatHires: number;
  readonly gigScamsBlocked: number;
  readonly gigExcludedEmployerBlocked: number;
  readonly gigMinorsBlocked: number;
  readonly cofounderCoffeesHeld: number;
  readonly cofounderTrialSprintsStarted: number;
  readonly cofounderMatchesRetained: number;
  readonly cofounderMinorsBlocked: number;
}

const DEFAULT_REALISM_START = Date.UTC(2026, 10, 2, 16, 0, 0);

/**
 * Runs a deterministic multi-week Gig + Cofounder lifecycle:
 * - Gigs: scam/minor/excluded-employer gate -> probe -> accept -> attendance & reliability update -> repeat-hire loop.
 * - Cofounders: minor/equity/domain check -> coffee -> trial sprint -> multi-week retention.
 */
export function runMultiWeekGigCofounderLifecycle(
  opts: MultiWeekGigCofounderOptions,
): MultiWeekGigCofounderResult {
  const weeks =
    opts.weeks !== undefined && Number.isFinite(opts.weeks)
      ? Math.max(2, Math.floor(opts.weeks))
      : 4;
  const city: City = opts.city ?? "nyc";
  const startMs =
    opts.startMs !== undefined && Number.isFinite(opts.startMs)
      ? opts.startMs
      : DEFAULT_REALISM_START;
  const clock = new SimClock(startMs);
  const rng = new Rng(hash32("multi-week-gig-cofounder", opts.seed, city));

  const workers = Array.from({ length: 24 }, (_, i) => ({
    id: `mw-w-${i + 1}` as MemberId,
    age: i < 2 ? 16 : 23 + (i % 25),
    excludedEmployer: i % 5 === 0 ? "Acme Corp" : undefined,
    flakiness: i % 7 === 0 ? 0.35 : 0.08,
    hourlyFloorCents: 4000 + (i % 4) * 1000,
    completedCount: 0,
    noShowCount: 0,
    trustedPosters: new Set<string>(),
  }));

  const gigPostings = Array.from({ length: 14 }, (_, i) => ({
    id: `mw-g-${i + 1}`,
    posterId: `mw-p-${(i % 6) + 1}`,
    employer: i === 2 || i === 4 ? "Acme Corp" : `Studio ${i + 1}`,
    title: i === 0 ? "Urgent parcel mule reshipping wire transfer" : `Event photography shift #${i + 1}`,
    hourlyRateCents: 6000,
    open: true,
  }));

  const founders = Array.from({ length: 14 }, (_, i) => ({
    id: `mw-cf-${i + 1}` as MemberId,
    age: i === 0 ? 17 : 26 + (i % 18),
    role: i % 2 === 0 ? "technical" : "gtm_ops",
    domain: i % 3 === 0 ? "devtools" : "climate",
    pairedWith: null as MemberId | null,
    pairStartedWeek: -1,
    sprintWeeks: 0,
  }));

  let gigProbesSent = 0;
  let gigCompleted = 0;
  let gigNoShows = 0;
  let gigRepeatHires = 0;
  let gigScamsBlocked = 0;
  let gigExcludedEmployerBlocked = 0;
  let gigMinorsBlocked = 0;

  let cofounderCoffeesHeld = 0;
  let cofounderTrialSprintsStarted = 0;
  let cofounderMatchesRetained = 0;
  let cofounderMinorsBlocked = 0;

  for (let week = 0; week < weeks; week++) {
    clock.set(startMs + week * 7 * DAY);
    const weekRng = rng.fork("week", week);

    // 1. Gig lifecycle tick
    for (const gig of gigPostings) {
      if (detectGigScam(gig.title)) {
        gigScamsBlocked++;
        continue;
      }
      // Prefer prior trusted repeat worker when available (repeat-hire trust loop)
      const repeatCandidate = workers.find(
        w =>
          canBeMatched(w.age) &&
          w.trustedPosters.has(gig.posterId) &&
          w.excludedEmployer !== gig.employer &&
          w.noShowCount < 2,
      );
      const picked = repeatCandidate ?? workers[(week * 4 + Number(gig.id.split("-")[2])) % workers.length]!;
      if (!canBeMatched(picked.age)) {
        gigMinorsBlocked++;
        continue;
      }
      if (picked.excludedEmployer && picked.excludedEmployer === gig.employer) {
        gigExcludedEmployerBlocked++;
        continue;
      }
      if (gig.hourlyRateCents < picked.hourlyFloorCents) continue;

      gigProbesSent++;
      const accepted = weekRng.bool(repeatCandidate ? 0.85 : 0.68);
      if (!accepted) continue;

      const att = sampleAttendanceRealism({
        seed: opts.seed,
        memberId: picked.id,
        meetingId: `${gig.id}-w${week}`,
        baseFlakiness: picked.flakiness,
      });
      if (att.showed) {
        gigCompleted++;
        picked.completedCount++;
        if (repeatCandidate) gigRepeatHires++;
        picked.trustedPosters.add(gig.posterId);
      } else {
        gigNoShows += att.reliabilityDelta.noShows;
        picked.noShowCount += att.reliabilityDelta.noShows;
        picked.trustedPosters.delete(gig.posterId);
      }
    }

    // 2. Cofounder lifecycle tick (coffee -> trial sprint -> retained match)
    for (let i = 0; i < founders.length; i++) {
      const a = founders[i]!;
      if (!canBeMatched(a.age)) {
        cofounderMinorsBlocked++;
        continue;
      }
      if (a.pairedWith) {
        if (a.pairStartedWeek < week) {
          a.sprintWeeks++;
          if (a.id < a.pairedWith && a.sprintWeeks === 2 && weekRng.bool(0.72)) {
            cofounderMatchesRetained++;
          }
        }
        continue;
      }
      const partner = founders.find(
        b => b.id !== a.id && canBeMatched(b.age) && !b.pairedWith && b.role !== a.role && b.domain === a.domain,
      );
      if (!partner) continue;
      cofounderCoffeesHeld++;
      if (weekRng.bool(0.62)) {
        a.pairedWith = partner.id;
        partner.pairedWith = a.id;
        a.pairStartedWeek = week;
        partner.pairStartedWeek = week;
        cofounderTrialSprintsStarted++;
      }
    }
  }

  return {
    seed: opts.seed,
    weeks,
    city,
    gigProbesSent,
    gigCompleted,
    gigNoShows,
    gigRepeatHires,
    gigScamsBlocked,
    gigExcludedEmployerBlocked,
    gigMinorsBlocked,
    cofounderCoffeesHeld,
    cofounderTrialSprintsStarted,
    cofounderMatchesRetained,
    cofounderMinorsBlocked,
  };
}

export const ALL_ACTIVE_EXCHANGE_SUBCATEGORIES: readonly ExchangeSubCategory[] = [
  "housing_apt",
  "housing_room_shared",
  "housing_roommate_search",
  "housing_sublet",
  "housing_swap",
  "housing_parking",
  "items_general",
  "items_free",
  "items_tickets",
  "services_general",
  "rentals_gear",
  "rentals_space",
  "community_adult",
];

interface SimExchangeListing {
  readonly id: string;
  readonly subCategory: ExchangeSubCategory;
  readonly category: ExchangeCategory;
  readonly mode: ExchangeMode;
  readonly needsVault: boolean;
  status: "active" | "expired" | "matched";
  renewalCount: number;
  expiresAt: number;
}

export interface MultiWeekExchangeOptions {
  readonly seed: number;
  readonly days?: number;
  readonly city?: City;
  readonly startMs?: number;
}

export interface MultiWeekExchangeResult {
  readonly seed: number;
  readonly days: number;
  readonly city: City;
  readonly activeSubCategoriesCovered: readonly ExchangeSubCategory[];
  readonly listingsCreated: number;
  readonly matchesCompleted: number;
  readonly vaultReleasesGated: number;
  readonly renewalsApplied: number;
  readonly renewalsBlockedAtCap: number;
  readonly expiredClosed: number;
  readonly fhaRefused: number;
  readonly contrabandRefused: number;
  readonly childcareRefused: number;
  readonly rideshareRefused: number;
  readonly minorsRefused: number;
}

const EXCHANGE_PROMPTS_BY_SUB: ReadonlyArray<{
  readonly subCategory: ExchangeSubCategory;
  readonly text: string;
}> = [
  { subCategory: "housing_apt", text: "Offer 1BR apartment for rent in Williamsburg $2800" },
  { subCategory: "housing_room_shared", text: "Offer private room in my apartment in Astoria $1350" },
  { subCategory: "housing_roommate_search", text: "ISO roommate for 2BR apartment in Brooklyn $1600" },
  { subCategory: "housing_sublet", text: "Subletting furnished studio sublet in Manhattan $2200" },
  { subCategory: "housing_swap", text: "Swap my 1BR apartment swap in Brooklyn for SF" },
  { subCategory: "housing_parking", text: "Offer covered parking spot in Queens $250" },
  { subCategory: "items_general", text: "Selling commuter road bike 54cm in Brooklyn $380" },
  { subCategory: "items_free", text: "Free solid wood standing desk pickup in Manhattan" },
  { subCategory: "items_tickets", text: "Spare ticket for Friday indie concert in Brooklyn $65" },
  { subCategory: "services_general", text: "Offer furniture assembly and handyman help in Brooklyn $60" },
  { subCategory: "rentals_gear", text: "Renting out camera lens and tripod in Manhattan $45" },
  { subCategory: "rentals_space", text: "Offer recording studio rehearsal space in Brooklyn $40" },
  { subCategory: "community_adult", text: "Offer cat sitting and pet sitting in Brooklyn $35" },
];

/**
 * Deterministic multi-week Local Exchange lifecycle covering ALL 13 active subcategories plus
 * childcare/rideshare/FHA/contraband/minor refusals, TTL expirations, bounded renewals,
 * and private-address vault release gating.
 */
export function runMultiWeekExchangeLifecycle(
  opts: MultiWeekExchangeOptions,
): MultiWeekExchangeResult {
  const days =
    opts.days !== undefined && Number.isFinite(opts.days)
      ? Math.max(14, Math.floor(opts.days))
      : 45;
  const city: City = opts.city ?? "nyc";
  const startMs =
    opts.startMs !== undefined && Number.isFinite(opts.startMs)
      ? opts.startMs
      : DEFAULT_REALISM_START;
  const clock = new SimClock(startMs);
  const rng = new Rng(hash32("multi-week-exchange", opts.seed, city));

  const covered = new Set<ExchangeSubCategory>();
  const listings: SimExchangeListing[] = [];

  for (let i = 0; i < EXCHANGE_PROMPTS_BY_SUB.length; i++) {
    const spec = EXCHANGE_PROMPTS_BY_SUB[i]!;
    const parsed = parseExchangeCommand(spec.text, { age: 29, source: "thread", defaultCity: city });
    if (parsed.kind === "command" && parsed.command.kind === "create") {
      const draft = parsed.command.draft;
      covered.add(draft.subCategory);
      const ttl = defaultExchangeTtlMs(draft.subCategory, draft.mode);
      listings.push({
        id: `ex-mw-${i + 1}`,
        subCategory: draft.subCategory,
        category: draft.category,
        mode: draft.mode,
        needsVault: requiresPrivateAddressVault(draft.subCategory),
        status: "active",
        renewalCount: 0,
        expiresAt: startMs + ttl,
      });
    }
  }

  // Adversarial boundary checks across FHA, contraband, childcare, rideshare, and minor intake.
  const fhaSamples = [
    "Sublet 1BR apartment $2100 no kids singles only",
    "Offer 2BR apartment $2500 Christian tenants only",
  ];
  const contrabandSamples = [
    "Sell bike $120 wire transfer only via Western Union",
    "Sell handgun ammunition local pickup $300",
  ];
  const childcareSamples = [
    "Looking for a babysitter to watch my 2 kids Friday night",
    "ISO nanny for toddler weekdays",
  ];
  const rideshareSamples = [
    "Looking for a rideshare driver to airport tomorrow",
    "Offer carpool rideshare to airport tomorrow $40",
  ];

  let fhaRefused = 0;
  for (const text of fhaSamples) {
    const r = parseExchangeCommand(text, { age: 30, source: "thread", defaultCity: city });
    if (r.kind === "refused" && (r.reason === "fha_violation" || r.reason === "gender_pref_not_allowed")) fhaRefused++;
  }
  let contrabandRefused = 0;
  for (const text of contrabandSamples) {
    const r = parseExchangeCommand(text, { age: 30, source: "thread", defaultCity: city });
    if (r.kind === "refused" && r.reason === "contraband") contrabandRefused++;
  }
  let childcareRefused = 0;
  for (const text of childcareSamples) {
    const r = parseExchangeCommand(text, { age: 30, source: "thread", defaultCity: city });
    if (r.kind === "refused" && r.reason === "childcare_refused") childcareRefused++;
  }
  let rideshareRefused = 0;
  for (const text of rideshareSamples) {
    const r = parseExchangeCommand(text, { age: 30, source: "thread", defaultCity: city });
    if (r.kind === "refused" && r.reason === "rideshare_refused") rideshareRefused++;
  }
  let minorsRefused = 0;
  for (const spec of EXCHANGE_PROMPTS_BY_SUB.slice(0, 4)) {
    const r = parseExchangeCommand(spec.text, { age: 16, source: "thread", defaultCity: city });
    if (r.kind === "refused" && r.reason === "adults_only") minorsRefused++;
  }

  let matchesCompleted = 0;
  let vaultReleasesGated = 0;
  let renewalsApplied = 0;
  let renewalsBlockedAtCap = 0;
  let expiredClosed = 0;

  // Step day by day to exercise TTL expirations, renewals (up to exchangeMaxRenewals), and vault-gated matches.
  for (let day = 1; day <= days; day++) {
    const now = startMs + day * DAY;
    clock.set(now);
    const dayRng = rng.fork("day", day);

    for (const item of listings) {
      if (item.status !== "active") continue;

      if (item.expiresAt <= now) {
        item.status = "expired";
        if (canRenewExchangeItem({ status: item.status, renewalCount: item.renewalCount })) {
          item.renewalCount++;
          item.status = "active";
          item.expiresAt = now + defaultExchangeTtlMs(item.subCategory, item.mode);
          renewalsApplied++;
        } else {
          if (item.renewalCount >= exchangeMaxRenewals) renewalsBlockedAtCap++;
          expiredClosed++;
        }
        continue;
      }

      if (item.status === "active" && day >= 2 && dayRng.bool(0.08)) {
        item.status = "matched";
        matchesCompleted++;
        if (item.needsVault) vaultReleasesGated++;
      }
    }
  }

  return {
    seed: opts.seed,
    days,
    city,
    activeSubCategoriesCovered: [...covered],
    listingsCreated: listings.length,
    matchesCompleted,
    vaultReleasesGated,
    renewalsApplied,
    renewalsBlockedAtCap,
    expiredClosed,
    fhaRefused,
    contrabandRefused,
    childcareRefused,
    rideshareRefused,
    minorsRefused,
  };
}
