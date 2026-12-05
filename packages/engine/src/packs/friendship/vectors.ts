import { boundedTagDeltaPm, directedTagAffinityPm, projectLegacySlug, TAG_DELTA_CAP_BY_LANE, tagComplementPostings, type City, type MemberId } from "@thenetwork/core";
import { laneLimits, laneWeights } from "../../../../core/src/generated/matchLane.ts";
import { friendAdmits, friendOpennessUnanswered, type FriendStatement, type StatedGender } from "../../../../core/src/generated/mutualOpenness.ts";
import { standingMiddle } from "../../../../core/src/generated/memberStanding.ts";
import { directedUtility, pairValueScale } from "../../../../core/src/generated/pairValue.ts";
import { isMinor, memberReason } from "../../filters.ts";
import { discretionGateOk, humanVectorOf, memberMayHavePositiveVectorBonus, spendTierCompatible, spendTierRank, type HumanVector } from "../../humanVector.ts";
import { intersectCount } from "../../match/pair.ts";
import { memberStructuredTags, tagIdfTableFor, type EntitySegment, type MatchEntity, type MatchProfile, type PackVectors } from "../../match/profile.ts";
import type { World } from "../../world.ts";
import { ACTIVITIES } from "../network/activities.ts";
import { cityNeighborhoods, FRIENDS_CITY, FRIENDS_EXCLUDED_ACTIVITIES, transitMinutesInCity, withinTransitTolerance, type Neighborhood } from "./geo.ts";
import { friendsInfo } from "./info.ts";

export const FRIENDSHIP_ACTIVITY_TAGS: ReadonlySet<string> = new Set(ACTIVITIES.filter(a => !FRIENDS_EXCLUDED_ACTIVITIES.has(a.id)).flatMap(a => a.tags));
export const FRIENDS_ACTIVITY_TAGS = FRIENDSHIP_ACTIVITY_TAGS;

const SEEK_KINDS = new Set(["desire", "goal"]);
const OFFER_KINDS = new Set(["skill", "offer", "resource"]);
const ENERGY: ReadonlyMap<string, number> = new Map([["low", 0], ["mid", 1], ["high", 2]]);
const MIDDLE_ENERGY = 1;
const KM_PER_DEGREE_NORTH = 111;
const KM_PER_DEGREE_EAST = 84;

function popcount21(x: number): number {
  let v = x & 0x1fffff;
  let c = 0;
  while (v) {
    v &= v - 1;
    c++;
  }
  return c;
}

const slotMasksByWorld = new WeakMap<World, Map<MemberId, number>>();

const WEEKEND_BITMASK = (7 << 0) | (7 << 18);

function slotMaskMap(w: World): Map<MemberId, number> {
  let map = slotMasksByWorld.get(w);
  if (!map) {
    map = new Map();
    for (const [id, info] of friendsInfo(w)) {
      let mask = 0;
      for (const s of info.standing) {
        const am = s.startHour < 12;
        const pm = s.startHour >= 12 && s.startHour < 17;
        const eve = s.startHour >= 17;
        for (const d of s.byDay) {
          if (d < 0 || d > 6) continue;
          if (am) mask |= 1 << (d * 3);
          if (pm) mask |= 1 << (d * 3 + 1);
          if (eve) mask |= 1 << (d * 3 + 2);
        }
      }
      map.set(id, mask);
    }
    slotMasksByWorld.set(w, map);
  }
  return map;
}

function slotMaskCadenceTrait(mask: number): number {
  const total = popcount21(mask);
  if (total === 0) return 500;
  return Math.floor((pairValueScale * popcount21(mask & WEEKEND_BITMASK)) / total);
}

export function weeklySlotBitmask(w: World, id: MemberId): number {
  return slotMaskMap(w).get(id) ?? 0;
}

export function weeklySlotJaccardPm(maskA: number, maskB: number): number {
  const a = maskA & 0x1fffff;
  const b = maskB & 0x1fffff;
  if (a === 0 || b === 0) return 500;
  const union = popcount21(a | b);
  if (union === 0) return 500;
  return Math.floor((pairValueScale * popcount21(a & b)) / union);
}

const homeOf = (w: World, id: MemberId) => friendsInfo(w).get(id)?.home;

const TOLERANCE_CLASSES = [10, 15, 20, 30, 40, 60, 90, 120] as const;
const toleranceClass = (tolerance: number): number => {
  const k = TOLERANCE_CLASSES.findIndex(bound => tolerance <= bound);
  return k < 0 ? TOLERANCE_CLASSES.length : k;
};
const classBound = (k: number): number => TOLERANCE_CLASSES[k] ?? Infinity;
const homeSegment = (home: Neighborhood, k: number, gender: StatedGender): string => `${home.id}|${k}|${gender}`;
const FRIEND_GENDERS: readonly StatedGender[] = ["GenderWoman", "GenderMan", "GenderNonbinary", "GenderUnstated"];
const reachableByRun = new WeakMap<World, Map<string, EntitySegment>>();

function friendsSegment(w: World, city: City, home: Neighborhood, tolerance: number, friend: FriendStatement): EntitySegment {
  let reachable = reachableByRun.get(w);
  if (!reachable) { reachable = new Map(); reachableByRun.set(w, reachable); }
  const key = `${city}|${home.id}|${tolerance}|${friend.friendGender}|${friend.friendOpenness}`;
  const known = reachable.get(key);
  if (known) return known;
  const genders = FRIEND_GENDERS.filter(g => friendAdmits(friend, { friendGender: g, friendOpenness: friendOpennessUnanswered }));
  const partners = new Set<string>();
  for (const other of cityNeighborhoods(city)) {
    const minutes = transitMinutesInCity(city, home, other);
    for (let k = 0; k <= TOLERANCE_CLASSES.length; k++) {
      if (withinTransitTolerance(minutes, tolerance, classBound(k))) for (const g of genders) partners.add(homeSegment(other, k, g));
    }
  }
  const segment = { own: homeSegment(home, toleranceClass(tolerance), friend.friendGender), partners: [...partners].sort() };
  reachable.set(key, segment);
  return segment;
}

function lifeStageKey(w: World, id: MemberId, v: HumanVector): string | undefined {
  if (v.explicitSignals.lifeStage) return v.horizontal.lifeStage;
  return friendsInfo(w).get(id)?.lifeStage?.trim().toLowerCase() || undefined;
}

function baseFriendUtility(w: World, a: MatchProfile, b: MatchProfile): number {
  const ta = a.traits, tb = b.traits;
  const d0 = Math.abs(ta[0]! - tb[0]!) * 50;
  const d1 = Math.abs(ta[1]! - tb[1]!) * 50;
  const d3 = Math.abs(ta[3]! - tb[3]!) * 250;
  const c0 = d0 < pairValueScale ? pairValueScale - d0 : 0;
  const c1 = d1 < pairValueScale ? pairValueScale - d1 : 0;
  const masks = slotMaskMap(w);
  const c2 = weeklySlotJaccardPm(masks.get(a.memberId) ?? 0, masks.get(b.memberId) ?? 0);
  const c3 = d3 < pairValueScale ? pairValueScale - d3 : 0;
  const closeness = (c0 + c1 + c2 + c3) >> 2;
  const comp = a.seeks.length > 0 ? Math.floor((pairValueScale * intersectCount(a.seeks, b.offers)) / a.seeks.length) : 0;
  const aff = a.interests.length > 0 ? Math.floor((pairValueScale * intersectCount(a.interests, b.interests)) / a.interests.length) : 0;
  return Math.floor((comp + 6 * aff + 2 * closeness) / 9);
}

function friendsTagBonus(w: World, a: MatchProfile, b: MatchProfile): number {
  const tagsA = memberStructuredTags(w, a.memberId, "Friend");
  if (tagsA.length === 0) return 0;
  const tagsB = memberStructuredTags(w, b.memberId, "Friend");
  if (tagsB.length === 0) return 0;
  const aff = directedTagAffinityPm(tagsA, tagsB, tagIdfTableFor(w, "Friend"), "Friend");
  return boundedTagDeltaPm(aff, "Friend");
}

const warmNeighborsCache = new WeakMap<World, Map<MemberId, ReadonlySet<MemberId>>>();

function warmNeighborsOf(w: World): Map<MemberId, ReadonlySet<MemberId>> {
  let cached = warmNeighborsCache.get(w);
  if (cached) return cached;
  const mutable = new Map<MemberId, Set<MemberId>>();
  const add = (x: MemberId, y: MemberId) => {
    if (x === y) return;
    let s = mutable.get(x);
    if (!s) { s = new Set(); mutable.set(x, s); }
    s.add(y);
  };
  for (const e of w.input.edges ?? []) {
    if (
      e.type !== "vouched_for" && e.type !== "knows" && e.type !== "met"
      && e.type !== "enjoyed" && e.type !== "would_interact_again" && e.type !== "invited_by"
    ) continue;
    const from = w.canonical(e.from);
    const to = w.canonical(e.to);
    if (!w.get(from) || !w.get(to)) continue;
    add(from, to);
    add(to, from);
  }
  cached = mutable;
  warmNeighborsCache.set(w, cached);
  return cached;
}

const FRIEND_TWO_HOP_CAP = 60;
const FRIEND_SLOT_OVERLAP_CAP = 20;

function twoHopWarmthBonus(w: World, a: MemberId, b: MemberId): number {
  const map = warmNeighborsOf(w);
  const na = map.get(a);
  const nb = map.get(b);
  if (!na || !nb || na.size === 0 || nb.size === 0) return 0;
  const [small, large] = na.size <= nb.size ? [na, nb] : [nb, na];
  let shared = 0;
  for (const u of small) {
    if (u !== a && u !== b && large.has(u)) shared++;
  }
  if (shared === 0) return 0;
  return Math.min(FRIEND_TWO_HOP_CAP, Math.round(25 * Math.log(1 + shared)));
}

function scheduleSlotOverlapBonus(w: World, a: MemberId, b: MemberId): number {
  const sa = friendsInfo(w).get(a)?.standing;
  const sb = friendsInfo(w).get(b)?.standing;
  if (!sa?.length || !sb?.length) return 0;
  const keysA = new Set<string>();
  for (const s of sa) for (const d of s.byDay) keysA.add(`${d}:${s.startHour}`);
  let overlap = 0;
  const seenB = new Set<string>();
  for (const s of sb) {
    for (const d of s.byDay) {
      const k = `${d}:${s.startHour}`;
      if (seenB.has(k)) continue;
      seenB.add(k);
      if (keysA.has(k)) overlap++;
    }
  }
  if (overlap === 0) return 0;
  return Math.min(FRIEND_SLOT_OVERLAP_CAP, Math.round((FRIEND_SLOT_OVERLAP_CAP * Math.min(3, overlap)) / 3));
}

function friendsPackValue(w: World, a: MatchProfile, b: MatchProfile): number {
  const base = baseFriendUtility(w, a, b);
  const tagBonus = friendsTagBonus(w, a, b);
  const sharedContextBonus = twoHopWarmthBonus(w, a.memberId, b.memberId) + scheduleSlotOverlapBonus(w, a.memberId, b.memberId);
  if (isMinor(w, a.memberId) || isMinor(w, b.memberId)) {
    const total = tagBonus + sharedContextBonus;
    return total === 0 ? base : Math.min(pairValueScale, base + total);
  }
  const va = humanVectorOf(w, a.memberId);
  const vb = humanVectorOf(w, b.memberId);
  if (!va || !vb) {
    const total = tagBonus + sharedContextBonus;
    return total === 0 ? base : Math.min(pairValueScale, base + total);
  }

  const ea = va.explicitSignals;
  const eb = vb.explicitSignals;
  const sharedGuild = va.exchange.guilds.length > 0 && vb.exchange.guilds.some(g => va.exchange.guilds.includes(g));
  const needsDiscretionCheck = ea.hypeOrExtraction || eb.hypeOrExtraction
    || va.capital.economic.value >= 0.9 || vb.capital.economic.value >= 0.9
    || va.capital.symbolic.publicityTier.value >= 0.65 || vb.capital.symbolic.publicityTier.value >= 0.65;
  if (needsDiscretionCheck) {
    const discOk = discretionGateOk(
      vb.capital.symbolic.publicityTier.value * 100,
      vb.capital.economic.value * 100,
      va.behavioral.discretionVouchScore * 100,
      va.behavioral.extractionRiskScore * 100,
      sharedGuild,
    ) && discretionGateOk(
      va.capital.symbolic.publicityTier.value * 100,
      va.capital.economic.value * 100,
      vb.behavioral.discretionVouchScore * 100,
      vb.behavioral.extractionRiskScore * 100,
      sharedGuild,
    );
    if (!discOk) return 0;
  }

  let delta = tagBonus + sharedContextBonus;
  if (ea.spendTier || eb.spendTier) {
    const tierA = va.horizontal.lifestyle.spendComfortTier;
    const tierB = vb.horizontal.lifestyle.spendComfortTier;
    const tierDiff = Math.abs(spendTierRank(tierA) - spendTierRank(tierB));
    if (!spendTierCompatible(tierA, tierB, sharedGuild)) return 0;
    if (sharedGuild && tierDiff >= 2) delta += 240;
    else if (ea.spendTier && eb.spendTier && tierDiff === 0) delta += 100;
  }

  const lsA = lifeStageKey(w, a.memberId, va);
  const lsB = lifeStageKey(w, b.memberId, vb);
  if (lsA && lsB && lsA === lsB) delta += ea.lifeStage && eb.lifeStage ? 110 : 25;
  if (ea.depth && eb.depth) {
    const depthDiff = Math.abs(va.horizontal.communication.depthPreference.value - vb.horizontal.communication.depthPreference.value);
    delta += Math.round(100 * (1 - depthDiff));
  }
  if (ea.humor && eb.humor && va.horizontal.communication.humorRegister.some(h => vb.horizontal.communication.humorRegister.includes(h))) delta += 100;
  if (ea.transitions && eb.transitions && va.horizontal.activeTransitions.some(t => vb.horizontal.activeTransitions.includes(t))) delta += 100;
  if (ea.guilds && eb.guilds && sharedGuild) delta += 140;
  if ((ea.hypeOrExtraction || eb.hypeOrExtraction) && (!va.behavioral.dunbarSaturation.affinity50Open || !vb.behavioral.dunbarSaturation.affinity50Open)) {
    delta -= 100;
  }

  return Math.max(0, Math.min(pairValueScale, Math.round(base + delta)));
}

const FRIEND_UNTOUCHED_BASE_CAP = directedUtility([
  { weight: laneWeights("Friend").complement, value: 0 },
  { weight: laneWeights("Friend").affinity, value: 0 },
  { weight: laneWeights("Friend").closeness, value: pairValueScale },
]);

function friendsPackBound(w: World, a: MatchProfile, b: MatchProfile): number {
  const base = baseFriendUtility(w, a, b);
  const clsA = a.packClass ?? 0;
  const clsB = b.packClass ?? 0;
  const tagCap = ((clsA & 2) !== 0 && (clsB & 2) !== 0) ? TAG_DELTA_CAP_BY_LANE.Friend : 0;
  const sharedCap = (((clsA & 4) !== 0 && (clsB & 4) !== 0) ? FRIEND_TWO_HOP_CAP : 0)
    + (((clsA & 8) !== 0 && (clsB & 8) !== 0) ? FRIEND_SLOT_OVERLAP_CAP : 0);
  const commonCap = tagCap + sharedCap;
  if ((clsA & 1) === 0 && (clsB & 1) === 0) return commonCap === 0 ? base : Math.min(pairValueScale, base + commonCap);
  if (isMinor(w, a.memberId) || isMinor(w, b.memberId)) return commonCap === 0 ? base : Math.min(pairValueScale, base + commonCap);
  const va = humanVectorOf(w, a.memberId);
  const vb = humanVectorOf(w, b.memberId);
  if (!va || !vb) return commonCap === 0 ? base : Math.min(pairValueScale, base + commonCap);
  const ea = va.explicitSignals;
  const eb = vb.explicitSignals;
  let bonus = commonCap;
  if (ea.spendTier || eb.spendTier) bonus += 240;
  if (lifeStageKey(w, a.memberId, va) && lifeStageKey(w, b.memberId, vb)) bonus += 110;
  if (ea.depth && eb.depth) bonus += 100;
  if (ea.humor && eb.humor) bonus += 100;
  if (ea.transitions && eb.transitions) bonus += 100;
  if (ea.guilds && eb.guilds) bonus += 140;
  return bonus === 0 ? base : Math.min(pairValueScale, base + bonus);
}

function friendsPackClass(w: World, entity: MatchEntity): number {
  let cls = 0;
  if (!isMinor(w, entity.memberId)) {
    if (memberMayHavePositiveVectorBonus(w, entity.memberId, false) || friendsInfo(w).get(entity.memberId)?.lifeStage) {
      cls |= 1;
    }
  }
  if (memberStructuredTags(w, entity.memberId, "Friend").length > 0) cls |= 2;
  if ((warmNeighborsOf(w).get(entity.memberId)?.size ?? 0) > 0) cls |= 4;
  if ((friendsInfo(w).get(entity.memberId)?.standing.length ?? 0) > 0) cls |= 8;
  return cls;
}

function friendsPackClassCap(w: World, a: MatchProfile, partnerClass: number, untouched: boolean): number {
  if (!untouched) return pairValueScale;
  const clsA = a.packClass ?? 0;
  const tagCap = ((clsA & 2) !== 0 && (partnerClass & 2) !== 0) ? TAG_DELTA_CAP_BY_LANE.Friend : 0;
  const sharedCap = (((clsA & 4) !== 0 && (partnerClass & 4) !== 0) ? FRIEND_TWO_HOP_CAP : 0)
    + (((clsA & 8) !== 0 && (partnerClass & 8) !== 0) ? FRIEND_SLOT_OVERLAP_CAP : 0);
  const commonCap = tagCap + sharedCap;
  if ((clsA & 1) === 0 && (partnerClass & 1) === 0) return Math.min(pairValueScale, FRIEND_UNTOUCHED_BASE_CAP + commonCap);
  if (isMinor(w, a.memberId)) return Math.min(pairValueScale, FRIEND_UNTOUCHED_BASE_CAP + commonCap);
  const va = humanVectorOf(w, a.memberId);
  if (!va) return Math.min(pairValueScale, FRIEND_UNTOUCHED_BASE_CAP + commonCap);
  const ea = va.explicitSignals;
  if ((partnerClass & 1) === 0) {
    return Math.min(pairValueScale, FRIEND_UNTOUCHED_BASE_CAP + commonCap + (ea.spendTier ? 240 : 0));
  }
  let bonus = 240 + commonCap;
  if (lifeStageKey(w, a.memberId, va)) bonus += 110;
  if (ea.depth) bonus += 100;
  if (ea.humor) bonus += 100;
  if (ea.transitions) bonus += 100;
  if (ea.guilds) bonus += 140;
  return Math.min(pairValueScale, FRIEND_UNTOUCHED_BASE_CAP + bonus);
}

export const friendshipVectors: PackVectors = {
  memberships(w, memberId) {
    const mi = w.get(memberId);
    const info = friendsInfo(w).get(memberId);
    if (!mi || !info?.home) return [];
    if (memberReason(w, memberId, { category: "social", role: "peer", format: "small_group", timeSensitive: false }) !== null) return [];
    return [{ id: memberId, lane: "Friend", side: "Peer", market: info.city ?? FRIENDS_CITY, capacity: laneLimits("Friend").weeklyCapacity - mi.recentProactive }];
  },
  tags(w, entity: MatchEntity) {
    const match = w.get(entity.memberId)?.match ?? [];
    const interests = match.flatMap(f => f.tags).flatMap(t => {
      if (FRIENDS_ACTIVITY_TAGS.has(t)) return [t];
      const slug = projectLegacySlug(t);
      return slug && FRIENDS_ACTIVITY_TAGS.has(slug) ? [slug] : [];
    });
    const structured = memberStructuredTags(w, entity.memberId, "Friend");
    const comp = structured.length > 0 ? tagComplementPostings(structured, "Friend", isMinor(w, entity.memberId)) : { offers: [], seeks: [] };
    return {
      interests,
      seeks: [...match.filter(f => SEEK_KINDS.has(f.kind)).flatMap(f => f.tags), ...comp.seeks],
      offers: [...interests, ...match.filter(f => OFFER_KINDS.has(f.kind)).flatMap(f => f.tags), ...comp.offers],
    };
  },
  segment(w, entity) {
    const info = friendsInfo(w).get(entity.memberId);
    return info?.home ? friendsSegment(w, info.city ?? FRIENDS_CITY, info.home, info.tolerance, info.friend) : undefined;
  },
  standing: () => ({ standing: standingMiddle, uncertainty: 0 }),
  traits: {
    costs: [50, 50, 1, 250],
    of(w, entity) {
      const id = entity.memberId;
      const home = homeOf(w, id)!;
      return [
        Math.round(home.lat * KM_PER_DEGREE_NORTH),
        Math.round(home.lng * KM_PER_DEGREE_EAST),
        slotMaskCadenceTrait(weeklySlotBitmask(w, id)),
        ENERGY.get(friendsInfo(w).get(id)?.energy ?? "") ?? MIDDLE_ENERGY,
      ];
    },
  },
  packValue: friendsPackValue,
  packBound: friendsPackBound,
  packClasses: { of: friendsPackClass, cap: friendsPackClassCap },
};
export const friendsVectors = friendshipVectors;
