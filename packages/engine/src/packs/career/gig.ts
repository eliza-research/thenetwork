import type { City, Facet, MemberId, StructuredTagRecord } from "@thenetwork/core";
import {
  boundedTagDeltaPm,
  buildTagIdfTable,
  canBeMatched,
  directedTagAffinityPm,
  HOUR,
  isCareerDomain,
  projectTagsForLane,
  type TagIdfTable,
} from "@thenetwork/core";
import { laneLimits, laneWeights } from "../../../../core/src/generated/matchLane.ts";
import {
  standingFacetReadable,
  standingFromEvidence,
  standingUncertainty,
  standingUncertaintyFor,
} from "../../../../core/src/generated/memberStanding.ts";
import { pairValueScale } from "../../../../core/src/generated/pairValue.ts";
import {
  gigPosterEligible,
  gigRateAllowed,
  gigSlotsAllowed,
  gigWindowValid,
  gigWorkerEligible,
  type GigRateUnit,
} from "../../../../core/src/generated/careerGig.ts";
import { memberReason, memberReliabilityTier } from "../../filters.ts";
import { pairCandidate, searchFor } from "../../genkit.ts";
import { intersectCount, sharesTag } from "../../match/pair.ts";
import type { EntityStanding, EntityTags, MatchEntity, MatchProfile, Membership } from "../../match/profile.ts";
import type { GeneratorSpec } from "../../pack.ts";
import type { Candidate } from "../../types.ts";
import type { World } from "../../world.ts";
import { networkVectors } from "../network/vectors.ts";
import { workModeAllows } from "./profile.ts";
import {
  GIG_CATEGORIES,
  GIG_TURNAROUNDS,
  isCareerFirewallBlockedTag,
  isCareerGigDetails,
  isCareerGigSearchDetails,
  isCareerTagExact,
  SAFETY,
  stripCareerTag,
  type CareerMode,
  type GigCategory,
  type GigRateUnitSlug,
  type GigTurnaround,
} from "./schema.ts";
import { isAnyCareerSeatId, isGigSeatId, seatOwnerOf } from "./seats.ts";

export interface GigProfile {
  kind: "gig";
  id: MemberId;
  intentId?: string;
  title: string;
  ownerId: MemberId;
  category?: GigCategory;
  skills: string[];
  rateUnit?: GigRateUnit;
  rateUnitSlug?: GigRateUnitSlug;
  rateMinCents?: number;
  rateMaxCents?: number;
  mode?: CareerMode;
  market: City;
  area?: string;
  windowStart?: number;
  windowEnd?: number;
  turnaround?: GigTurnaround;
  slots: number;
  seatCap?: number;
  privateHome: boolean;
  establishedTrust: boolean;
  phoneVerified: boolean;
  credRequired?: string;
  complexityStanding: number;
  open: boolean;
  scamCue: boolean;
  fakeCue: boolean;
  postedAt?: number;
  shareFacetIds: string[];
}

export interface GigWorkerProfile {
  kind: "gig_worker";
  id: MemberId;
  categories: Set<GigCategory>;
  skills: Map<string, number>;
  modes: Set<CareerMode>;
  areas: Set<string>;
  market: City;
  floors: Partial<Record<GigRateUnit, number>>;
  creds: Set<string>;
  availStart?: number;
  availEnd?: number;
  turnarounds: Set<GigTurnaround>;
  completedGigs: number;
  onTimePct?: number;
  phoneVerified: boolean;
  searching: boolean;
  searchIntentAt?: number;
  scamCue: boolean;
  fakeCue: boolean;
}

export interface PlantedGigProfile {
  kind: "planted_gig";
  id: MemberId;
  side: "Offering" | "Seeking";
  market: City;
  intentId?: string;
  objective: string;
  phoneVerified: boolean;
  scamCue: boolean;
  fakeCue: boolean;
}

interface GigCache {
  gigs: Map<MemberId, GigProfile>;
  workers: Map<MemberId, GigWorkerProfile>;
  planted: Map<MemberId, PlantedGigProfile>;
  structuredTags: Map<MemberId, readonly StructuredTagRecord[]>;
  idf?: TagIdfTable | null;
}

const EMPTY_GIG_TAGS: readonly StructuredTagRecord[] = [];
const gigCaches = new WeakMap<World, GigCache>();

const RATE_UNIT_TO_SPEC: Readonly<Record<GigRateUnitSlug, GigRateUnit>> = {
  fixed: "GigFixed",
  hourly: "GigHourly",
  daily: "GigDaily",
};

const COMPLEXITY_STANDING: Readonly<Record<string, number>> = {
  simple: 35,
  skilled: 55,
  specialist: 75,
};

const isGigCategory = (v: string): v is GigCategory => (GIG_CATEGORIES as readonly string[]).includes(v);
const isGigTurnaround = (v: string): v is GigTurnaround => (GIG_TURNAROUNDS as readonly string[]).includes(v);
const isRateSlug = (v: string): v is GigRateUnitSlug => v === "fixed" || v === "hourly" || v === "daily";

const isGigPhoneUnverifiedTag = (t: string): boolean =>
  t === "career:gig_phone_unverified";

// The only agent_private tags the gig gates may read (spec/careerGig.md eligibility):
// the scam/identity cues plus the phone-unverified and established-trust facts the
// service stores privately (see career-hire-dispatch.ts). Nothing else private is
// opened. The discriminatory-request cue is not a gig gate: it is refused/logged on
// the career job profile (profile.ts), so it is not admitted here.
const isPrivateGigGateTag = (t: string): boolean =>
  t === SAFETY.scam || t === SAFETY.fakeCandidate
  || isGigPhoneUnverifiedTag(t) || isCareerTagExact(t, "gigEstablishedTrust");

function readableGigFacet(f: Facet): boolean {
  if (f.scope === "matchable" || f.scope === "shareable") return true;
  if (f.scope !== "agent_private") return false;
  return f.tags.some(isPrivateGigGateTag);
}

function parseRateSpec(raw: string): { unit: GigRateUnit; slug: GigRateUnitSlug; minCents: number; maxCents: number } | undefined {
  const parts = raw.split(":");
  if (parts.length !== 2) return undefined;
  const slug = parts[0]!;
  if (!isRateSlug(slug)) return undefined;
  const range = parts[1]!.split("-");
  const lo = Number(range[0]);
  const hi = Number(range[1] ?? range[0]);
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || hi < lo) return undefined;
  return { unit: RATE_UNIT_TO_SPEC[slug], slug, minCents: lo, maxCents: hi };
}

function parseFloorSpec(raw: string): { unit: GigRateUnit; minCents: number } | undefined {
  const parts = raw.split(":");
  if (parts.length !== 2 || !isRateSlug(parts[0]!)) return undefined;
  const minCents = Number(parts[1]);
  if (!Number.isSafeInteger(minCents) || minCents < 0) return undefined;
  return { unit: RATE_UNIT_TO_SPEC[parts[0]!], minCents };
}

function parseWindowSpec(raw: string): { start: number; end: number } | undefined {
  const parts = raw.split("-");
  if (parts.length !== 2) return undefined;
  const start = Number(parts[0]), end = Number(parts[1]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return undefined;
  return { start, end };
}

function buildGigCache(w: World): GigCache {
  const now = w.now;
  const facetsBy = new Map<MemberId, Facet[]>();
  for (const f of w.input.facets) {
    if (f.validTo !== undefined && f.validTo < now) continue;
    if (f.validFrom !== undefined && f.validFrom > now) continue;
    if (!readableGigFacet(f)) continue;
    const id = w.canonical(f.memberId);
    if (!w.get(id)) continue;
    const list = facetsBy.get(id);
    if (list) list.push(f); else facetsBy.set(id, [f]);
  }
  const gigs = new Map<MemberId, GigProfile>();
  const workers = new Map<MemberId, GigWorkerProfile>();
  const planted = new Map<MemberId, PlantedGigProfile>();

  for (const id of w.ids) {
    const fs = (facetsBy.get(id) ?? []).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    // An agent_private facet admitted for a gate tag contributes only that tag,
    // never any private profile tags riding on the same facet.
    const tagsOf = (f: Facet) => f.tags.filter(t => !isCareerFirewallBlockedTag(t) && (f.scope !== "agent_private" || isPrivateGigGateTag(t)));
    const entities = new Set(fs.flatMap(tagsOf).map(t => stripCareerTag(t, "entity")).filter((v): v is string => v !== undefined));
    const mi = w.get(id)!;

    if (entities.has("gig") || isGigSeatId(id)) {
      const it = mi.intents.find(i => i.category === "professional" && isCareerGigDetails(i.details));
      const ownerId = seatOwnerOf(mi.m) ?? id;
      const g: GigProfile = {
        kind: "gig",
        id,
        intentId: it?.id,
        title: it ? it.objective.replace(/^Gig:\s*/i, "") : "a gig",
        ownerId,
        skills: [],
        market: mi.m.homeCity,
        slots: 0,
        privateHome: false,
        establishedTrust: false,
        phoneVerified: true,
        complexityStanding: 50,
        open: false,
        scamCue: false,
        fakeCue: false,
        postedAt: it?.createdAt,
        shareFacetIds: [],
      };
      for (const f of fs) {
        if (f.scope === "shareable") g.shareFacetIds.push(f.id);
        for (const t of tagsOf(f)) {
          let v: string | undefined;
          if ((v = stripCareerTag(t, "gigCategory")) !== undefined) { if (isGigCategory(v)) g.category = v; }
          else if ((v = stripCareerTag(t, "gigRate")) !== undefined) {
            const parsed = parseRateSpec(v);
            if (parsed) {
              g.rateUnit = parsed.unit;
              g.rateUnitSlug = parsed.slug;
              g.rateMinCents = parsed.minCents;
              g.rateMaxCents = parsed.maxCents;
            }
          } else if ((v = stripCareerTag(t, "gigWindow")) !== undefined) {
            const parsed = parseWindowSpec(v);
            if (parsed) { g.windowStart = parsed.start; g.windowEnd = parsed.end; }
          } else if ((v = stripCareerTag(t, "gigTurnaround")) !== undefined) {
            if (isGigTurnaround(v)) g.turnaround = v;
          } else if ((v = stripCareerTag(t, "gigComplexity")) !== undefined) {
            const target = COMPLEXITY_STANDING[v];
            if (target !== undefined) g.complexityStanding = target;
          } else if (isCareerTagExact(t, "gigPrivateHome")) g.privateHome = true;
          else if (isCareerTagExact(t, "gigEstablishedTrust")) g.establishedTrust = true;
          else if (isGigPhoneUnverifiedTag(t)) g.phoneVerified = false;
          else if ((v = stripCareerTag(t, "mode")) !== undefined) g.mode = v === "in_person" ? "onsite" : v as CareerMode;
          else if ((v = stripCareerTag(t, "market")) !== undefined) g.market = v as City;
          else if ((v = stripCareerTag(t, "area")) !== undefined) g.area = v;
          else if ((v = stripCareerTag(t, "must")) !== undefined) {
            const [skill] = v.split(":");
            if (skill && !g.skills.includes(skill)) g.skills.push(skill);
          } else if ((v = stripCareerTag(t, "nice")) !== undefined) {
            if (v && !g.skills.includes(v)) g.skills.push(v);
          } else if ((v = stripCareerTag(t, "skill")) !== undefined) {
            const [skill] = v.split(":");
            if (skill && !g.skills.includes(skill)) g.skills.push(skill);
          } else if ((v = stripCareerTag(t, "openings")) !== undefined) g.slots = Number(v);
          else if ((v = stripCareerTag(t, "seatCap")) !== undefined) g.seatCap = Number(v);
          else if ((v = stripCareerTag(t, "credRequired")) !== undefined) g.credRequired = v;
          else if (t === SAFETY.scam) g.scamCue = true;
          else if (t === SAFETY.fakeCandidate) g.fakeCue = true;
        }
      }
      g.open = !!it && g.slots > 0;
      gigs.set(id, g);
    }

    if (entities.has("gig_worker")) {
      const it = mi.intents.find(i => i.category === "professional" && isCareerGigSearchDetails(i.details));
      const wk: GigWorkerProfile = {
        kind: "gig_worker",
        id,
        categories: new Set(),
        skills: new Map(),
        modes: new Set(),
        areas: new Set(),
        market: mi.m.homeCity,
        floors: {},
        creds: new Set(),
        turnarounds: new Set(),
        completedGigs: 0,
        phoneVerified: true,
        searching: !!it,
        searchIntentAt: it?.createdAt,
        scamCue: false,
        fakeCue: false,
      };
      for (const f of fs) for (const t of tagsOf(f)) {
        let v: string | undefined;
        if ((v = stripCareerTag(t, "gigCategory")) !== undefined) { if (isGigCategory(v)) wk.categories.add(v); }
        else if ((v = stripCareerTag(t, "skill")) !== undefined) {
          const [skill, lvl] = v.split(":");
          if (skill) wk.skills.set(skill, Math.max(wk.skills.get(skill) ?? 0, Number(lvl ?? 2)));
        } else if ((v = stripCareerTag(t, "gigFloor")) !== undefined) {
          const parsed = parseFloorSpec(v);
          if (parsed) wk.floors[parsed.unit] = parsed.minCents;
        } else if ((v = stripCareerTag(t, "gigWindow")) !== undefined) {
          const parsed = parseWindowSpec(v);
          if (parsed) { wk.availStart = parsed.start; wk.availEnd = parsed.end; }
        } else if ((v = stripCareerTag(t, "gigTurnaround")) !== undefined) {
          if (isGigTurnaround(v)) wk.turnarounds.add(v);
        } else if ((v = stripCareerTag(t, "gigCompleted")) !== undefined) {
          const n = Number(v);
          if (Number.isInteger(n) && n >= 0) wk.completedGigs = Math.max(wk.completedGigs, n);
        } else if ((v = stripCareerTag(t, "gigOnTimePct")) !== undefined) {
          const pct = Number(v);
          if (Number.isFinite(pct) && pct >= 0 && pct <= 100) wk.onTimePct = pct;
        } else if (isGigPhoneUnverifiedTag(t)) wk.phoneVerified = false;
        else if ((v = stripCareerTag(t, "mode")) !== undefined) wk.modes.add(v === "in_person" ? "onsite" : v as CareerMode);
        else if ((v = stripCareerTag(t, "area")) !== undefined) wk.areas.add(v);
        else if ((v = stripCareerTag(t, "cred")) !== undefined) wk.creds.add(v);
        else if (t === SAFETY.scam) wk.scamCue = true;
        else if (t === SAFETY.fakeCandidate) wk.fakeCue = true;
      }
      workers.set(id, wk);
    }

    if (!gigs.has(id) && !workers.has(id) && !isAnyCareerSeatId(id)) {
      const laneGoal = fs.find(f =>
        f.kind === "goal"
        && isCareerDomain(f.app ?? "career")
        && standingFacetReadable(f.scope, f.provenance, f.confirmedByMember === true, f.sensitive !== undefined, f.inferred === true)
        && f.tags.some(t => t.toLowerCase() === "lane:gig")
        && f.tags.some(t => {
          const low = t.toLowerCase();
          return low === "side:offering" || low === "side:seeking";
        }));
      if (laneGoal) {
        const side: "Offering" | "Seeking" = laneGoal.tags.some(t => t.toLowerCase() === "side:offering") ? "Offering" : "Seeking";
        const it = mi.intents.find(i => i.category === "professional" && isCareerDomain(i.app ?? "career") && i.status === "active");
        const gateTags = fs.flatMap(tagsOf);
        planted.set(id, {
          kind: "planted_gig",
          id,
          side,
          market: mi.m.homeCity,
          intentId: it?.id,
          objective: it?.objective ?? laneGoal.value,
          phoneVerified: !gateTags.some(isGigPhoneUnverifiedTag),
          scamCue: gateTags.includes(SAFETY.scam),
          fakeCue: gateTags.includes(SAFETY.fakeCandidate),
        });
      }
    }
  }

  return { gigs, workers, planted, structuredTags: new Map() };
}

function gigCacheOf(w: World): GigCache {
  let c = gigCaches.get(w);
  if (!c) { c = buildGigCache(w); gigCaches.set(w, c); }
  return c;
}

export function gigOf(w: World, id: MemberId): GigProfile | null { return gigCacheOf(w).gigs.get(id) ?? null; }
export function gigWorkerOf(w: World, id: MemberId): GigWorkerProfile | null { return gigCacheOf(w).workers.get(id) ?? null; }
export function plantedGigOf(w: World, id: MemberId): PlantedGigProfile | null { return gigCacheOf(w).planted.get(id) ?? null; }

export function gigSides(w: World, ids: readonly MemberId[]): { worker: GigWorkerProfile; gig: GigProfile } | null {
  if (ids.length !== 2) return null;
  const g0 = gigOf(w, ids[0]!), w1 = gigWorkerOf(w, ids[1]!);
  if (g0 && w1) return { worker: w1, gig: g0 };
  const w0 = gigWorkerOf(w, ids[0]!), g1 = gigOf(w, ids[1]!);
  if (w0 && g1) return { worker: w0, gig: g1 };
  return null;
}

export function plantedGigSides(w: World, ids: readonly MemberId[]): { offering: PlantedGigProfile; seeking: PlantedGigProfile } | null {
  if (ids.length !== 2) return null;
  const a = plantedGigOf(w, ids[0]!), b = plantedGigOf(w, ids[1]!);
  if (!a || !b || a.id === b.id) return null;
  if (a.side === "Offering" && b.side === "Seeking") return { offering: a, seeking: b };
  if (a.side === "Seeking" && b.side === "Offering") return { offering: b, seeking: a };
  return null;
}

export function gigMarkets(w: World, id: MemberId): City[] {
  const g = gigOf(w, id);
  if (g) return g.mode === "remote" ? [...w.cfg.cities] : [g.market];
  const wk = gigWorkerOf(w, id);
  if (wk) return [wk.market];
  const pg = plantedGigOf(w, id);
  return pg ? [pg.market] : [];
}

export function gigLocationOk(wk: GigWorkerProfile, g: GigProfile): boolean {
  if (!g.mode) return false;
  if (g.mode === "remote") return wk.modes.has("remote");
  if (!wk.modes.has(g.mode)) return false;
  if (wk.market !== g.market) return false;
  return !g.area || wk.areas.size === 0 || wk.areas.has(g.area);
}

export function gigWindowOk(wk: GigWorkerProfile, g: GigProfile, now: number): boolean {
  if (g.windowStart !== undefined && g.windowEnd !== undefined) {
    if (!gigWindowValid(now, g.windowStart, g.windowEnd)) return false;
    if (wk.availStart !== undefined && wk.availEnd !== undefined) {
      if (!(g.windowStart < wk.availEnd && wk.availStart < g.windowEnd)) return false;
    }
  }
  return true;
}

export function toHourlyEquivalentCents(unit: GigRateUnit, cents: number, estimatedHours = 8): number {
  if (unit === "GigHourly") return cents;
  if (unit === "GigDaily") return Math.round(cents / 8);
  const hours = Math.max(1, Math.min(40, Number.isFinite(estimatedHours) ? estimatedHours : 8));
  return Math.round(cents / hours);
}

function gigEstimatedHours(g: GigProfile): number {
  if (g.windowStart !== undefined && g.windowEnd !== undefined && g.windowEnd > g.windowStart) {
    return Math.max(1, Math.min(40, (g.windowEnd - g.windowStart) / HOUR));
  }
  return g.rateUnit === "GigFixed" ? 4 : 8;
}

function effectiveWorkerFloorCents(wk: GigWorkerProfile, g: GigProfile): number | undefined {
  if (!g.rateUnit) return undefined;
  const direct = wk.floors[g.rateUnit];
  if (direct !== undefined) return direct;
  const estHours = gigEstimatedHours(g);
  let maxHourly = -1;
  for (const unit of ["GigHourly", "GigDaily", "GigFixed"] as const) {
    const val = wk.floors[unit];
    if (val === undefined) continue;
    const hourly = toHourlyEquivalentCents(unit, val, estHours);
    if (hourly > maxHourly) maxHourly = hourly;
  }
  if (maxHourly < 0) return undefined;
  if (g.rateUnit === "GigHourly") return maxHourly;
  if (g.rateUnit === "GigDaily") return maxHourly * 8;
  return Math.round(maxHourly * estHours);
}

export function gigRateOk(wk: GigWorkerProfile, g: GigProfile): boolean {
  if (!g.rateUnit || g.rateMinCents === undefined || g.rateMaxCents === undefined) return false;
  if (!gigRateAllowed(g.rateUnit, g.rateMinCents) || !gigRateAllowed(g.rateUnit, g.rateMaxCents) || g.rateMaxCents < g.rateMinCents) {
    return false;
  }
  const direct = wk.floors[g.rateUnit];
  if (direct !== undefined) return g.rateMaxCents >= direct;
  const estHours = gigEstimatedHours(g);
  const gigHourlyMax = toHourlyEquivalentCents(g.rateUnit, g.rateMaxCents, estHours);
  for (const unit of ["GigHourly", "GigDaily", "GigFixed"] as const) {
    const floor = wk.floors[unit];
    if (floor !== undefined && gigHourlyMax < toHourlyEquivalentCents(unit, floor, estHours)) return false;
  }
  return true;
}

export function gigMemberReason(w: World, id: MemberId): string | null {
  const g = gigOf(w, id);
  const mi = w.get(id);
  if (g && mi) {
    if (!g.open) return "gig_closed";
    if (!gigSlotsAllowed(g.slots)) return "gig_slots_invalid";
    if (!g.rateUnit || g.rateMinCents === undefined || g.rateMaxCents === undefined
      || !gigRateAllowed(g.rateUnit, g.rateMinCents) || !gigRateAllowed(g.rateUnit, g.rateMaxCents)
      || g.rateMaxCents < g.rateMinCents) return "no_gig_rate";
    if (g.windowStart !== undefined && g.windowEnd !== undefined && !gigWindowValid(w.now, g.windowStart, g.windowEnd)) {
      return "gig_expired";
    }
    if (g.fakeCue) return "identity_signal";
    const ownerMi = w.get(g.ownerId) ?? mi;
    const ownerRel = memberReliabilityTier(w, g.ownerId);
    const active = ownerMi.m.state !== "paused" && !w.holds.has(g.ownerId);
    if (!gigPosterEligible(ownerMi.m.age, g.phoneVerified, active, ownerRel, !g.scamCue, g.privateHome, g.establishedTrust)) {
      return g.scamCue ? "gig_scam_signal" : g.privateHome && !g.establishedTrust ? "gig_private_home_untrusted" : "gig_poster_ineligible";
    }
    if (!workModeAllows(w, id, "gigsOffering")) return "work_mode_disabled";
    return null;
  }
  const wk = gigWorkerOf(w, id);
  if (wk && mi) {
    if (!wk.searching) return "not_searching_gigs";
    if (wk.fakeCue) return "identity_signal";
    const rel = memberReliabilityTier(w, id);
    const active = mi.m.state !== "paused" && !w.holds.has(id);
    if (!gigWorkerEligible(mi.m.age, wk.phoneVerified, active, rel, !wk.scamCue)) {
      return wk.scamCue ? "gig_scam_signal" : "gig_worker_ineligible";
    }
    if (!workModeAllows(w, id, "gigsSeeking")) return "work_mode_disabled";
    return null;
  }
  const pg = plantedGigOf(w, id);
  if (pg && mi) {
    if (!canBeMatched(mi.m.age)) return "underage";
    const rel = memberReliabilityTier(w, id);
    const active = mi.m.state !== "paused" && !w.holds.has(id);
    if (pg.side === "Offering") {
      if (pg.fakeCue) return "identity_signal";
      if (!gigPosterEligible(mi.m.age, pg.phoneVerified, active, rel, !pg.scamCue, false, false)) {
        return pg.scamCue ? "gig_scam_signal" : "gig_poster_ineligible";
      }
      if (!workModeAllows(w, id, "gigsOffering")) return "work_mode_disabled";
    } else {
      if (pg.fakeCue) return "identity_signal";
      if (!gigWorkerEligible(mi.m.age, pg.phoneVerified, active, rel, !pg.scamCue)) {
        return pg.scamCue ? "gig_scam_signal" : "gig_worker_ineligible";
      }
      if (!workModeAllows(w, id, "gigsSeeking")) return "work_mode_disabled";
    }
    return null;
  }
  return "gig_not_onboarded";
}

export function gigPairReason(w: World, a: MemberId, b: MemberId): string | null {
  const s = gigSides(w, [a, b]);
  if (s) {
    const { worker, gig } = s;
    if (worker.id === gig.ownerId) return "self_gig";
    if (!gigRateOk(worker, gig)) return "gig_rate_below_floor";
    if (!gigLocationOk(worker, gig)) return "location_incompatible";
    if (!gigWindowOk(worker, gig, w.now)) return "gig_window_incompatible";
    if (gig.credRequired && !worker.creds.has(gig.credRequired)) return "credential_required";
    if (gig.category && worker.categories.size > 0 && !worker.categories.has(gig.category)) {
      const skillOverlap = gig.skills.some(sk => worker.skills.has(sk));
      if (!skillOverlap) return "gig_category_mismatch";
    }
    return null;
  }
  const ps = plantedGigSides(w, [a, b]);
  if (!ps) return "not_gig_pair";
  if (ps.offering.market !== ps.seeking.market) return "market_mismatch";
  return null;
}

const gigEntityId = (g: GigProfile, market: City, markets: number): string => {
  const base = g.intentId ? `gig_ent:${g.intentId}` : `gig_ent:${g.id}`;
  return markets > 1 ? `${base}@${market}` : base;
};

const gigWorkerEntityId = (wk: GigWorkerProfile): string => `${wk.id}/Gig/Seeking`;

const gigMemberOk = (w: World, id: MemberId, role: "seeker" | "provider"): boolean =>
  memberReason(w, id, { lane: "Gig", category: "professional", role, format: "one_to_one", timeSensitive: true }) === null;

export function gigMemberships(w: World, id: MemberId): Membership[] {
  const out: Membership[] = [];
  const g = gigOf(w, id);
  if (g && g.category && gigMemberOk(w, id, "provider")) {
    const markets = gigMarkets(w, id);
    const cap = g.seatCap ?? g.slots;
    for (const market of markets) {
      out.push({ id: gigEntityId(g, market, markets.length), lane: "Gig", side: "Offering", market, capacity: cap });
    }
  }
  const wk = gigWorkerOf(w, id);
  if (wk && gigMemberOk(w, id, "seeker")) {
    const mi = w.get(id)!;
    const cap = Math.max(0, laneLimits("Gig").weeklyCapacity - mi.recentProactive);
    out.push({ id: gigWorkerEntityId(wk), lane: "Gig", side: "Seeking", market: wk.market, capacity: cap });
  }
  if (out.length === 0) {
    const pg = plantedGigOf(w, id);
    if (pg && w.cfg.cities.includes(pg.market)) {
      const role = pg.side === "Offering" ? "provider" : "seeker";
      if (gigMemberOk(w, id, role)) {
        const mi = w.get(id)!;
        const cap = Math.max(0, laneLimits("Gig").weeklyCapacity - mi.recentProactive);
        out.push({ id: `${pg.id}/Gig/${pg.side}`, lane: "Gig", side: pg.side, market: pg.market, capacity: cap });
      }
    }
  }
  return out;
}

export function gigTags(w: World, e: MatchEntity): EntityTags {
  const g = gigOf(w, e.memberId);
  if (g) {
    const cat = g.category ? [`gig_cat:${g.category}`] : [];
    const mode = g.mode ? [`gig_mode:${g.mode}`] : [];
    return {
      offers: [...cat, ...mode],
      seeks: [...cat, ...g.skills.map(s => `gig_skill:${s}`)],
      interests: [...cat],
    };
  }
  const wk = gigWorkerOf(w, e.memberId);
  if (wk) {
    const cats = [...wk.categories].map(c => `gig_cat:${c}`);
    const skills = [...wk.skills.keys()].map(s => `gig_skill:${s}`);
    const modes = [...wk.modes].map(m => `gig_mode:${m}`);
    return {
      offers: [...cats, ...skills],
      seeks: [...cats, ...modes],
      interests: [...cats],
    };
  }
  const offers: string[] = [];
  const seeks: string[] = [];
  const interests: string[] = [];
  for (const f of w.get(e.memberId)?.match ?? []) {
    if (!isCareerDomain(f.app ?? "career")) continue;
    if (!standingFacetReadable(f.scope, f.provenance, f.confirmedByMember === true, f.sensitive !== undefined, f.inferred === true)) continue;
    const plain = f.tags.filter(t => !t.includes(":") && !isCareerFirewallBlockedTag(t));
    if (f.kind === "offer" || f.kind === "skill" || f.kind === "resource") offers.push(...plain);
    else if (f.kind === "desire") seeks.push(...plain);
    else if (f.kind === "interest") interests.push(...plain);
  }
  return { offers, seeks, interests };
}

export function gigStanding(w: World, e: MatchEntity): EntityStanding {
  const g = gigOf(w, e.memberId);
  if (g) {
    return {
      standing: g.complexityStanding,
      uncertainty: standingUncertaintyFor(0, true),
      evidenceIds: g.shareFacetIds.slice(0, 1),
    };
  }
  const wk = gigWorkerOf(w, e.memberId);
  if (wk) {
    const rel = memberReliabilityTier(w, e.memberId);
    const basePoints = 50 + Math.min(30, wk.completedGigs * 5)
      + (wk.completedGigs >= 3 && (wk.onTimePct ?? 100) >= 95 ? 15 : 0)
      - (rel === "RelConfirmRequired" ? 15 : 0);
    return {
      standing: standingFromEvidence([{ points: Math.max(0, basePoints), reviewed: true }]),
      uncertainty: standingUncertainty(wk.completedGigs),
      evidenceIds: [],
    };
  }
  return networkVectors.standing(w, e);
}

const clampValue = (v: number) => Math.max(0, Math.min(pairValueScale, Math.round(v)));

export function gigStructuredTagsFor(w: World, id: MemberId): readonly StructuredTagRecord[] {
  const map = w.input.entityTags;
  if (!map) return EMPTY_GIG_TAGS;
  const cache = gigCacheOf(w);
  const existing = cache.structuredTags.get(id);
  if (existing !== undefined) return existing;
  const raw = map[id];
  if (!raw || raw.length === 0) { cache.structuredTags.set(id, EMPTY_GIG_TAGS); return EMPTY_GIG_TAGS; }
  const member = w.get(id)?.m;
  const minor = !member || !canBeMatched(member.age);
  const projected = projectTagsForLane(raw, "Gig", minor, false);
  cache.structuredTags.set(id, projected);
  return projected;
}

function gigIdfTableOf(w: World): TagIdfTable | undefined {
  const cache = gigCacheOf(w);
  if (cache.idf !== undefined) return cache.idf ?? undefined;
  const map = w.input.entityTags;
  if (!map) { cache.idf = null; return undefined; }
  const lists = w.ids.map(id => map[id]).filter((xs): xs is readonly StructuredTagRecord[] => !!xs && xs.length > 0);
  if (!lists.length) { cache.idf = null; return undefined; }
  cache.idf = buildTagIdfTable(lists, "Gig");
  return cache.idf;
}

function plantedGigBaseUtility(a: MatchProfile, b: MatchProfile): number {
  const weights = laneWeights("Gig");
  const comp = a.seeks.length > 0 ? Math.floor((pairValueScale * intersectCount(a.seeks, b.offers)) / a.seeks.length) : 0;
  const aff = a.interests.length > 0 ? Math.floor((pairValueScale * intersectCount(a.interests, b.interests)) / a.interests.length) : 0;
  const wSum = weights.complement + weights.affinity;
  return wSum > 0 ? Math.floor((weights.complement * comp + weights.affinity * aff) / wSum) : 0;
}

export function gigBasePackValue(w: World, a: MatchProfile, b: MatchProfile): number {
  const s = gigSides(w, [a.memberId, b.memberId]);
  if (!s) {
    if (!plantedGigSides(w, [a.memberId, b.memberId])) return 0;
    return plantedGigBaseUtility(a, b);
  }
  if (!sharesTag(a, b)) return 0;
  const { worker, gig } = s;
  if (!gig.rateUnit || gig.rateMinCents === undefined || gig.rateMaxCents === undefined) return 0;

  let rateScore = 400;
  const floor = effectiveWorkerFloorCents(worker, gig);
  if (floor !== undefined && floor > 0) {
    if (a.memberId === gig.id) {
      rateScore = floor <= gig.rateMinCents
        ? 520
        : gig.rateMaxCents <= gig.rateMinCents
          ? 260
          : Math.max(0, Math.min(520, 520 - Math.floor(((floor - gig.rateMinCents) * 260) / (gig.rateMaxCents - gig.rateMinCents))));
    } else {
      rateScore = Math.max(0, Math.min(520, 260 + Math.floor(((gig.rateMaxCents - floor) * 520) / Math.max(1000, floor))));
    }
  } else {
    rateScore = 440;
  }

  let timingScore = 175;
  if (gig.windowStart !== undefined && gig.windowEnd !== undefined) {
    const leadHours = (gig.windowStart - w.now) / HOUR;
    if (leadHours <= 24 && worker.turnarounds.has("same_day")) timingScore = 250;
    else if (worker.availStart !== undefined && worker.availEnd !== undefined) timingScore = 240;
    else timingScore = 180;
  } else if (gig.turnaround && worker.turnarounds.has(gig.turnaround)) {
    timingScore = 225;
  }

  const workerRel = memberReliabilityTier(w, worker.id);
  const posterRel = memberReliabilityTier(w, gig.ownerId);
  if (workerRel === "RelCoolOff" || workerRel === "RelSuspended" || posterRel === "RelCoolOff" || posterRel === "RelSuspended") {
    return 0;
  }
  const completed = Math.max(0, worker.completedGigs);
  const onTimeRate = Math.max(0, Math.min(1, (worker.onTimePct ?? 100) / 100));
  const bayesianTrack = Math.round(150 * ((completed * onTimeRate + 2 * 0.85) / (completed + 2)));
  const relScore =
    workerRel === "RelConfirmRequired" || posterRel === "RelConfirmRequired"
      ? 0
      : Math.max(0, Math.min(150, bayesianTrack));

  return Math.max(0, Math.min(920, Math.round(rateScore + timingScore + relScore)));
}

export function gigPackValue(w: World, a: MatchProfile, b: MatchProfile): number {
  const base = gigBasePackValue(w, a, b);
  if (!w.input.entityTags) return clampValue(base);
  const tagsA = gigStructuredTagsFor(w, a.memberId);
  const tagsB = gigStructuredTagsFor(w, b.memberId);
  if (tagsA.length === 0 || tagsB.length === 0) return clampValue(base);
  const aff = directedTagAffinityPm(tagsA, tagsB, gigIdfTableOf(w), "Gig");
  return clampValue(base + boundedTagDeltaPm(aff, "Gig"));
}

export function gigPackBound(w: World, a: MatchProfile, b: MatchProfile): number {
  const base = gigBasePackValue(w, a, b);
  const bothStructured = (a.packClass !== undefined && b.packClass !== undefined)
    ? ((a.packClass & 1) !== 0 && (b.packClass & 1) !== 0)
    : (gigStructuredTagsFor(w, a.memberId).length > 0 && gigStructuredTagsFor(w, b.memberId).length > 0);
  return clampValue(base + (bothStructured ? 80 : 0));
}

export function gigSlateCap(w: World, g: GigProfile, reservedFor?: (id: MemberId) => number): number {
  const remaining = g.seatCap ?? g.slots;
  const maxProbes = Math.min(remaining * 3, 6);
  const reserved = reservedFor?.(g.id) ?? 0;
  const sent = w.get(g.id)?.recentProactive ?? 0;
  return Math.max(0, maxProbes - sent - reserved);
}

export function gigAllows(w: World, c: Candidate, timesSelectedInRun: (id: MemberId) => number): boolean {
  const s = gigSides(w, c.participants);
  if (s) {
    const workerMi = w.get(s.worker.id);
    if (!workerMi || workerMi.recentProactive + timesSelectedInRun(s.worker.id) >= laneLimits("Gig").weeklyCapacity) return false;
    return gigSlateCap(w, s.gig, timesSelectedInRun) > 0;
  }
  const ps = plantedGigSides(w, c.participants);
  if (!ps) return false;
  const cap = laneLimits("Gig").weeklyCapacity;
  return c.participants.every(id => (w.get(id)?.recentProactive ?? Infinity) + timesSelectedInRun(id) < cap);
}

function gigIntro(w: World, generator: string, own: MatchProfile, other: MatchProfile, value: number): Candidate[] {
  const s = gigSides(w, [own.memberId, other.memberId]);
  if (s) {
    const { worker, gig } = s;
    const window = gig.windowStart !== undefined && gig.windowEnd !== undefined
      ? { start: gig.windowStart, end: gig.windowEnd }
      : undefined;
    return [pairCandidate(w, own, other, value, {
      kind: "intro",
      generator,
      category: "professional",
      roles: { [worker.id]: "seeker", [gig.id]: "provider" },
      format: "one_to_one",
      objective: `Gig intro: ${gig.title}`,
      anchor: { type: "intent", id: gig.intentId ?? gig.id, label: gig.title },
      ...(window ? { fixedWindow: window } : {}),
      evidence: { [worker.id]: [], [gig.id]: gig.shareFacetIds.slice(0, 3) },
      channels: new Set(["tag"]),
    })];
  }
  const ps = plantedGigSides(w, [own.memberId, other.memberId]);
  if (!ps) return [];
  const { offering, seeking } = ps;
  return [pairCandidate(w, own, other, value, {
    kind: "intro",
    generator,
    category: "professional",
    roles: { [seeking.id]: "seeker", [offering.id]: "provider" },
    format: "one_to_one",
    objective: `Gig intro: ${offering.objective}`,
    anchor: { type: "intent", id: offering.intentId ?? offering.id, label: offering.objective },
    evidence: { [seeking.id]: [], [offering.id]: [] },
    channels: new Set(["tag"]),
  })];
}

function fromGigSearch(name: string, side: MatchProfile["side"]): GeneratorSpec {
  return {
    name,
    run(ctx) {
      return ctx.w.match.profiles
        .filter(p => p.lane === "Gig" && p.side === side)
        .flatMap(p => searchFor(ctx, p).kept.flatMap(k => gigIntro(ctx.w, name, p, k.profile, k.value)));
    },
  };
}

export const GIG_GENERATORS: readonly GeneratorSpec[] = [
  fromGigSearch("worker_to_gigs", "Seeking"),
  fromGigSearch("gig_to_workers", "Offering"),
];
