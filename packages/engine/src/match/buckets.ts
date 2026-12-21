import { laneLimits, laneOffset, laneWeights, standingUncertaintyCeiling, type MatchLane } from "../../../core/src/generated/matchLane.ts";
import { coverageValue, directedUtility, pairValue, pairValueScale, parityPenalty } from "../../../core/src/generated/pairValue.ts";
import type { World } from "../world.ts";
import type { CandidateBlock, Postings } from "./index.ts";
import { vectorsOf, weightedTerms } from "./pair.ts";
import { wholeNumber, type MatchProfile, type TagSet } from "./profile.ts";

type Bits = bigint;
type Column<T> = Map<T, Bits>;
const bit = (ordinal: number) => 1n << BigInt(ordinal);
function include<K>(map: Column<K>, key: K, mask: Bits): void {
  map.set(key, (map.get(key) ?? 0n) | mask);
}
function select<K>(map: Column<K>, matches: (key: K) => boolean): Bits {
  let bits = 0n;
  for (const [key, group] of map) if (matches(key)) bits |= group;
  return bits;
}

function bitmapColumn(block: CandidateBlock, postings: Postings) {
  const dense = new Map<number, Bits>(), sparse = new Map<number, Map<number, number>>();
  for (const [tag, positions] of postings) {
    const words = new Map<number, number>();
    for (const at of positions) {
      if (!Number.isSafeInteger(at) || at < 0 || at >= block.profiles.length) {
        throw new RangeError(`posting position must be an integer in [0, ${block.profiles.length}), got ${String(at)}`);
      }
      const n = block.profiles[at]!.ordinal;
      if (!Number.isSafeInteger(n) || n < 0) {
        throw new RangeError(`profile ordinal must be a non-negative safe integer, got ${String(n)}`);
      }
      const word = Math.floor(n / 32);
      words.set(word, (words.get(word) ?? 0) | (1 << (n & 31)));
    }
    if (words.size * 128 < block.profiles.length) sparse.set(tag, words);
    else dense.set(tag, unpack(words));
  }
  return (tag: number): Bits => dense.get(tag) ?? unpack(sparse.get(tag));
}

function unpack(words: Map<number, number> | undefined): Bits {
  let result = 0n;
  if (words) for (const [word, mask] of words) result |= BigInt(mask >>> 0) << (BigInt(word) * 32n);
  return result;
}

function counts(universe: Bits, tags: TagSet, posting: (tag: number) => Bits): Bits[] {
  const groups = [universe];
  for (const tag of tags) {
    const hit = posting(tag) & universe;
    if (!hit) continue;
    for (let k = groups.length - 1; k >= 0; k--) {
      const promote = groups[k]! & hit;
      if (!promote) continue;
      groups[k] = groups[k]! ^ promote;
      groups[k + 1] = (groups[k + 1] ?? 0n) | promote;
    }
  }
  return groups;
}

function memo<K>(compute: (key: K) => Bits) {
  const saved = new Map<K, Bits>();
  return (key: K) => {
    let bits = saved.get(key);
    if (bits === undefined) {
      bits = compute(key);
      saved.set(key, bits);
    }
    return bits;
  };
}

function postingIndex(w: World, block: CandidateBlock) {
  const classes = vectorsOf(w).packClasses;
  if (!classes) throw new Error(`pack ${w.pack.id} has no pack classes`);
  const segments: Column<string> = new Map(), reaches: Column<ReadonlySet<string>> = new Map();
  const standing: Column<number> = new Map();
  const own: Column<number> = new Map(), min: Column<number> = new Map(), max: Column<number> = new Map();
  const lengths = new Map<string, { interests: number; seeks: number; packClass: number; caps?: readonly number[]; members: Bits }>();
  let all = 0n, unsegmented = 0n, unrestricted = 0n;
  for (const p of block.profiles) {
    if (!Number.isSafeInteger(p.ordinal) || p.ordinal < 0) {
      throw new RangeError(`profile ordinal must be a non-negative safe integer, got ${String(p.ordinal)}`);
    }
    if (!Number.isFinite(p.standing)) {
      throw new RangeError(`profile standing must be finite, got ${String(p.standing)}`);
    }
    const mask = bit(p.ordinal);
    all |= mask;
    if (p.segment) {
      include(segments, p.segment.own, mask);
      include(reaches, p.segment.partners, mask);
    } else unsegmented |= mask;
    const range = classes.range?.(w, p);
    if (range) {
      include(own, range.own, mask);
      include(min, range.min, mask);
      include(max, range.max, mask);
    } else unrestricted |= mask;
    include(standing, p.standing, mask);
    const rawCaps = classes.affinityCaps?.(w, p);
    const caps = rawCaps ? Object.freeze([...rawCaps]) : undefined;
    const key = `${p.interests.length}/${p.seeks.length}/${p.packClass}/${caps === undefined ? "none" : caps.join(",")}`;
    let size = lengths.get(key);
    if (!size) {
      size = { interests: p.interests.length, seeks: p.seeks.length, packClass: p.packClass!, caps, members: 0n };
      lengths.set(key, size);
    }
    size.members |= mask;
  }
  const outbound = memo((partners: ReadonlySet<string>) => unsegmented | select(segments, s => partners.has(s)));
  const inbound = memo((segment: string) => unsegmented | select(reaches, names => names.has(segment)));
  const accepted = memo((value: number) => unrestricted | (select(min, v => v <= value) & select(max, v => v >= value)));
  const atLeast = memo((value: number) => unrestricted | select(own, v => v >= value));
  const atMost = memo((value: number) => unrestricted | select(own, v => v <= value));
  const below = memo((value: number) => select(standing, v => v < value));
  const interests = bitmapColumn(block, block.interests);
  const offers = bitmapColumn(block, block.offers);
  const seeks = bitmapColumn(block, block.seeks);
  return { below, lengths: [...lengths.values()], interests, offers, seeks, window(p: MatchProfile) {
    let mask = all;
    if (p.segment) mask &= outbound(p.segment.partners) & inbound(p.segment.own);
    const range = classes.range?.(w, p);
    if (range) mask &= accepted(range.own) & atLeast(range.min) & atMost(range.max);
    return mask;
  } };
}

const indices = new WeakMap<World, WeakMap<CandidateBlock, ReturnType<typeof postingIndex>>>();

function utility(lane: MatchLane, complement: number, affinity: number, traits: boolean, baseOnly: boolean, cap: number): number {
  const weights = laneWeights(lane);
  const terms = { complement, affinity, closeness: pairValueScale, pack: cap };
  if (baseOnly) terms.pack = directedUtility(weightedTerms(weights, traits, false, terms));
  return directedUtility(weightedTerms(weights, traits, true, terms));
}

export interface PostingBucket { readonly bound: number; readonly members: Bits }

export function postingBuckets(w: World, block: CandidateBlock, p: MatchProfile): PostingBucket[] {
  if (!Number.isFinite(p.standing)) {
    throw new RangeError(`profile standing must be finite, got ${String(p.standing)}`);
  }
  if (!Number.isFinite(p.uncertainty) || p.uncertainty < 0) {
    throw new RangeError(`profile uncertainty must be a finite non-negative number, got ${String(p.uncertainty)}`);
  }
  const vectors = vectorsOf(w), classes = vectors.packClasses;
  if (!classes) throw new Error(`pack ${w.pack.id} has no pack classes`);
  let byBlock = indices.get(w);
  if (!byBlock) { byBlock = new WeakMap(); indices.set(w, byBlock); }
  let index = byBlock.get(block);
  if (!index) { index = postingIndex(w, block); byBlock.set(block, index); }
  const traits = (vectors.traits?.costs.length ?? 0) > 0;
  const rules = laneLimits(p.lane).rules;
  const target = p.standing - laneOffset(p.lane, p.side);
  const high = rules.parityBand + p.uncertainty + standingUncertaintyCeiling;
  const { below } = index;
  const band = (gap: number) => below(target + gap + 1) ^ below(target - gap);
  const candidates = index.window(p) & band(high);
  const common = counts(candidates, p.interests, index.interests);
  const forward = counts(candidates, p.seeks, index.offers);
  const backward = counts(candidates, p.offers, index.seeks);
  let buckets = new Map<number, Bits>();
  const sharedCaps = new Map<number, number>(), disjointCaps = new Map<number, number>();
  const ownCaps = classes.affinityCaps?.(w, p);
  const affinityCap = (table: readonly number[] | undefined, hits: number) =>
    table?.[Math.min(hits, table.length - 1)] ?? pairValueScale;
  for (const group of index.lengths) {
    const baseOnly = classes.usesBaseOnly?.(p.packClass!, group.packClass) ?? false;
    for (let i = 0; i < common.length; i++) {
      const affinity = group.members & common[i]!;
      if (!affinity) continue;
      const mine = coverageValue(i, p.interests.length), theirs = coverageValue(i, group.interests);
      for (let j = 0; j < forward.length; j++) {
        const directed = affinity & forward[j]!;
        if (!directed) continue;
        const exchange = coverageValue(j, p.seeks.length);
        if (rules.balanceRequired && exchange < rules.exchangeFloor) continue;
        for (let k = 0; k < backward.length; k++) {
          const members = directed & backward[k]!;
          if (!members) continue;
          const noTags = i + j + k === 0;
          const caps = noTags ? disjointCaps : sharedCaps;
          let cap = caps.get(group.packClass);
          if (cap === undefined) {
            cap = wholeNumber(classes.cap(w, p, group.packClass, noTags), "pack class cap");
            caps.set(group.packClass, cap);
          }
          const back = coverageValue(k, group.seeks);
          const a = utility(p.lane, exchange, mine, traits, baseOnly, Math.min(cap, affinityCap(ownCaps, i)));
          const b = utility(p.lane, back, theirs, traits, baseOnly, affinityCap(group.caps, i));
          const bound = pairValue({ utility: a, standing: 0, uncertainty: 0, exchange },
            { utility: b, standing: 0, uncertainty: 0, exchange: back }, 0, rules);
          if (bound >= 0) include(buckets, bound, members);
        }
      }
    }
  }
  if (rules.parityPenaltyPerPoint > 0) {
    const penalized = new Map<number, Bits>();
    let used = 0n;
    for (let first = 0; first <= high; ) {
      const last = Math.min(high, first === 0 ? rules.parityFreeGap : first + 3);
      const covered = band(last), range = covered ^ used;
      if (range) {
        const penalty = parityPenalty(first, rules.parityFreeGap, rules.parityPenaltyPerPoint);
        for (const [bound, members] of buckets) if (range & members) {
          include(penalized, Math.max(0, bound - penalty), range & members);
        }
      }
      first = last + 1;
      used = covered;
    }
    buckets = penalized;
  }
  return [...buckets].map(([bound, members]) => ({ bound, members })).sort((a, b) => b.bound - a.bound);
}

export function* ordinals(bits: Bits): Generator<number> {
  const hex = bits.toString(16);
  for (let end = hex.length, start = end - 8; end > 0; end = start, start -= 8) {
    let word = Number.parseInt(hex.slice(Math.max(0, start), end), 16);
    while (word) {
      yield (hex.length - end) * 4 + (31 - Math.clz32(word & -word));
      word &= word - 1;
    }
  }
}
