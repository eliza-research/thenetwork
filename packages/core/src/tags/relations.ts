import { TAG_BY_ID, type TagLaneContext, type TagPolarity } from "./ontology.ts";

export type TagRelationKind = "broader" | "complements" | "conflicts_hard" | "conflicts_soft";

export interface TagRelationEdge {
  readonly src: string;
  readonly dst: string;
  readonly kind: TagRelationKind;
  readonly srcPolarity?: TagPolarity;
  readonly dstPolarity?: TagPolarity;
  readonly weightPm: number;
  readonly lanes?: readonly TagLaneContext[];
}

export interface TagAncestor {
  readonly tagId: string;
  readonly depth: 1 | 2 | 3;
  readonly decayPm: number;
}

export const TAG_RELATIONS: readonly TagRelationEdge[] = [
  // ---- broader (taxonomy DAG, depth <= 3) ----
  { src: "interest:bouldering", dst: "interest:climbing", kind: "broader", weightPm: 500 },
  { src: "interest:sport_climbing", dst: "interest:climbing", kind: "broader", weightPm: 500 },
  { src: "interest:climbing", dst: "interest:outdoors", kind: "broader", weightPm: 500 },
  { src: "interest:trail_running", dst: "interest:running", kind: "broader", weightPm: 500 },
  { src: "interest:marathon", dst: "interest:running", kind: "broader", weightPm: 500 },
  { src: "interest:running", dst: "interest:outdoors", kind: "broader", weightPm: 500 },
  { src: "interest:hiking", dst: "interest:outdoors", kind: "broader", weightPm: 500 },
  { src: "interest:cycling", dst: "interest:outdoors", kind: "broader", weightPm: 500 },
  { src: "interest:sailing", dst: "interest:outdoors", kind: "broader", weightPm: 500 },
  { src: "interest:camping", dst: "interest:outdoors", kind: "broader", weightPm: 500 },
  { src: "interest:backcountry_travel", dst: "interest:outdoors", kind: "broader", weightPm: 500 },
  { src: "interest:gardening", dst: "interest:outdoors", kind: "broader", weightPm: 500 },
  { src: "interest:tennis", dst: "interest:sports", kind: "broader", weightPm: 500 },
  { src: "interest:pickleball", dst: "interest:sports", kind: "broader", weightPm: 500 },
  { src: "interest:basketball", dst: "interest:sports", kind: "broader", weightPm: 500 },
  { src: "interest:soccer", dst: "interest:sports", kind: "broader", weightPm: 500 },
  { src: "interest:swimming", dst: "interest:sports", kind: "broader", weightPm: 500 },
  { src: "interest:rock_music", dst: "interest:music", kind: "broader", weightPm: 500 },
  { src: "interest:jazz", dst: "interest:music", kind: "broader", weightPm: 500 },
  { src: "interest:electronic_music", dst: "interest:music", kind: "broader", weightPm: 500 },
  { src: "interest:live_music", dst: "interest:music", kind: "broader", weightPm: 500 },
  { src: "interest:modular_synths", dst: "interest:electronic_music", kind: "broader", weightPm: 500 },
  { src: "music_type:indie_rock", dst: "music_type:rock", kind: "broader", weightPm: 500 },
  { src: "music_type:punk", dst: "music_type:rock", kind: "broader", weightPm: 500 },
  { src: "music_type:techno", dst: "music_type:electronic", kind: "broader", weightPm: 500 },
  { src: "music_type:house", dst: "music_type:electronic", kind: "broader", weightPm: 500 },
  { src: "music_type:ambient", dst: "music_type:electronic", kind: "broader", weightPm: 500 },
  { src: "music_type:rock", dst: "interest:music", kind: "broader", weightPm: 500 },
  { src: "music_type:electronic", dst: "interest:music", kind: "broader", weightPm: 500 },
  { src: "music_type:jazz", dst: "interest:music", kind: "broader", weightPm: 500 },
  { src: "music_type:hip_hop_rnb", dst: "interest:music", kind: "broader", weightPm: 500 },
  { src: "music_type:folk_acoustic", dst: "interest:music", kind: "broader", weightPm: 500 },
  { src: "music_type:classical", dst: "interest:music", kind: "broader", weightPm: 500 },
  { src: "music_type:latin_music", dst: "interest:music", kind: "broader", weightPm: 500 },
  { src: "art_type:film_photography", dst: "art_type:photography", kind: "broader", weightPm: 500 },
  { src: "art_type:street_photography", dst: "art_type:photography", kind: "broader", weightPm: 500 },
  { src: "art_type:photography", dst: "art_type:visual_art", kind: "broader", weightPm: 500 },
  { src: "art_type:illustration", dst: "art_type:visual_art", kind: "broader", weightPm: 500 },
  { src: "art_type:printmaking", dst: "art_type:visual_art", kind: "broader", weightPm: 500 },
  { src: "art_type:sculpture", dst: "art_type:visual_art", kind: "broader", weightPm: 500 },
  { src: "art_type:visual_art", dst: "interest:arts", kind: "broader", weightPm: 500 },
  { src: "interest:film", dst: "interest:arts", kind: "broader", weightPm: 500 },
  { src: "interest:ceramics", dst: "interest:arts", kind: "broader", weightPm: 500 },
  { src: "interest:painting", dst: "interest:arts", kind: "broader", weightPm: 500 },
  { src: "interest:photography", dst: "interest:arts", kind: "broader", weightPm: 500 },
  { src: "interest:theater", dst: "interest:arts", kind: "broader", weightPm: 500 },
  { src: "interest:dancing", dst: "interest:arts", kind: "broader", weightPm: 500 },
  { src: "interest:books", dst: "interest:ideas", kind: "broader", weightPm: 500 },
  { src: "interest:philosophy", dst: "interest:ideas", kind: "broader", weightPm: 500 },
  { src: "interest:writing", dst: "interest:ideas", kind: "broader", weightPm: 500 },
  { src: "interest:history_economics", dst: "interest:ideas", kind: "broader", weightPm: 500 },
  { src: "interest:ai", dst: "interest:tech", kind: "broader", weightPm: 500 },
  { src: "interest:climate_tech", dst: "interest:tech", kind: "broader", weightPm: 500 },
  { src: "interest:startups", dst: "interest:tech", kind: "broader", weightPm: 500 },
  { src: "interest:hardware", dst: "interest:tech", kind: "broader", weightPm: 500 },
  { src: "interest:robotics", dst: "interest:tech", kind: "broader", weightPm: 500 },
  { src: "interest:cooking", dst: "interest:food", kind: "broader", weightPm: 500 },
  { src: "interest:baking", dst: "interest:food", kind: "broader", weightPm: 500 },
  { src: "interest:fermentation", dst: "interest:food", kind: "broader", weightPm: 500 },
  { src: "interest:coffee", dst: "interest:food", kind: "broader", weightPm: 500 },
  { src: "interest:board_games", dst: "interest:play", kind: "broader", weightPm: 500 },
  { src: "interest:chess", dst: "interest:play", kind: "broader", weightPm: 500 },
  { src: "interest:tabletop_rpg", dst: "interest:play", kind: "broader", weightPm: 500 },
  { src: "interest:volunteering", dst: "interest:civic", kind: "broader", weightPm: 500 },
  { src: "interest:urbanism", dst: "interest:civic", kind: "broader", weightPm: 500 },
  { src: "interest:meditation", dst: "interest:wellness", kind: "broader", weightPm: 500 },
  { src: "interest:yoga", dst: "interest:wellness", kind: "broader", weightPm: 500 },
  { src: "skill:ml_engineering", dst: "skill:software_eng", kind: "broader", weightPm: 500 },
  { src: "skill:systems_engineer", dst: "skill:software_eng", kind: "broader", weightPm: 500 },
  { src: "skill:frontend_react", dst: "skill:software_eng", kind: "broader", weightPm: 500 },
  { src: "skill:backend_postgres", dst: "skill:software_eng", kind: "broader", weightPm: 500 },
  { src: "service_type:moving_help", dst: "service_type:home_services", kind: "broader", weightPm: 500 },
  { src: "service_type:furniture_assembly", dst: "service_type:home_services", kind: "broader", weightPm: 500 },
  { src: "service_type:handyman", dst: "service_type:home_services", kind: "broader", weightPm: 500 },
  { src: "service_type:house_cleaning", dst: "service_type:home_services", kind: "broader", weightPm: 500 },
  { src: "service_type:plumbing", dst: "service_type:home_services", kind: "broader", weightPm: 500 },
  { src: "service_type:electrical", dst: "service_type:home_services", kind: "broader", weightPm: 500 },
  { src: "housing_type:sublet", dst: "housing_type:short_term", kind: "broader", weightPm: 500 },
  { src: "housing_type:lease_takeover", dst: "housing_type:short_term", kind: "broader", weightPm: 500 },
  { src: "housing_type:private_room", dst: "housing_type:roommate", kind: "broader", weightPm: 500 },
  { src: "housing_type:shared_room", dst: "housing_type:roommate", kind: "broader", weightPm: 500 },
  { src: "pet:cat_allergy", dst: "pet:pet_allergy", kind: "broader", weightPm: 500 },
  { src: "pet:dog_allergy", dst: "pet:pet_allergy", kind: "broader", weightPm: 500 },
  { src: "love_preference:polyamorous", dst: "love_preference:non_monogamous", kind: "broader", weightPm: 500 },
  { src: "love_preference:open_relationship", dst: "love_preference:non_monogamous", kind: "broader", weightPm: 500 },
  { src: "love_preference:marriage_minded", dst: "love_preference:long_term", kind: "broader", weightPm: 500 },
  { src: "lifestyle:strict_sober", dst: "lifestyle:sober", kind: "broader", weightPm: 500 },
  { src: "lifestyle:sober", dst: "lifestyle:non_drinker", kind: "broader", weightPm: 500 },
  { src: "lifestyle:vegan", dst: "lifestyle:vegetarian", kind: "broader", weightPm: 500 },
  { src: "work_mode:remote_only", dst: "work_mode:remote", kind: "broader", weightPm: 500 },
  { src: "work_mode:in_person_only", dst: "work_mode:in_person", kind: "broader", weightPm: 500 },

  // ---- complements ----
  { src: "pet:has_dogs", dst: "pet:likes_dogs", kind: "complements", srcPolarity: "has", dstPolarity: "wants", weightPm: 850 },
  { src: "pet:has_dogs", dst: "pet:pet_friendly", kind: "complements", srcPolarity: "has", dstPolarity: "has", weightPm: 750 },
  { src: "pet:has_dogs", dst: "housing_type:pet_friendly", kind: "complements", srcPolarity: "has", dstPolarity: "offers", weightPm: 950, lanes: ["Housing", "Exchange"] },
  { src: "pet:has_cats", dst: "pet:likes_cats", kind: "complements", srcPolarity: "has", dstPolarity: "wants", weightPm: 850 },
  { src: "pet:has_cats", dst: "housing_type:pet_friendly", kind: "complements", srcPolarity: "has", dstPolarity: "offers", weightPm: 950, lanes: ["Housing", "Exchange"] },
  { src: "skill:drums", dst: "skill:guitar", kind: "complements", srcPolarity: "offers", dstPolarity: "offers", weightPm: 850, lanes: ["Friend", "Intro"] },
  { src: "skill:guitar", dst: "skill:bass", kind: "complements", srcPolarity: "offers", dstPolarity: "offers", weightPm: 800, lanes: ["Friend", "Intro"] },
  { src: "skill:vocals", dst: "skill:producer_mixer", kind: "complements", srcPolarity: "offers", dstPolarity: "offers", weightPm: 900, lanes: ["Friend", "Intro"] },
  { src: "job_type:technical_cofounder", dst: "job_type:gtm_cofounder", kind: "complements", srcPolarity: "offers", dstPolarity: "offers", weightPm: 950, lanes: ["Cofounder"] },
  { src: "job_type:technical_cofounder", dst: "job_type:product_cofounder", kind: "complements", srcPolarity: "offers", dstPolarity: "offers", weightPm: 900, lanes: ["Cofounder"] },
  { src: "job_type:technical_cofounder", dst: "job_type:design_cofounder", kind: "complements", srcPolarity: "offers", dstPolarity: "offers", weightPm: 900, lanes: ["Cofounder"] },

  // ---- conflicts_hard ----
  { src: "lifestyle:smokes", dst: "lifestyle:no_smoking", kind: "conflicts_hard", weightPm: 1000 },
  { src: "love_preference:monogamous", dst: "love_preference:non_monogamous", kind: "conflicts_hard", weightPm: 1000, lanes: ["Love"] },
  { src: "love_preference:wants_kids", dst: "love_preference:childfree", kind: "conflicts_hard", weightPm: 1000, lanes: ["Love"] },
  { src: "pet:has_cats", dst: "pet:cat_allergy", kind: "conflicts_hard", weightPm: 1000 },
  { src: "pet:has_dogs", dst: "pet:dog_allergy", kind: "conflicts_hard", weightPm: 1000 },
  { src: "pet:has_cats", dst: "pet:no_pets", kind: "conflicts_hard", weightPm: 1000 },
  { src: "pet:has_dogs", dst: "pet:no_pets", kind: "conflicts_hard", weightPm: 1000 },
  { src: "pet:has_other_pets", dst: "pet:no_pets", kind: "conflicts_hard", weightPm: 1000 },
  { src: "work_mode:remote_only", dst: "work_mode:in_person_only", kind: "conflicts_hard", weightPm: 1000 },
  { src: "lifestyle:strict_sober", dst: "lifestyle:heavy_drinker", kind: "conflicts_hard", weightPm: 1000 },
  { src: "lifestyle:420_friendly", dst: "lifestyle:no_420", kind: "conflicts_hard", weightPm: 1000, lanes: ["Love", "Housing"] },
  { src: "lifestyle:420_friendly", dst: "lifestyle:no_drugs", kind: "conflicts_hard", weightPm: 1000, lanes: ["Love", "Housing"] },

  // ---- conflicts_soft (weightPm = multiplicative attenuation permille) ----
  { src: "lifestyle:early_bird", dst: "lifestyle:night_owl", kind: "conflicts_soft", weightPm: 850, lanes: ["Love", "Friend", "Housing", "Exchange"] },
  { src: "love_preference:casual", dst: "love_preference:marriage_minded", kind: "conflicts_soft", weightPm: 600, lanes: ["Love"] },
  { src: "love_preference:casual", dst: "love_preference:long_term", kind: "conflicts_soft", weightPm: 650, lanes: ["Love"] },
  { src: "housing_type:furnished", dst: "housing_type:unfurnished", kind: "conflicts_soft", weightPm: 800, lanes: ["Housing", "Exchange"] },
];

function freezeEdge(edge: TagRelationEdge): TagRelationEdge {
  if (edge.lanes) Object.freeze(edge.lanes);
  return Object.freeze(edge);
}

function freezeReadonlySet<T>(source: Set<T>): ReadonlySet<T> {
  const view: ReadonlySet<T> = {
    get size() {
      return source.size;
    },
    has(value: T) {
      return source.has(value);
    },
    forEach(callbackfn: (value: T, value2: T, set: ReadonlySet<T>) => void, thisArg?: unknown) {
      source.forEach((value) => callbackfn.call(thisArg, value, value, view));
    },
    entries() {
      return source.entries();
    },
    keys() {
      return source.keys();
    },
    values() {
      return source.values();
    },
    [Symbol.iterator]() {
      return source[Symbol.iterator]();
    },
  };
  return Object.freeze(view);
}

for (const edge of TAG_RELATIONS) {
  if (!TAG_BY_ID.has(edge.src)) throw new Error(`unknown relation src tag: ${edge.src}`);
  if (!TAG_BY_ID.has(edge.dst)) throw new Error(`unknown relation dst tag: ${edge.dst}`);
  if (edge.src === edge.dst) throw new Error(`self relation on tag: ${edge.src}`);
  freezeEdge(edge);
}
Object.freeze(TAG_RELATIONS);

const PARENTS_BY = new Map<string, string[]>();
const CHILDREN_BY = new Map<string, string[]>();
const COMPLEMENTS_BY = new Map<string, TagRelationEdge[]>();
const HARD_CONFLICTS_BY = new Map<string, TagRelationEdge[]>();
const SOFT_CONFLICTS_BY = new Map<string, TagRelationEdge[]>();

const push = <K, V>(map: Map<K, V[]>, key: K, val: V) => {
  const list = map.get(key);
  if (list) list.push(val);
  else map.set(key, [val]);
};

for (const edge of TAG_RELATIONS) {
  if (edge.kind === "broader") {
    push(PARENTS_BY, edge.src, edge.dst);
    push(CHILDREN_BY, edge.dst, edge.src);
  } else if (edge.kind === "complements") {
    push(COMPLEMENTS_BY, edge.src, edge);
    push(COMPLEMENTS_BY, edge.dst, freezeEdge({
      ...edge,
      src: edge.dst,
      dst: edge.src,
      srcPolarity: edge.dstPolarity,
      dstPolarity: edge.srcPolarity,
    }));
  } else if (edge.kind === "conflicts_hard") {
    push(HARD_CONFLICTS_BY, edge.src, edge);
    push(HARD_CONFLICTS_BY, edge.dst, freezeEdge({ ...edge, src: edge.dst, dst: edge.src }));
  } else if (edge.kind === "conflicts_soft") {
    push(SOFT_CONFLICTS_BY, edge.src, edge);
    push(SOFT_CONFLICTS_BY, edge.dst, freezeEdge({ ...edge, src: edge.dst, dst: edge.src }));
  }
}

for (const list of COMPLEMENTS_BY.values()) Object.freeze(list);
for (const list of HARD_CONFLICTS_BY.values()) Object.freeze(list);
for (const list of SOFT_CONFLICTS_BY.values()) Object.freeze(list);

const DECAY_BY_DEPTH: Readonly<Record<1 | 2 | 3, number>> = Object.freeze({ 1: 500, 2: 250, 3: 100 });

const ANCESTORS_BY = new Map<string, readonly TagAncestor[]>();
const DESCENDANTS_BY = new Map<string, ReadonlySet<string>>();

function computeAncestors(start: string): readonly TagAncestor[] {
  const visited = new Map<string, 1 | 2 | 3>();
  const queue: { id: string; depth: number }[] = [{ id: start, depth: 0 }];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const parent of PARENTS_BY.get(cur.id) ?? []) {
      if (parent === start) throw new Error(`cycle detected in broader tag DAG at ${start}`);
      const nextDepth = cur.depth + 1;
      if (nextDepth > 3) throw new Error(`broader tag DAG depth > 3 from ${start} to ${parent}`);
      const d = nextDepth as 1 | 2 | 3;
      const existing = visited.get(parent);
      if (existing === undefined || d < existing) {
        visited.set(parent, d);
        queue.push({ id: parent, depth: nextDepth });
      }
    }
  }
  return Object.freeze(
    [...visited.entries()]
      .map(([tagId, depth]) => Object.freeze({ tagId, depth, decayPm: DECAY_BY_DEPTH[depth] }))
      .sort((a, b) => a.depth - b.depth || (a.tagId < b.tagId ? -1 : 1)),
  );
}

function computeDescendants(start: string): ReadonlySet<string> {
  const out = new Set<string>();
  const stack = [...(CHILDREN_BY.get(start) ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (out.has(cur)) continue;
    out.add(cur);
    for (const child of CHILDREN_BY.get(cur) ?? []) stack.push(child);
  }
  return freezeReadonlySet(out);
}

for (const id of TAG_BY_ID.keys()) {
  ANCESTORS_BY.set(id, computeAncestors(id));
  DESCENDANTS_BY.set(id, computeDescendants(id));
}

const EMPTY_ANCESTORS: readonly TagAncestor[] = Object.freeze([]);
const EMPTY_EDGES: readonly TagRelationEdge[] = Object.freeze([]);
const EMPTY_SET: ReadonlySet<string> = freezeReadonlySet(new Set());

function isNonBlankTag(tagId: unknown): tagId is string {
  return typeof tagId === "string" && tagId.trim().length > 0;
}

export function ancestorsOf(tagId: string): readonly TagAncestor[] {
  return ANCESTORS_BY.get(tagId) ?? EMPTY_ANCESTORS;
}

export function descendantsOf(tagId: string): ReadonlySet<string> {
  return DESCENDANTS_BY.get(tagId) ?? EMPTY_SET;
}

export function complementsOf(tagId: string): readonly TagRelationEdge[] {
  return COMPLEMENTS_BY.get(tagId) ?? EMPTY_EDGES;
}

export function hardConflictsOf(tagId: string): readonly TagRelationEdge[] {
  return HARD_CONFLICTS_BY.get(tagId) ?? EMPTY_EDGES;
}

export function softConflictsOf(tagId: string): readonly TagRelationEdge[] {
  return SOFT_CONFLICTS_BY.get(tagId) ?? EMPTY_EDGES;
}

export function tagSubsumes(broaderTagId: string, candidateTagId: string): boolean {
  if (!isNonBlankTag(broaderTagId) || !isNonBlankTag(candidateTagId)) return false;
  return broaderTagId === candidateTagId || descendantsOf(broaderTagId).has(candidateTagId);
}

export function hierarchyCreditPm(tagA: string, tagB: string): number {
  if (!isNonBlankTag(tagA) || !isNonBlankTag(tagB)) return 0;
  if (tagA === tagB) return 1000;
  for (const anc of ancestorsOf(tagA)) {
    if (anc.tagId === tagB) return anc.decayPm;
  }
  for (const anc of ancestorsOf(tagB)) {
    if (anc.tagId === tagA) return anc.decayPm;
  }
  const parentsA = PARENTS_BY.get(tagA);
  const parentsB = PARENTS_BY.get(tagB);
  if (parentsA && parentsB) {
    for (const p of parentsA) {
      if (parentsB.includes(p)) return 400;
    }
  }
  return 0;
}
