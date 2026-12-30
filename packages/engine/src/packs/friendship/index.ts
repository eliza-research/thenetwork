// The Friendship pack starts in NYC.
// The archived 2026-10-08 friendship pack report has the design, the simulator and the gate results.
import { getCity, type City } from "@thenetwork/core";
import { DEFAULT_ATTENTION } from "../../config.ts";
import { cityBucketGeo } from "../../geo.ts";
import type { AppPack, EligibilityPolicy, GeneratorSpec, GeoModel } from "../../pack.ts";
import { CONTRIBUTOR_ROLES } from "../../types.ts";
import { ACTIVITIES } from "../network/activities.ts";
import { networkConstraints } from "../network/ontology.ts";
import { objectivesFor, OBJECTIVES } from "../network/taxonomy.ts";
import { FRIENDSHIP_ACTIVITY, FRIENDSHIP_ASK_QUESTIONS, FRIENDSHIP_KIND_PHRASE, FRIENDSHIP_SAFE_FALLBACK, friendshipKindBits, friendshipProbeText } from "./copy.ts";
import { FRIENDSHIP_GENERATORS } from "./generators.ts";
import { FRIENDSHIP_CITY, FRIENDSHIP_EXCLUDED_ACTIVITIES, transitMinutesInCity, withinTransitTolerance } from "./geo.ts";
import { friendshipInfo } from "./info.ts";
import { FRIENDSHIP_CANDIDATE_POST_RULES, FRIENDSHIP_CANDIDATE_PRE_RULES, friendshipMemberRules, friendshipPairRules } from "./rules.ts";
import { friendshipVectors } from "./vectors.ts";

export const FRIENDSHIP_PACK_VERSION = "friendship-pack-0.1.0";

function deepFreezeClone<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof RegExp) return new RegExp(value.source, value.flags) as unknown as T;
  if (Array.isArray(value)) return Object.freeze(value.map(v => deepFreezeClone(v))) as unknown as T;
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    copy[k] = deepFreezeClone(v);
  }
  return Object.freeze(copy) as T;
}

function frozenReadonlySet<T>(values: Iterable<T>): ReadonlySet<T> {
  const backing = new Set<T>(values);
  const wrapper: ReadonlySet<T> = Object.freeze<ReadonlySet<T>>({
    get size() { return backing.size; },
    has: (value: T) => backing.has(value),
    forEach: (cb: (value: T, value2: T, set: ReadonlySet<T>) => void, thisArg?: unknown) => {
      backing.forEach((v, v2) => cb.call(thisArg, v, v2, wrapper));
    },
    entries: () => backing.entries(),
    keys: () => backing.keys(),
    values: () => backing.values(),
    [Symbol.iterator]: () => backing[Symbol.iterator](),
  });
  return wrapper;
}

export const friendshipGeo: GeoModel = {
  markets: cfg => {
    const out: City[] = [];
    const seen = new Set<City>();
    if (!Array.isArray(cfg?.cities)) return out;
    for (const c of cfg.cities) {
      if (typeof c === "string" && !seen.has(c as City) && !!getCity(c)) {
        seen.add(c as City);
        out.push(c as City);
      }
    }
    return out;
  },
  location: (w, id, start, end) => cityBucketGeo.location(w, id, start, end),
  overlap: (w, ids, start, end) => cityBucketGeo.overlap(w, ids, start, end),
  sharesArea: (w, ids, market, window) => cityBucketGeo.sharesArea(w, ids, market, window),
  pairReason: (w, a, b) => {
    const info = friendshipInfo(w);
    const ia = info.get(w.canonical(a)), ib = info.get(w.canonical(b));
    if (!ia?.home || !ib?.home) return null;
    if (ia.city && ib.city && ia.city !== ib.city) return null;
    const city = ia.city ?? ib.city ?? FRIENDSHIP_CITY;
    return withinTransitTolerance(transitMinutesInCity(city, ia.home, ib.home), ia.tolerance, ib.tolerance) ? null : "beyond_transit_tolerance";
  },
};

let elig: EligibilityPolicy | undefined;
const eligibility = (): EligibilityPolicy => (elig ??= Object.freeze({
  minMatchAge: 18,
  accountTiers: Object.freeze([Object.freeze({ minAge: 13, maxAge: 17, matchable: false, label: "personal agent (13-17)" })]),
  memberRules: friendshipMemberRules(),
  pairRules: friendshipPairRules(),
  candidatePreRules: FRIENDSHIP_CANDIDATE_PRE_RULES,
  candidatePostRules: FRIENDSHIP_CANDIDATE_POST_RULES,
}));

const FRIEND_OBJECTIVES = Object.freeze(OBJECTIVES.filter(o => !o.romance).map(o => deepFreezeClone(o)));
const FRIEND_LANES = Object.freeze([
  Object.freeze({ id: "social" as const, minors: "teenFriendship" as const }),
  Object.freeze({ id: "hobby" as const, minors: "teenFriendship" as const }),
]);
const FRIEND_WARM_EDGES = frozenReadonlySet(["would_interact_again", "enjoyed", "knows", "vouched_for", "invited_by"]);
const FRIEND_ACTIVITIES = Object.freeze(ACTIVITIES.filter(a => !FRIENDSHIP_EXCLUDED_ACTIVITIES.has(a.id)).map(a => deepFreezeClone(a)));

export const friendshipPack: AppPack = {
  id: "friendship",
  version: FRIENDSHIP_PACK_VERSION,
  ontology: {
    // No romance lane: Friendship never matches for love ("friends, not dates").
    lanes: FRIEND_LANES,
    contributorRoles: CONTRIBUTOR_ROLES,
    // Familiar = someone the member said they'd see again (or already knows); a bare "met" is not warm.
    warmEdges: FRIEND_WARM_EDGES,
    funnelProbe: { lane: "social", role: "peer" },
    objectives: FRIEND_OBJECTIVES,
    objectivesFor: (text, details, lane) => (lane === "romance" ? [] : objectivesFor(text, details, lane).filter(o => !o.romance)),
    constraints: b => ({ dealbreakers: networkConstraints(b).dealbreakers }),
    isHost: match => Array.isArray(match) && match.some(f => Array.isArray(f?.tags) && f.tags.some((t: unknown) => typeof t === "string" && t.toLowerCase() === "host")),
  },
  get eligibility(): EligibilityPolicy { return eligibility(); },
  geo: friendshipGeo,
  get generators(): readonly GeneratorSpec[] { return FRIENDSHIP_GENERATORS; },
  // One Friend membership per adult member (Peers; the band is the full range, so standing does not gate).
  vectors: friendshipVectors,
  scoring: {},
  selection: { askQuestions: FRIENDSHIP_ASK_QUESTIONS },
  consent: {
    // Activity-first anonymous probes; a pair is asked in parallel and named only on mutual yes; groups at quorum.
    default: { kind: "probe_first", order: "parallel", reveal: "confirm", anonymousProbe: true },
    byKind: { group: { kind: "group_rsvp", quorum: 3, lateJoinHours: 6 }, second_encounter: { kind: "probe_first", order: "parallel", reveal: "confirm", anonymousProbe: true } },
  },
  attention: {
    config: DEFAULT_ATTENTION,
    noWarmMentionLanes: [],
    itemGate: (_m, it) => (it.category === "romance" ? "romance_excluded" : null),
    probeAllowed: lane => lane !== "romance",
    laneActivity: FRIENDSHIP_ACTIVITY,
    probeText: (ctx, activity, a, ar) => friendshipProbeText(ctx, activity, a, ar),
  },
  explain: {
    facetPhrase: FRIENDSHIP_KIND_PHRASE,
    kindBits: (_w, c) => friendshipKindBits(c),
    safeFallback: FRIENDSHIP_SAFE_FALLBACK,
  },
  plans: { lane: "social", activities: FRIEND_ACTIVITIES },
};

export { FRIENDSHIP_PLANS, DEFAULT_FRIENDSHIP_POLICY, friendshipPartnerEligible, planFriendshipWeek, nextSameSlot, type FriendshipPolicy, type FriendshipPlan, type FriendshipWeek, type FriendshipWeekInput } from "./planner.ts";
export * from "./geo.ts";
export * from "./info.ts";
export { ROMANCE_FRAMING, friendshipProbeText } from "./copy.ts";
export { attendedGroup } from "./rules.ts";
export { FRIENDSHIP_ACTIVITY_TAGS, friendshipVectors } from "./vectors.ts";
