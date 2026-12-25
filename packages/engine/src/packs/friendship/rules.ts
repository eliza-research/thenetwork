import type { CandidateRule, MemberRule, PairRule } from "../../pack.ts";
import { NETWORK_MEMBER_RULES, NETWORK_PAIR_RULES } from "../network/rules.ts";
import { friendshipMutuallyOpen } from "../../../../core/src/generated/mutualOpenness.ts";
import { friendshipVerifyPasses, teenFriendMaxAge } from "../../../../core/src/generated/friendIntroAge.ts";
import { isMinor } from "../../filters.ts";
import { attendance } from "../../match/circles.ts";
import { transitMinutesInCity, type Neighborhood } from "./geo.ts";
import { friendshipInfo } from "./info.ts";
import type { World } from "../../world.ts";
import { ageSideOf, type MemberId } from "@thenetwork/core";

const net = (id: string) => {
  const r = NETWORK_MEMBER_RULES.find(x => x.id === id);
  if (!r) throw new Error(`network member rule ${id} missing`);
  return r;
};
const netPair = (id: string) => {
  const r = NETWORK_PAIR_RULES.find(x => x.id === id);
  if (!r) throw new Error(`network pair rule ${id} missing`);
  return r;
};

const groupVeterans = new WeakMap<World, Set<MemberId>>();
export function attendedGroup(w: World, id: MemberId): boolean {
  let s = groupVeterans.get(w);
  if (!s) {
    s = new Set();
    const attended = attendance(w);
    for (const r of w.interactions) {
      if (r.outcome !== "completed" || r.participants.length < 3 || r.at > w.now) continue;
      for (const p of attended(r)) s.add(p);
    }
    groupVeterans.set(w, s);
  }
  return s.has(id);
}

export function friendshipSeatVerified(w: World, id: MemberId, withMinor: boolean): boolean {
  const member = w.get(id)?.m;
  if (!member || (withMinor && !w.teenIntros)) return false;
  return friendshipVerifyPasses(withMinor, ageSideOf(member).ready, friendshipInfo(w).get(id)?.verified === true,
    member.ageCheckFailed === true, member.ageCheckPassed === true);
}

export function friendshipRosterVerified(w: World, roster: readonly MemberId[]): boolean {
  if (!Array.isArray(roster) || roster.length === 0) return false;
  let withMinor = false;
  for (let i = 0; i < roster.length; i++) {
    if (!Object.hasOwn(roster, i)) return false;
    const id = roster[i];
    if (typeof id !== "string" || id.length === 0) return false;
    if (isMinor(w, id)) withMinor = true;
  }
  for (let i = 0; i < roster.length; i++) {
    if (!friendshipSeatVerified(w, roster[i]!, withMinor)) return false;
  }
  return true;
}

export const SPARSE_ZONE_THRESHOLD = 6;
const SPARSE_ZONE_RADIUS_MIN = 35;
const SPARSE_CITY_THRESHOLD = 24;

interface ZoneDensityCache {
  readonly adultByHood: Map<string, number>;
  readonly teenByHood: Map<string, number>;
  readonly adultByCity: Map<string, number>;
  readonly teenByCity: Map<string, number>;
}

const zoneDensityCache = new WeakMap<World, ZoneDensityCache>();

function zoneDensityOf(w: World): ZoneDensityCache {
  let cached = zoneDensityCache.get(w);
  if (!cached) {
    const adultCounts = new Map<string, { city: Neighborhood["city"]; hood: Neighborhood; count: number }>();
    const teenCounts = new Map<string, { city: Neighborhood["city"]; hood: Neighborhood; count: number }>();
    const adultByCity = new Map<string, number>();
    const teenByCity = new Map<string, number>();
    const info = friendshipInfo(w);
    const bumpHood = (
      map: Map<string, { city: Neighborhood["city"]; hood: Neighborhood; count: number }>,
      cityMap: Map<string, number>,
      city: Neighborhood["city"],
      hood: Neighborhood,
    ) => {
      const cityKey = city ?? "nyc";
      const k = `${cityKey}|${hood.id}`;
      const cur = map.get(k);
      if (cur) cur.count++;
      else map.set(k, { city, hood, count: 1 });
      cityMap.set(cityKey, (cityMap.get(cityKey) ?? 0) + 1);
    };
    for (const id of w.ids) {
      const mi = w.get(id);
      if (!mi || mi.m.state === "paused" || w.holds.has(id)) continue;
      const fi = info.get(id);
      if (!fi?.home || fi.safetyCue) continue;
      const city = fi.city ?? mi.m.homeCity;
      if (!isMinor(w, id)) {
        if (friendshipSeatVerified(w, id, false)) bumpHood(adultCounts, adultByCity, city, fi.home);
      } else if (w.teenIntros && friendshipSeatVerified(w, id, true)) {
        bumpHood(teenCounts, teenByCity, city, fi.home);
      }
      if (w.teenIntros && !isMinor(w, id) && mi.m.age <= teenFriendMaxAge && ageSideOf(mi.m).ready && friendshipSeatVerified(w, id, true)) {
        bumpHood(teenCounts, teenByCity, city, fi.home);
      }
    }
    const aggregate = (src: Map<string, { city: Neighborhood["city"]; hood: Neighborhood; count: number }>): Map<string, number> => {
      const out = new Map<string, number>();
      const entries = [...src.entries()];
      for (const [kA, a] of entries) {
        let total = 0;
        const cityA = a.city ?? "nyc";
        for (const [, b] of entries) {
          if ((b.city ?? "nyc") !== cityA) continue;
          if (a.hood.zone === b.hood.zone || transitMinutesInCity(cityA, a.hood, b.hood) <= SPARSE_ZONE_RADIUS_MIN) {
            total += b.count;
          }
        }
        out.set(kA, total);
      }
      return out;
    };
    cached = {
      adultByHood: aggregate(adultCounts),
      teenByHood: aggregate(teenCounts),
      adultByCity,
      teenByCity,
    };
    zoneDensityCache.set(w, cached);
  }
  return cached;
}

export function friendshipZoneDensity(w: World, id: MemberId): number {
  const fi = friendshipInfo(w).get(id);
  const mi = w.get(id);
  if (!fi?.home || !mi) return 0;
  const key = `${fi.city ?? mi.m.homeCity ?? "nyc"}|${fi.home.id}`;
  const cache = zoneDensityOf(w);
  return isMinor(w, id) ? (cache.teenByHood.get(key) ?? 0) : (cache.adultByHood.get(key) ?? 0);
}

export function isSparseFriendshipZone(w: World, id: MemberId): boolean {
  const fi = friendshipInfo(w).get(id);
  if (!fi?.home) return false;
  return friendshipZoneDensity(w, id) < SPARSE_ZONE_THRESHOLD;
}

function isSparseFriendshipCity(w: World, id: MemberId): boolean {
  const fi = friendshipInfo(w).get(id);
  const mi = w.get(id);
  if (!fi?.home || !mi) return false;
  const cityKey = fi.city ?? mi.m.homeCity ?? "nyc";
  const cache = zoneDensityOf(w);
  const count = isMinor(w, id) ? (cache.teenByCity.get(cityKey) ?? 0) : (cache.adultByCity.get(cityKey) ?? 0);
  return count < SPARSE_CITY_THRESHOLD;
}

function freezeList<T extends object>(items: readonly T[]): readonly T[] {
  for (const item of items) Object.freeze(item);
  return Object.freeze(items);
}

let memberRules: readonly MemberRule[] | undefined;
export const friendshipMemberRules = (): readonly MemberRule[] => (memberRules ??= freezeList<MemberRule>([
  { id: "romance_excluded", check: (_w, _id, _mi, c) => (c.category === "romance" ? "romance_excluded" : null) },
  net("category_opt_out"),
  { id: "unverified", check: (w, id) => ((!isMinor(w, id) && friendshipSeatVerified(w, id, false)) || friendshipSeatVerified(w, id, true) ? null : "unverified") },
  { id: "safety_review", check: (w, id) => (friendshipInfo(w).get(id)?.safetyCue ? "safety_review" : null) },
  net("only_when_asked"),
  net("reliability_holdout"),
  net("quality_quarantine"),
  net("vampire_quarantine"),
  { id: "group_first", check: (w, id, _mi, c) => (c.format === "one_to_one" && !attendedGroup(w, id) && !(isSparseFriendshipZone(w, id) && isSparseFriendshipCity(w, id)) ? "group_first" : null) },
]));

let pairRules: readonly PairRule[] | undefined;
export const friendshipPairRules = (): readonly PairRule[] => (pairRules ??= freezeList<PairRule>([
  { id: "romance_excluded", check: (_w, _a, _b, lane) => (lane === "romance" ? "romance_excluded" : null) },
  netPair("negative_feedback_cooldown"),
  netPair("unknown_member"),
  netPair("dealbreaker"),
  { id: "friend_openness", check: (w, a, b) => {
    const info = friendshipInfo(w), fa = info.get(a)?.friend, fb = info.get(b)?.friend;
    return fa && fb && friendshipMutuallyOpen(fa, fb) ? null : "friend_openness";
  } },
]));

export const FRIENDSHIP_CANDIDATE_PRE_RULES: readonly CandidateRule[] = freezeList<CandidateRule>([
  { id: "romance_excluded", check: (_w, c) => (c.category === "romance" ? "romance_excluded" : null) },
  {
    id: "group_size", check: (_w, c) => {
      if (c.kind === "group" && (c.participants.length < 3 || c.participants.length > 6)) return "group_size";
      if ((c.kind === "intro" || c.kind === "second_encounter") && c.participants.length !== 2) return "group_size";
      return null;
    },
  },
]);
export const FRIENDSHIP_CANDIDATE_POST_RULES: readonly CandidateRule[] = freezeList<CandidateRule>([
  { id: "unverified", check: (w, c) => friendshipRosterVerified(w, c.participants) ? null : "unverified" },
]);
