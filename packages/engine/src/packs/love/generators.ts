import type { City, MemberId } from "@thenetwork/core";
import { DAY, withinMutualRadius } from "@thenetwork/core";
import { laneLimits } from "../../../../core/src/generated/matchLane.ts";
import { loveClassAdmits, loveSegmentClassOf, type LoveSegmentClass, type LoveStatement } from "../../../../core/src/generated/mutualOpenness.ts";
import { memberReason, type MemberCheck } from "../../filters.ts";
import { countExclusion, pairCandidate, type GenCtx } from "../../genkit.ts";
import type { EntitySegment, EntityTags, MatchProfile, Membership, PackVectors } from "../../match/profile.ts";
import type { GeneratorSpec } from "../../pack.ts";
import type { Candidate } from "../../types.ts";
import { pairKey, type World } from "../../world.ts";
import { limitMiles, mutualMarkets } from "./geo.ts";
import type { LovePackOptions } from "./options.ts";
import { cellIn, loveMarkets, loveStatementOf, loveProfiles, type LoveProfile } from "./profile.ts";
import { ageRangeOf, LOVE_LANE, LOVE_MATCH_LANE } from "./rules.ts";
import { LoveStandings, UNKNOWN_LOVE_STANDING } from "./standing.ts";
import { loveAffinityCaps, lovePackBound, lovePackClassCap, lovePackClassKey } from "./packBound.ts";
import { loveActivity, lovePackValue, responsiveness } from "./score.ts";
import { cellMiles, cellOfZip, ZIPS, type Cell } from "./zips.ts";

export const LOVE_GENERATOR = "love_reciprocal";

const LOVE: MemberCheck = { category: LOVE_LANE, role: "peer", format: "one_to_one", timeSensitive: false };
const profilesOf = (w: World) => loveProfiles(w.input);

export function firstOf(a: LoveProfile, b: LoveProfile, now: number): [LoveProfile, LoveProfile] {
  const fresh = (p: LoveProfile) => {
    const t = p.history.lastAskAt;
    return t !== undefined && Number.isFinite(t) && Number.isFinite(now) && t <= now && now - t < 7 * DAY ? t : -Infinity;
  };
  const fa = fresh(a), fb = fresh(b);
  if (fa !== fb) return fa > fb ? [a, b] : [b, a];
  const raRaw = responsiveness(a), rbRaw = responsiveness(b);
  const ra = Number.isFinite(raRaw) ? raRaw : -Infinity;
  const rb = Number.isFinite(rbRaw) ? rbRaw : -Infinity;
  if (ra !== rb) return ra > rb ? [a, b] : [b, a];
  if (a.free.length && b.free.length && a.free.length !== b.free.length) {
    return a.free.length < b.free.length ? [a, b] : [b, a];
  }
  return a.id < b.id ? [a, b] : [b, a];
}

function loveMemberships(memberId: MemberId, p: LoveProfile, markets: readonly City[]): { id: string; market: City }[] {
  const open = [...new Set(loveMarkets(p).filter(m => markets.includes(m)))];
  const ordered = open.includes(p.homeMarket) ? [p.homeMarket, ...open.filter(m => m !== p.homeMarket)] : open;
  return ordered.map((market, i) => ({ id: i === 0 ? memberId : `${memberId}@${market}`, market }));
}

const TYPE_SIGNAL = 0.3;
const typeTags = (dims: readonly number[] | undefined): string[] =>
  (dims ?? []).flatMap((x, i) => (x >= TYPE_SIGNAL ? [`type:${i}:high`] : x <= -TYPE_SIGNAL ? [`type:${i}:low`] : []));

export function loveTags(p: LoveProfile): EntityTags {
  const v = p.values;
  const known = (key: string, value: string | number | undefined): string[] => (value === undefined ? [] : [`${key}:${value}`]);
  const plans = [...p.activities.map(a => `activity:${a}`), ...p.free.map(s => `free:${s}`)];
  return {
    offers: [
      ...known("goal", p.goal), ...known("smoking", v.smoking), ...known("drinking", v.drinking), ...known("has_kids", v.hasKids),
      ...known("wants_kids", v.wantsKids), ...known("faith", v.religionImportance), ...known("politics", v.politics),
      ...typeTags(p.self), ...p.interests, ...plans,
    ],
    seeks: [
      ...(p.goal === "unsure" ? [] : known("goal", p.goal)),
      ...(p.goal === "casual" ? [] : known("wants_kids", v.wantsKids)),
      ...typeTags(p.wants), ...plans,
    ],
    interests: p.interests,
  };
}

const ZIP_CELLS: readonly Cell[] = Object.freeze([...new Map(ZIPS.flatMap(z => { const c = cellOfZip(z.zip); return c ? [[c.id, c] as const] : []; })).values()]);
interface SegmentMemo { readonly cells: Map<string, readonly string[]>; readonly partners: Map<string, readonly string[]> }
const WORLD_SEGMENT_MEMOS = new WeakMap<World, SegmentMemo>();
function segmentMemoOf(w: World): SegmentMemo {
  let memo = WORLD_SEGMENT_MEMOS.get(w);
  if (!memo) {
    memo = { cells: new Map(), partners: new Map() };
    WORLD_SEGMENT_MEMOS.set(w, memo);
  }
  return memo;
}

function reachableCells(memo: SegmentMemo, cell: Cell, limit: number, margin: number): readonly string[] {
  const key = `${cell.id}|${limit}|${margin}`;
  let cells = memo.cells.get(key);
  if (!cells) {
    cells = Object.freeze(ZIP_CELLS.filter(c => withinMutualRadius(cellMiles(cell, c), margin, limit, limit)).map(c => c.id));
    memo.cells.set(key, cells);
  }
  return cells;
}
const loveSegment = (pool: string, cell: string): string => `${pool}|${cell}`;
const classKey = (c: LoveSegmentClass): string =>
  `${c.reachesWomenSeekers ? "w" : "-"}${c.reachesMenSeekers ? "m" : "-"}${c.reachesNonbinarySeekers ? "n" : "-"}${c.transStated ? "t" : "-"}`;
const SEGMENT_CLASSES: readonly LoveSegmentClass[] = Object.freeze(Array.from({ length: 16 }, (_, k) => ({
  reachesWomenSeekers: (k & 1) !== 0, reachesMenSeekers: (k & 2) !== 0, reachesNonbinarySeekers: (k & 4) !== 0, transStated: (k & 8) !== 0,
})));
const admittedClasses = (m: LoveStatement): string[] => SEGMENT_CLASSES.filter(c => loveClassAdmits(m, c)).map(classKey);
const EMPTY_PARTNERS: readonly string[] = Object.freeze([]);

function loveSegmentOf(w: World, p: LoveProfile, market: City, o: LovePackOptions): EntitySegment | undefined {
  const markets = w.pack.geo.markets(w.cfg);
  if ([...new Set(loveMarkets(p).filter(m => markets.includes(m)))].length > 1) return undefined;
  const cell = cellIn(p, market), limit = limitMiles(p, o);
  const statement = loveStatementOf(p);
  const own = loveSegment(classKey(loveSegmentClassOf(statement)), cell?.id ?? "unplaced");
  if (!cell || limit === undefined || !Number.isFinite(limit) || limit < 0 || !Number.isFinite(o.radiusMargin)) return { own, partners: EMPTY_PARTNERS };
  const memo = segmentMemoOf(w);
  const classes = admittedClasses(statement);
  const key = `${classes.join(",")}|${cell.id}|${limit}|${o.radiusMargin}`;
  let partners = memo.partners.get(key);
  if (!partners) {
    const cells = reachableCells(memo, cell, limit, o.radiusMargin);
    partners = Object.freeze(classes.flatMap(pool => cells.map(c => loveSegment(pool, c))));
    memo.partners.set(key, partners);
  }
  return { own, partners };
}

export function loveVectors(o: LovePackOptions): PackVectors {
  const standings = new WeakMap<World, LoveStandings>();
  const standingsOf = (w: World): LoveStandings => {
    let s = standings.get(w);
    if (!s) { s = new LoveStandings(w, o); standings.set(w, s); }
    return s;
  };
  return {
    memberships(w, memberId) {
      if (memberReason(w, memberId, LOVE) !== null) return [];
      const p = profilesOf(w).get(memberId), mi = w.get(memberId);
      if (!p || !mi) return [];
      const used = Number.isFinite(mi.recentProactive) ? Math.max(0, mi.recentProactive) : 0;
      const capacity = Math.max(0, Math.floor(laneLimits(LOVE_MATCH_LANE).weeklyCapacity - used));
      return loveMemberships(memberId, p, w.pack.geo.markets(w.cfg))
        .map(({ id, market }): Membership => ({ id, lane: LOVE_MATCH_LANE, side: "Peer", market, capacity }));
    },
    tags(w, entity) {
      const p = profilesOf(w).get(entity.memberId);
      return p ? loveTags(p) : { offers: [], seeks: [], interests: [] };
    },
    segment(w, entity) {
      const p = profilesOf(w).get(entity.memberId);
      return p ? loveSegmentOf(w, p, entity.market, o) : undefined;
    },
    standing(w, entity) {
      const p = profilesOf(w).get(entity.memberId);
      return p ? standingsOf(w).standing(p, entity.market) : UNKNOWN_LOVE_STANDING;
    },
    packValue(w, a, b) {
      const P = profilesOf(w), pa = P.get(a.memberId), pb = P.get(b.memberId);
      return pa && pb ? lovePackValue(pa, pb, o) : 0;
    },
    packBound(w, a, b) {
      const P = profilesOf(w), pa = P.get(a.memberId), pb = P.get(b.memberId);
      return pa && pb ? lovePackBound(pa, pb, o) : 0;
    },
    packClasses: {
      affinityCaps(w, profile) {
        const p = profilesOf(w).get(profile.memberId);
        return p && p.interests.length === profile.interests.length ? loveAffinityCaps(p, o) : undefined;
      },
      range(w, profile) {
        const p = profilesOf(w).get(profile.memberId);
        const limits = p && ageRangeOf(p, o);
        return p && limits ? { own: p.age, min: limits[0], max: limits[1] } : undefined;
      },
      of(w, entity) {
        const p = profilesOf(w).get(entity.memberId);
        return p ? lovePackClassKey(p) : 0;
      },
      cap(w, a, packClass, untouched) {
        const p = profilesOf(w).get(a.memberId);
        return p ? lovePackClassCap(p, packClass, untouched, o) : 0;
      },
    },
  };
}

export function loveCandidateCount(w: World, id: MemberId): number {
  const canonicalId = w.canonical(id);
  const profiles = w.match.profilesOf(canonicalId).filter(p => p.lane === LOVE_MATCH_LANE);
  return profiles.length ? profiles.reduce((n, p) => n + w.match.candidates(p).kept.length, 0) : Infinity;
}

const sharedEvidence = (p: LoveProfile, other: LoveProfile): string[] =>
  [...new Set(p.interests.filter(t => other.interests.includes(t)).flatMap(t => { const f = p.interestFacet.get(t); return f ? [f] : []; }))];

export function loveGenerators(o: LovePackOptions): GeneratorSpec[] {
  return [{
    name: LOVE_GENERATOR,
    run(ctx: GenCtx): Candidate[] {
      const w = ctx.w;
      const P = profilesOf(w);
      for (const id of w.ids) {
        if (w.match.profileIn(id, LOVE_MATCH_LANE)) continue;
        const reason = memberReason(w, id, LOVE);
        if (reason) countExclusion(ctx, reason);
      }
      const markets = w.pack.geo.markets(w.cfg);
      const homes = (x: MatchProfile, y: MatchProfile) => Number(x.id === x.memberId) + Number(y.id === y.memberId);
      const best = new Map<string, { x: MatchProfile; y: MatchProfile; px: LoveProfile; py: LoveProfile; value: number }>();
      for (const edge of w.match.edges(LOVE_MATCH_LANE)) {
        if (!Number.isFinite(edge.value)) continue;
        const x = w.match.profile(edge.a), y = w.match.profile(edge.b);
        const px = x && P.get(x.memberId), py = y && P.get(y.memberId);
        if (!x || !y || !px || !py || x.memberId === y.memberId) continue;
        if (!mutualMarkets(px, py, o, markets).some(m => m.market === x.market)) continue;
        const key = pairKey(x.memberId, y.memberId), cur = best.get(key);
        if (cur && ((cur.value - edge.value) || (homes(cur.x, cur.y) - homes(x, y)) || (cur.x.market <= x.market ? 1 : -1)) > 0) continue;
        best.set(key, { x, y, px, py, value: edge.value });
      }
      const out: Candidate[] = [];
      for (const [, { x, y, px, py, value }] of [...best].sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0))) {
        const [first, partner] = firstOf(px, py, w.now);
        const [firstProfile, partnerProfile]: [MatchProfile, MatchProfile] = first === px ? [x, y] : [y, x];
        const intent = w.get(first.id)?.intents.find(i => i.category === LOVE_LANE);
        out.push(pairCandidate(w, firstProfile, partnerProfile, value, {
          generator: LOVE_GENERATOR, kind: "intro", category: LOVE_LANE,
          roles: { [first.id]: "seeker", [partner.id]: "peer" }, format: "one_to_one",
          objective: `${loveActivity(first, partner).replace(/_/g, " ")} date`,
          ...(intent ? { anchor: { type: "intent" as const, id: intent.id } } : {}),
          preferredCity: x.market,
          channels: new Set(["geo", "prefs", "compat"]),
          evidence: { [first.id]: sharedEvidence(first, partner), [partner.id]: sharedEvidence(partner, first) },
          confidenceHint: 1,
        }));
      }
      return out;
    },
  }];
}
