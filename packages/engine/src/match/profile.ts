import {
  ALLOW_USER_STATED_CULTURAL_PREF, buildTagBitmasks, buildTagIdfTable, isCareerDomain, isLoveDomain,
  isFriendshipDomain, projectTagsForLane, tagComplementPostings,
  type Category, type City, type EntityMask, type MemberId, type StructuredTagRecord, type TagIdfTable, type TagLaneContext,
} from "@thenetwork/core";
import {
  laneOffered, laneShape, laneSidesCompatible, standingCeiling, standingUncertaintyCeiling,
  type LaneSide, type MatchLane,
} from "../../../core/src/generated/matchLane.ts";
import { planProfileCapacityAllows } from "../../../core/src/generated/planDecision.ts";
import { isMinor, sendTimeReason } from "../filters.ts";
import type { MemberStandingRow } from "../types.ts";
import type { World } from "../world.ts";
import { standingObservations } from "./standing.ts";

export type { EntityMask };
export type TagBitmaskTuple = readonly [EntityMask, EntityMask];

export type EntityId = string & { readonly __brand: "EntityId" };
export const isEntityId = (value: string): value is EntityId => value.length > 0;

export type TagSet = readonly number[];

export interface Membership {
  readonly id: string;
  readonly lane: MatchLane;
  readonly side: LaneSide;
  readonly market: City;
  readonly capacity: number;
}
export interface MatchEntity extends Membership { readonly memberId: MemberId }
export interface EntityTags {
  readonly offers: readonly string[];
  readonly seeks: readonly string[];
  readonly interests: readonly string[];
}
export interface EntityStanding {
  readonly standing: number;
  readonly uncertainty: number;
  readonly evidenceIds?: readonly string[];
}
export interface EntitySegment { readonly own: string; readonly partners: readonly string[] }
interface MatchSegment { readonly own: string; readonly partners: ReadonlySet<string> }
interface PackTraits {
  readonly costs: readonly number[];
  of(w: World, entity: MatchEntity): readonly number[];
}
interface PackClasses {
  usesBaseOnly?(mine: number, theirs: number): boolean;
  affinityCaps?(w: World, p: MatchProfile): readonly number[] | undefined;
  range?(w: World, p: MatchProfile): { own: number; min: number; max: number } | undefined;
  of(w: World, entity: MatchEntity): number;
  cap(w: World, a: MatchProfile, packClass: number, untouched: boolean): number;
}

export interface PackVectors {
  memberships(w: World, memberId: MemberId): readonly Membership[];
  tags(w: World, entity: MatchEntity): EntityTags;
  standing(w: World, entity: MatchEntity): EntityStanding;
  readonly traits?: PackTraits;
  segment?(w: World, entity: MatchEntity): EntitySegment | undefined;
  packValue?(w: World, a: MatchProfile, b: MatchProfile): number;
  packBound?(w: World, a: MatchProfile, b: MatchProfile): number;
  readonly packClasses?: PackClasses;
  masks?(w: World, entity: MatchEntity): readonly EntityMask[];
}

export interface MatchProfile {
  readonly id: EntityId;
  readonly memberId: MemberId;
  readonly ordinal: number;
  readonly lane: MatchLane;
  readonly side: LaneSide;
  readonly market: City;
  readonly standing: number;
  readonly uncertainty: number;
  readonly capacity: number;
  readonly offers: TagSet;
  readonly seeks: TagSet;
  readonly interests: TagSet;
  readonly traits: readonly number[];
  readonly segment?: MatchSegment;
  readonly masks?: readonly EntityMask[];
  readonly packClass?: number;
}

const LANE_CATEGORY: Readonly<Record<MatchLane, Category>> = {
  Friend: "social", Love: "romance", Cofounder: "professional", Intro: "professional",
  Hire: "professional", Gig: "professional", Mentor: "professional", Invest: "professional", Exchange: "help",
};
export const laneCategory = (lane: MatchLane): Category => LANE_CATEGORY[lane];

export function partnerSide(lane: MatchLane, side: LaneSide): LaneSide {
  if (laneShape(lane) === "Peers") return side;
  switch (side) {
    case "Offering": return "Seeking";
    case "Seeking": return "Offering";
    case "Peer": return "Peer";
    default: { const _exhaustive: never = side; return _exhaustive; }
  }
}

export const blockKey = (lane: MatchLane, side: LaneSide, market: City): string => `${lane}\u0000${side}\u0000${market}`;
export const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function wholeNumber(value: number, what: string): number {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${what} must be a whole number, got ${value}`);
  return value;
}
const clamp = (value: number, ceiling: number): number => (value < 0 ? 0 : value > ceiling ? ceiling : value);

interface TagInterner { readonly size: number; tagSet(tags: readonly string[]): TagSet }
function internTags(tagSet: ReadonlySet<string>): TagInterner {
  const sorted = [...tagSet].sort(compareText);
  const ids = new Map<string, number>();
  for (let i = 0; i < sorted.length; i++) ids.set(sorted[i]!, i);
  const EMPTY: TagSet = [];
  return {
    size: sorted.length,
    tagSet: list => {
      const len = list.length;
      if (len === 0) return EMPTY;
      if (len === 1) {
        const id = ids.get(list[0]!);
        return id === undefined ? EMPTY : [id];
      }
      const out: number[] = [];
      for (let i = 0; i < len; i++) {
        const id = ids.get(list[i]!);
        if (id !== undefined) out.push(id);
      }
      if (out.length <= 1) return out;
      out.sort((x, y) => x - y);
      let write = 1;
      for (let i = 1; i < out.length; i++) {
        if (out[i] !== out[write - 1]) out[write++] = out[i]!;
      }
      if (write < out.length) out.length = write;
      return out;
    },
  };
}

const normalTags = (tags: readonly string[]): string[] => tags.map(t => t.trim().toLowerCase()).filter(t => t.length > 0);
const packLaneApp = (packId: string): string =>
  isLoveDomain(packId) ? "love" : isCareerDomain(packId) ? "career" : isFriendshipDomain(packId) ? "friendship" : packId;

interface Draft {
  readonly entity: MatchEntity; readonly id: EntityId; readonly key: string;
  readonly capacity: number; readonly tags: EntityTags; readonly standing: EntityStanding; readonly traits: readonly number[];
  readonly segment?: MatchSegment;
  readonly masks?: readonly EntityMask[];
  readonly packClass?: number;
}

const maskBits = (bits: number): number => {
  if (!Number.isSafeInteger(bits) || bits < 0 || bits > 0xffffffff) throw new RangeError(`mask must be a whole number in 0..2^32-1, got ${bits}`);
  return bits;
};

const EMPTY_STRUCTURED_TAGS: readonly StructuredTagRecord[] = [];
const worldTagsFlagCache = new WeakMap<World, boolean>();
const worldProjectedTagCache = new WeakMap<World, Map<TagLaneContext, Map<MemberId, readonly StructuredTagRecord[]>>>();
const worldIdfCache = new WeakMap<World, Map<TagLaneContext, TagIdfTable>>();

export const tagLaneOf = (lane: MatchLane): TagLaneContext => lane;

export function worldHasEntityTags(w: World): boolean {
  const cached = worldTagsFlagCache.get(w);
  if (cached !== undefined) return cached;
  const map = w.input.entityTags;
  let has = false;
  if (map) {
    for (const list of Object.values(map)) {
      if (list && list.length > 0) { has = true; break; }
    }
  }
  worldTagsFlagCache.set(w, has);
  return has;
}

function ownEntityTags(
  map: World["input"]["entityTags"],
  memberId: MemberId,
): readonly StructuredTagRecord[] | undefined {
  if (!map || !Object.hasOwn(map, memberId)) return undefined
  const raw = map[memberId]
  return Array.isArray(raw) && raw.length > 0 ? raw : undefined
}

export function memberStructuredTags(
  w: World,
  memberId: MemberId,
  lane: TagLaneContext,
  culturalOptIn: boolean = ALLOW_USER_STATED_CULTURAL_PREF,
): readonly StructuredTagRecord[] {
  if (!worldHasEntityTags(w)) return EMPTY_STRUCTURED_TAGS;
  if (culturalOptIn !== ALLOW_USER_STATED_CULTURAL_PREF) {
    const raw = ownEntityTags(w.input.entityTags, memberId);
    return raw ? projectTagsForLane(raw, lane, isMinor(w, memberId), culturalOptIn) : EMPTY_STRUCTURED_TAGS;
  }
  let byLane = worldProjectedTagCache.get(w);
  if (!byLane) { byLane = new Map(); worldProjectedTagCache.set(w, byLane); }
  let byMember = byLane.get(lane);
  if (!byMember) { byMember = new Map(); byLane.set(lane, byMember); }
  const cached = byMember.get(memberId);
  if (cached !== undefined) return cached;
  const raw = ownEntityTags(w.input.entityTags, memberId);
  const projected = raw ? projectTagsForLane(raw, lane, isMinor(w, memberId), ALLOW_USER_STATED_CULTURAL_PREF) : EMPTY_STRUCTURED_TAGS;
  byMember.set(memberId, projected);
  return projected;
}

export function tagIdfTableFor(w: World, lane: TagLaneContext): TagIdfTable {
  let byLane = worldIdfCache.get(w);
  if (!byLane) { byLane = new Map(); worldIdfCache.set(w, byLane); }
  const cached = byLane.get(lane);
  if (cached) return cached;
  const lists: (readonly StructuredTagRecord[])[] = [];
  if (worldHasEntityTags(w)) {
    for (const id of w.ids) {
      const tags = memberStructuredTags(w, id, lane);
      if (tags.length > 0) lists.push(tags);
    }
  }
  const table = buildTagIdfTable(lists, lane);
  byLane.set(lane, table);
  return table;
}

export function projectCanonicalTags(
  tags: readonly StructuredTagRecord[],
  lane: TagLaneContext,
  minor: boolean,
): EntityTags {
  if (tags.length === 0) return { offers: [], seeks: [], interests: [] };
  const filtered = projectTagsForLane(tags, lane, minor, ALLOW_USER_STATED_CULTURAL_PREF);
  if (filtered.length === 0) return { offers: [], seeks: [], interests: [] };
  const comp = tagComplementPostings(filtered, lane, minor);
  const interests: string[] = [];
  for (const t of filtered) {
    if (t.privacyScope === "agent_private") continue;
    if (t.polarity === "has" || t.polarity === "wants") interests.push(t.tagId);
  }
  return { offers: comp.offers, seeks: comp.seeks, interests };
}

export function buildProfiles(w: World, standingUpdates?: MemberStandingRow[], mode: "discovery" | "existingFriendPlan" = "discovery"): readonly MatchProfile[] {
  const vectors = w.pack.vectors;
  if (!vectors) return [];
  const existingFriendPlan = mode === "existingFriendPlan";
  const traitCount = vectors.traits?.costs.length ?? 0;
  const attachTagMasks = worldHasEntityTags(w);
  let maskCount: number | undefined;
  let sawUnmasked = false;
  const drafts: Draft[] = [];
  const seen = new Set<string>();
  for (const memberId of w.ids) {
    for (const membership of vectors.memberships(w, memberId)) {
      const { id, lane, side, market } = membership;
      if (existingFriendPlan && lane !== "Friend") continue;
      if (!isEntityId(id)) throw new Error(`empty entity id for member ${memberId}`);
      if (seen.has(id)) throw new Error(`duplicate entity id ${id}`);
      seen.add(id);
      if (!laneOffered(packLaneApp(w.pack.id), lane) || !laneSidesCompatible(lane, side, partnerSide(lane, side))) continue;
      if (sendTimeReason(w, memberId, [], undefined, laneCategory(lane)) !== null) continue;
      const capacity = wholeNumber(membership.capacity, "capacity");
      if (!planProfileCapacityAllows(capacity, existingFriendPlan)) continue;
      const entity: MatchEntity = { ...membership, memberId };
      const raw = vectors.tags(w, entity);
      const rated = vectors.standing(w, entity);
      const traits = vectors.traits ? vectors.traits.of(w, entity).map(t => wholeNumber(t, "trait")) : [];
      if (traits.length !== traitCount) throw new Error(`entity ${id} has ${traits.length} traits, the pack declares ${traitCount}`);
      const segment = vectors.segment?.(w, entity);
      const packMasks = vectors.masks?.(w, entity);
      const tagMasks = attachTagMasks
        ? buildTagBitmasks(memberStructuredTags(w, memberId, tagLaneOf(lane)), tagLaneOf(lane), isMinor(w, memberId))
        : undefined;
      const combinedMasks = packMasks && tagMasks ? [...packMasks, ...tagMasks] : (packMasks ?? tagMasks);
      const masks = combinedMasks?.map(m => ({ own: maskBits(m.own), accepts: maskBits(m.accepts) }));
      if (masks) {
        if (sawUnmasked) throw new Error(`entity ${id} has ${masks.length} masks, another has none`);
        if (masks.length !== (maskCount ??= masks.length)) throw new Error(`entity ${id} has ${masks.length} masks, another has ${maskCount}`);
      } else {
        if (maskCount !== undefined) throw new Error(`entity ${id} has no masks, another has ${maskCount}`);
        sawUnmasked = true;
      }
      const packClass = vectors.packClasses ? wholeNumber(vectors.packClasses.of(w, entity), "pack class") : undefined;
      drafts.push({
        entity, id, key: blockKey(lane, side, market), capacity, traits,
        ...(segment ? { segment: { own: segment.own, partners: new Set(segment.partners) } } : {}),
        ...(masks ? { masks } : {}),
        ...(packClass !== undefined ? { packClass } : {}),
        tags: { offers: normalTags(raw.offers), seeks: normalTags(raw.seeks), interests: normalTags(raw.interests) },
        standing: {
          standing: clamp(wholeNumber(rated.standing, "standing"), standingCeiling),
          uncertainty: clamp(wholeNumber(rated.uncertainty, "uncertainty"), standingUncertaintyCeiling),
          evidenceIds: rated.evidenceIds,
        },
      });
    }
  }
  const allTagStrings = new Set<string>();
  for (let i = 0; i < drafts.length; i++) {
    const t = drafts[i]!.tags;
    for (let j = 0; j < t.offers.length; j++) allTagStrings.add(t.offers[j]!);
    for (let j = 0; j < t.seeks.length; j++) allTagStrings.add(t.seeks[j]!);
    for (let j = 0; j < t.interests.length; j++) allTagStrings.add(t.interests[j]!);
  }
  const interner = internTags(allTagStrings);
  drafts.sort((x, y) => compareText(x.key, y.key) || compareText(x.id, y.id));
  const observe = standingObservations(w, standingUpdates);
  let ordinal = 0;
  return drafts.map((d, i) => {
    ordinal = i > 0 && drafts[i - 1].key === d.key ? ordinal + 1 : 0;
    return {
      id: d.id, memberId: d.entity.memberId, ordinal,
      lane: d.entity.lane, side: d.entity.side, market: d.entity.market,
      standing: observe(d.entity, d.standing.standing, d.standing.evidenceIds), uncertainty: d.standing.uncertainty, capacity: d.capacity,
      offers: interner.tagSet(d.tags.offers), seeks: interner.tagSet(d.tags.seeks), interests: interner.tagSet(d.tags.interests),
      traits: d.traits,
      ...(d.segment ? { segment: d.segment } : {}),
      ...(d.masks ? { masks: d.masks } : {}),
      ...(d.packClass !== undefined ? { packClass: d.packClass } : {}),
    };
  });
}
