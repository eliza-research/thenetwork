import type { CandidateRule, MemberRule, PairRule } from "../../pack.ts";
import { NETWORK_MEMBER_RULES, NETWORK_PAIR_RULES } from "../network/rules.ts";
import { friendsMutuallyOpen } from "../../../../core/src/generated/mutualOpenness.ts";
import { friendsVerifyPasses, teenFriendMaxAge } from "../../../../core/src/generated/friendIntroAge.ts";
import { isMinor } from "../../filters.ts";
import { transitMinutesInCity, type Neighborhood } from "./geo.ts";
import { friendsInfo } from "./info.ts";
import type { World } from "../../world.ts";
import type { MemberId } from "@thenetwork/core";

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
    // A completed record names every booked seat, not who came: each attendee's
    // feedback writes one such record, and a member who said they did not come
    // writes a sibling no_show record for the same opportunity. group_first
    // credits attending a group, so a member any record for that opportunity
    // marks absent (noShowBy or declinedBy) earns no credit from it. A legacy
    // no_show feedback record may carry no noShowBy mark (restore only adds
    // one for dating records), so its :fb: author suffix names the absent
    // member too.
    const absent = new Map<string, Set<MemberId>>();
    const keyOf = (r: World["interactions"][number]) => r.opportunityId ?? r.id.split(":fb:")[0]!;
    for (const r of w.interactions) {
      const marks = [...(r.noShowBy ?? []), ...(r.declinedBy ?? [])];
      if (r.outcome === "no_show") {
        const marker = r.id.lastIndexOf(":fb:");
        const author = marker >= 0 ? r.id.slice(marker + 4) : "";
        if (author && r.participants.includes(author) && !marks.includes(author)) marks.push(author);
      }
      if (!marks.length) continue;
      const k = keyOf(r);
      let gone = absent.get(k);
      if (!gone) absent.set(k, gone = new Set());
      for (const m of marks) gone.add(m);
    }
    for (const r of w.interactions) {
      if (r.outcome !== "completed" || r.participants.length < 3 || r.at > w.now) continue;
      const gone = absent.get(keyOf(r));
      for (const p of r.participants) if (!gone?.has(p)) s.add(p);
    }
    groupVeterans.set(w, s);
  }
  return s.has(id);
}

export function friendsSeatVerified(w: World, id: MemberId, withMinor: boolean): boolean {
  return friendsVerifyPasses(withMinor && w.teenIntros, w.get(id)?.m.teenReady === true, friendsInfo(w).get(id)?.verified === true);
}

export function friendsRosterVerified(w: World, roster: readonly MemberId[]): boolean {
  const withMinor = roster.some(id => isMinor(w, id));
  return roster.every(id => friendsSeatVerified(w, id, withMinor));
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
    const info = friendsInfo(w);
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
        if (friendsSeatVerified(w, id, false)) bumpHood(adultCounts, adultByCity, city, fi.home);
      } else if (w.teenIntros && friendsSeatVerified(w, id, true)) {
        bumpHood(teenCounts, teenByCity, city, fi.home);
      }
      if (w.teenIntros && !isMinor(w, id) && mi.m.age <= teenFriendMaxAge && mi.m.teenReady === true && friendsSeatVerified(w, id, true)) {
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

export function friendsZoneDensity(w: World, id: MemberId): number {
  const fi = friendsInfo(w).get(id);
  const mi = w.get(id);
  if (!fi?.home || !mi) return 0;
  const key = `${fi.city ?? mi.m.homeCity}|${fi.home.id}`;
  const cache = zoneDensityOf(w);
  return isMinor(w, id) ? (cache.teenByHood.get(key) ?? 0) : (cache.adultByHood.get(key) ?? 0);
}

export function isSparseFriendsZone(w: World, id: MemberId): boolean {
  const fi = friendsInfo(w).get(id);
  if (!fi?.home) return false;
  return friendsZoneDensity(w, id) < SPARSE_ZONE_THRESHOLD;
}

function isSparseFriendsCity(w: World, id: MemberId): boolean {
  const fi = friendsInfo(w).get(id);
  const mi = w.get(id);
  if (!fi?.home || !mi) return false;
  const cityKey = fi.city ?? mi.m.homeCity ?? "nyc";
  const cache = zoneDensityOf(w);
  const count = isMinor(w, id) ? (cache.teenByCity.get(cityKey) ?? 0) : (cache.adultByCity.get(cityKey) ?? 0);
  return count < SPARSE_CITY_THRESHOLD;
}

let memberRules: readonly MemberRule[] | undefined;
export const friendsMemberRules = (): readonly MemberRule[] => (memberRules ??= Object.freeze([
  { id: "romance_excluded", check: (_w, _id, _mi, c) => (c.category === "romance" ? "romance_excluded" : null) },
  net("category_opt_out"),
  { id: "unverified", check: (w, id) => (friendsSeatVerified(w, id, true) ? null : "unverified") },
  { id: "safety_review", check: (w, id) => (friendsInfo(w).get(id)?.safetyCue ? "safety_review" : null) },
  net("only_when_asked"),
  net("reliability_holdout"),
  net("quality_quarantine"),
  net("vampire_quarantine"),
  { id: "group_first", check: (w, id, _mi, c) => (c.format === "one_to_one" && !attendedGroup(w, id) && !(isSparseFriendsZone(w, id) && isSparseFriendsCity(w, id)) ? "group_first" : null) },
].map(rule => Object.freeze(rule))));

let pairRules: readonly PairRule[] | undefined;
export const friendsPairRules = (): readonly PairRule[] => (pairRules ??= Object.freeze([
  { id: "romance_excluded", check: (_w, _a, _b, lane) => (lane === "romance" ? "romance_excluded" : null) },
  netPair("negative_feedback_cooldown"),
  netPair("unknown_member"),
  netPair("dealbreaker"),
  { id: "friend_openness", check: (w, a, b) => {
    const info = friendsInfo(w), fa = info.get(a)?.friend, fb = info.get(b)?.friend;
    return fa && fb && friendsMutuallyOpen(fa, fb) ? null : "friend_openness";
  } },
].map(rule => Object.freeze(rule))));

export const FRIENDS_CANDIDATE_PRE_RULES: readonly CandidateRule[] = [
  { id: "romance_excluded", check: (_w, c) => (c.category === "romance" ? "romance_excluded" : null) },
  {
    id: "group_size", check: (_w, c) => {
      if (c.kind === "group" && (c.participants.length < 3 || c.participants.length > 6)) return "group_size";
      if ((c.kind === "intro" || c.kind === "second_encounter") && c.participants.length !== 2) return "group_size";
      return null;
    },
  },
];
export const FRIENDS_CANDIDATE_POST_RULES: readonly CandidateRule[] = [
  { id: "unverified", check: (w, c) => friendsRosterVerified(w, c.participants) ? null : "unverified" },
];
for (const rule of [...FRIENDS_CANDIDATE_PRE_RULES, ...FRIENDS_CANDIDATE_POST_RULES]) Object.freeze(rule);
Object.freeze(FRIENDS_CANDIDATE_PRE_RULES);
Object.freeze(FRIENDS_CANDIDATE_POST_RULES);
export const friendshipSeatVerified = friendsSeatVerified;
export const friendshipRosterVerified = friendsRosterVerified;
export const friendshipMemberRules = friendsMemberRules;
export const friendshipPairRules = friendsPairRules;
export const FRIENDSHIP_CANDIDATE_PRE_RULES = FRIENDS_CANDIDATE_PRE_RULES;
export const FRIENDSHIP_CANDIDATE_POST_RULES = FRIENDS_CANDIDATE_POST_RULES;
