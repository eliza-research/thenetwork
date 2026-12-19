// Read a love snapshot back into a typed love profile per member: the reader the love AppPack can
// use (or copy). It reads ONLY the snapshot, so anything it returns is agent-visible.
import { canBeMatched, type Facet, type MemberId } from "@thenetwork/core";
import { distanceBucket, zipInfo, zipMiles, CITY_ANCHOR_ZIP, type DistanceBucket, type LoveCity } from "./geo.ts";
import { SLOTS, TASTE_DIMS, type LoveActivity, type Dealbreaker, type Goal, type LocationScope, type MatchGender, type Slot } from "./persona.ts";
import type { LoveSnapshot } from "./snapshot.ts";
import { mutuallyOpen, type LoveStatement } from "@thenetwork/core/rules/mutualOpenness";
import { loveFactsOf, loveStatementOf } from "@thenetwork/engine/src/packs/love/profile.ts";

export interface VisibleProfile {
  id: MemberId; name: string; age: number; matchable: boolean; paused: boolean;
  homeZip: string; homeCity: LoveCity;
  matchGender?: MatchGender; seeks: MatchGender[];
  love: LoveStatement;
  /** Undefined when the agent has not asked yet (minimal tier). */
  ageRange?: [number, number]; scope?: LocationScope; maxMiles?: number; goal?: Goal;
  values: Record<string, string>; dealbreakers: Dealbreaker[];
  interests: string[]; shareableInterests: string[]; activities: LoveActivity[]; usuallyFree: Slot[];
  wantsTraits?: number[]; selfTraits?: number[];
  safetySignals: string[];
  /** Temporary presence this week (announced trips). */
  visiting: LoveCity[];
}

/** Defaults a matcher may assume for a field the agent has not learned yet (documented in the doc). */
export const UNKNOWN_DEFAULTS = { ageSpread: 7, maxMiles: 25 };

type ProbeProfile = Pick<VisibleProfile, "interests" | "shareableInterests">;

export function probeFacts(first: ProbeProfile, partner: ProbeProfile) {
  const about = (other: ProbeProfile, recipient: ProbeProfile) =>
    other.shareableInterests.find(t => recipient.interests.includes(t)) ?? other.shareableInterests[0];
  const sharedFact = about(partner, first), partnerFact = about(first, partner);
  return { ...(sharedFact ? { sharedFact } : {}), ...(partnerFact ? { partnerFact } : {}) };
}

const num = (t: string) => Number(t.slice(t.indexOf("=") + 1));

/** `romance:age:<lo>-<hi>` only counts when it is exactly that shape with lo <= hi. */
const parseAgeRange = (age: string | undefined): [number, number] | undefined => {
  const m = age ? /^(\d+)-(\d+)$/.exec(age) : null;
  if (!m) return undefined;
  const lo = Number(m[1]), hi = Number(m[2]);
  return lo <= hi ? [lo, hi] : undefined;
};

export function visibleProfiles(s: LoveSnapshot): Map<MemberId, VisibleProfile> {
  const byMember = new Map<MemberId, Facet[]>();
  for (const f of s.facets) { const l = byMember.get(f.memberId) ?? []; l.push(f); byMember.set(f.memberId, l); }
  const out = new Map<MemberId, VisibleProfile>();
  for (const m of s.members) {
    const tags = (byMember.get(m.id) ?? []).flatMap(f => f.tags.map(t => ({ t, f })));
    const has = (prefix: string) => tags.filter(x => x.t.startsWith(prefix)).map(x => x.t.slice(prefix.length));
    const zip = has("love:zip:")[0] ?? "";
    const age = has("romance:age:")[0];
    const sc = has("love:scope:")[0];
    const scope: LocationScope | undefined = !sc ? undefined : sc === "city" ? { mode: "city" }
      : sc.startsWith("radius:") ? { mode: "radius", zip, miles: Number(sc.slice(7)) }
      : { mode: "multi_city", cities: sc.slice(6).split(",") as LoveCity[] };
    const values: Record<string, string> = {};
    for (const k of ["smoking", "drinking", "has_kids", "wants_kids", "religion", "religion_importance", "politics"]) {
      const v = has(`love:${k}:`)[0];
      if (v !== undefined) values[k] = v;
    }
    const wants = has("love:wants:"), self = has("love:self:");
    const interestFacets = (byMember.get(m.id) ?? []).filter(f => f.kind === "interest");
    out.set(m.id, {
      id: m.id, name: m.name, age: m.age, matchable: canBeMatched(m.age) && m.prefs.romanceOptIn, paused: m.state === "paused",
      homeZip: zip, homeCity: (zipInfo.get(zip)?.city ?? m.homeCity) as LoveCity,
      matchGender: has("romance:is:")[0] as MatchGender | undefined, seeks: has("romance:seeks:") as MatchGender[],
      love: loveStatementOf(loveFactsOf(tags.map(x => x.t))),
      ageRange: parseAgeRange(age),
      scope, maxMiles: has("love:max_miles:")[0] ? Number(has("love:max_miles:")[0]) : undefined,
      goal: has("love:goal:")[0] as Goal | undefined, values,
      dealbreakers: has("love:dealbreaker:") as Dealbreaker[],
      interests: interestFacets.map(f => f.tags[0]!), shareableInterests: interestFacets.filter(f => f.scope === "shareable").map(f => f.tags[0]!),
      activities: has("love:activity:") as LoveActivity[], usuallyFree: has("love:free:") as Slot[],
      wantsTraits: wants.length === TASTE_DIMS.length ? wants.map(num) : undefined,
      selfTraits: self.length === TASTE_DIMS.length ? self.map(num) : undefined,
      safetySignals: tags.filter(x => x.t.startsWith("safety:")).map(x => x.t),
      visiting: s.presence.filter(p => p.memberId === m.id && p.type === "temporary" && (p.from ?? 0) <= s.now && s.now < (p.to ?? Infinity)).map(p => p.city as unknown as LoveCity),
    });
  }
  return out;
}

/** Cities a member dates in, as visible (a known multi-city scope, else the home city, plus a trip this week). */
export function visibleCities(v: VisibleProfile): LoveCity[] {
  const base = v.scope?.mode === "multi_city" ? v.scope.cities : [v.homeCity];
  return Array.from(new Set([...base, ...v.visiting]));
}
const zipFor = (v: VisibleProfile, c: LoveCity) => (v.homeCity === c ? v.homeZip : CITY_ANCHOR_ZIP[c]);
const limitOf = (v: VisibleProfile) => (v.scope?.mode === "radius" ? v.scope.miles : v.maxMiles ?? UNKNOWN_DEFAULTS.maxMiles);
const rangeOf = (v: VisibleProfile): [number, number] => v.ageRange ?? [Math.max(18, v.age - UNKNOWN_DEFAULTS.ageSpread), v.age + UNKNOWN_DEFAULTS.ageSpread];

/**
 * Visible mutual filter: both matchable adults (claimed age), not paused, each in the other's
 * stated gender preferences and age range (UNKNOWN_DEFAULTS when not yet asked), and a city both
 * date in with each other inside both distance limits. Returns the cities where they could meet.
 */
export function visibleMutualCities(a: VisibleProfile, b: VisibleProfile): LoveCity[] {
  if (a.id === b.id || !a.matchable || !b.matchable || a.paused || b.paused) return [];
  if (!a.matchGender || !b.matchGender || !mutuallyOpen(a.love, b.love)) return [];
  const [alo, ahi] = rangeOf(a), [blo, bhi] = rangeOf(b);
  if (b.age < alo || b.age > ahi || a.age < blo || a.age > bhi) return [];
  const out: LoveCity[] = [];
  for (const c of visibleCities(a)) {
    if (!visibleCities(b).includes(c)) continue;
    const d = zipMiles(zipFor(a, c), zipFor(b, c));
    if (d <= limitOf(a) && d <= limitOf(b)) out.push(c);
  }
  return out;
}

/** The only distance shown to members. */
export function shownDistance(a: VisibleProfile, b: VisibleProfile, city: LoveCity): DistanceBucket {
  return distanceBucket(zipMiles(zipFor(a, city), zipFor(b, city)));
}

/** Stated dealbreaker hit, from visible values only (unknown values never count as a hit). */
export function visibleDealbreakerHit(a: VisibleProfile, b: VisibleProfile): boolean {
  const v = b.values;
  return a.dealbreakers.some(d =>
    (d === "smoker" && v.smoking === "regular") || (d === "heavy_drinker" && v.drinking === "regular") ||
    (d === "has_kids" && v.has_kids === "yes") || (d === "wants_kids" && v.wants_kids === "yes") ||
    (d === "no_kids_ever" && v.wants_kids === "no") || (d === "religious" && Number(v.religion_importance) >= 2) ||
    (d === "nonreligious" && v.religion_importance === "0") || (d === "right_politics" && v.politics === "right") ||
    (d === "left_politics" && v.politics === "left"));
}

export const slotIndex = (s: Slot) => SLOTS.indexOf(s);
