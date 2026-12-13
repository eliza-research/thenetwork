import {
  ALLOW_USER_STATED_CULTURAL_PREF,
  isTagAllowedInContext,
  TAG_BY_ID,
  type StructuredTagRecord,
  type TagLaneContext,
} from "./ontology.ts";
import {
  ancestorsOf,
  complementsOf,
  hardConflictsOf,
  hierarchyCreditPm,
  softConflictsOf,
  tagSubsumes,
} from "./relations.ts";

export interface EntityMask {
  readonly own: number;
  readonly accepts: number;
}

export interface TagIdfTable {
  readonly totalProfiles: number;
  readonly idfPm: ReadonlyMap<string, number>;
}

export interface DirectedTagAffinity {
  readonly scorePm: number;
  readonly hasStructured: boolean;
  readonly matchedTags: readonly string[];
}

export interface TagFilterOptions {
  readonly isMinorA?: boolean;
  readonly isMinorB?: boolean;
  readonly culturalOptIn?: boolean;
}

const MASK_UNKNOWN_BIT = 1;
const ALL_32 = 0xffffffff >>> 0;

// Word 0 bits (1..12): lifestyle, pets, dating relationship structure
const W0_MONOGAMOUS = 1 << 1;
const W0_NON_MONOGAMOUS = 1 << 2;
const W0_SMOKES = 1 << 3;
const W0_HAS_CATS = 1 << 4;
const W0_HAS_DOGS = 1 << 5;
const W0_HAS_OTHER_PETS = 1 << 6;
const W0_HEAVY_DRINKER = 1 << 7;
const W0_STRICT_SOBER = 1 << 8;
const W0_420_FRIENDLY = 1 << 9;
const W0_WANTS_KIDS = 1 << 10;
const W0_CHILDFREE = 1 << 11;
const W0_HAS_KIDS = 1 << 12;

// Word 1 bits (1..10): work_mode and housing_type
const W1_REMOTE_ONLY = 1 << 1;
const W1_IN_PERSON_ONLY = 1 << 2;
const W1_HYBRID = 1 << 3;
const W1_FURNISHED = 1 << 4;
const W1_UNFURNISHED = 1 << 5;
const W1_SHORT_TERM = 1 << 6;
const W1_LONG_TERM_LEASE = 1 << 7;
const W1_PET_FRIENDLY = 1 << 8;
const W1_ROOMMATE = 1 << 9;
const W1_STUDIO = 1 << 10;

const POSITIVE_OWN_POLARITIES = new Set(["has", "offers"]);
const SEEK_POLARITIES = new Set(["wants", "seeks"]);
const STRICT_MUST_HAVE_LANES: ReadonlySet<TagLaneContext> = new Set(["Hire", "Gig", "Housing", "Exchange"]);
const FHA_SERVICE_ANIMAL_ID = "pet:service_animal";

export function projectTagsForLane(
  tags: readonly StructuredTagRecord[],
  lane: TagLaneContext,
  isMinor = false,
  culturalOptIn: boolean = ALLOW_USER_STATED_CULTURAL_PREF,
): readonly StructuredTagRecord[] {
  if (tags.length === 0) return tags;
  return tags.filter(t =>
    isTagAllowedInContext(t.tagId, lane, t.filterMode, t.provenance, isMinor, culturalOptIn),
  );
}

export function buildTagBitmasks(
  tags: readonly StructuredTagRecord[],
  lane: TagLaneContext,
  isMinor = false,
  culturalOptIn: boolean = ALLOW_USER_STATED_CULTURAL_PREF,
): readonly [EntityMask, EntityMask] {
  const filtered = projectTagsForLane(tags, lane, isMinor, culturalOptIn);
  const hasServiceAnimal = filtered.some(t => t.tagId === FHA_SERVICE_ANIMAL_ID && POSITIVE_OWN_POLARITIES.has(t.polarity));
  let own0 = 0;
  let acc0 = ALL_32;
  let own1 = 0;
  let acc1 = ALL_32;

  for (const t of filtered) {
    const id = t.tagId;
    const isOwn = POSITIVE_OWN_POLARITIES.has(t.polarity);
    const isHardAvoid = t.polarity === "avoids" && t.filterMode === "hard";

    if (isOwn) {
      if (id === "dating_preference:monogamous") { own0 |= W0_MONOGAMOUS; acc0 &= ~W0_NON_MONOGAMOUS; }
      else if (tagSubsumes("dating_preference:non_monogamous", id)) { own0 |= W0_NON_MONOGAMOUS; acc0 &= ~W0_MONOGAMOUS; }
      else if (id === "lifestyle:smokes") own0 |= W0_SMOKES;
      else if (id === "lifestyle:no_smoking" && t.filterMode === "hard") acc0 &= ~W0_SMOKES;
      else if (id === "pet:has_cats" && !hasServiceAnimal) own0 |= W0_HAS_CATS;
      else if (id === "pet:has_dogs" && !hasServiceAnimal) own0 |= W0_HAS_DOGS;
      else if (id === "pet:has_other_pets" && !hasServiceAnimal) own0 |= W0_HAS_OTHER_PETS;
      else if (id === "pet:cat_allergy") acc0 &= ~W0_HAS_CATS;
      else if (id === "pet:dog_allergy") acc0 &= ~W0_HAS_DOGS;
      else if (id === "pet:pet_allergy") acc0 &= ~(W0_HAS_CATS | W0_HAS_DOGS | W0_HAS_OTHER_PETS);
      else if (id === "pet:no_pets" && t.filterMode === "hard") acc0 &= ~(W0_HAS_CATS | W0_HAS_DOGS | W0_HAS_OTHER_PETS);
      else if (id === "lifestyle:heavy_drinker") own0 |= W0_HEAVY_DRINKER;
      else if (id === "lifestyle:strict_sober") { own0 |= W0_STRICT_SOBER; acc0 &= ~W0_HEAVY_DRINKER; }
      else if (id === "lifestyle:420_friendly") own0 |= W0_420_FRIENDLY;
      else if ((id === "lifestyle:no_420" || id === "lifestyle:no_drugs") && t.filterMode === "hard") acc0 &= ~W0_420_FRIENDLY;
      else if (id === "dating_preference:wants_kids") { own0 |= W0_WANTS_KIDS; acc0 &= ~W0_CHILDFREE; }
      else if (id === "dating_preference:childfree") { own0 |= W0_CHILDFREE; acc0 &= ~W0_WANTS_KIDS; }
      else if (id === "dating_preference:has_kids") own0 |= W0_HAS_KIDS;
      else if (id === "work_mode:remote_only") { own1 |= W1_REMOTE_ONLY; acc1 &= ~W1_IN_PERSON_ONLY; }
      else if (id === "work_mode:in_person_only") { own1 |= W1_IN_PERSON_ONLY; acc1 &= ~W1_REMOTE_ONLY; }
      else if (id === "work_mode:hybrid") own1 |= W1_HYBRID;
      else if (id === "housing_type:furnished") own1 |= W1_FURNISHED;
      else if (id === "housing_type:unfurnished") own1 |= W1_UNFURNISHED;
      else if (tagSubsumes("housing_type:short_term", id)) own1 |= W1_SHORT_TERM;
      else if (id === "housing_type:long_term_lease") own1 |= W1_LONG_TERM_LEASE;
      else if (id === "housing_type:pet_friendly") own1 |= W1_PET_FRIENDLY;
      else if (tagSubsumes("housing_type:roommate", id)) own1 |= W1_ROOMMATE;
      else if (id === "housing_type:studio") own1 |= W1_STUDIO;
    }

    if (isHardAvoid) {
      if (id === "lifestyle:smokes" || id === "lifestyle:no_smoking") acc0 &= ~W0_SMOKES;
      else if (id === "pet:has_cats" || id === "pet:cat_allergy") acc0 &= ~W0_HAS_CATS;
      else if (id === "pet:has_dogs" || id === "pet:dog_allergy") acc0 &= ~W0_HAS_DOGS;
      else if (id === "pet:no_pets" || id === "pet:pet_allergy") acc0 &= ~(W0_HAS_CATS | W0_HAS_DOGS | W0_HAS_OTHER_PETS);
      else if (id === "lifestyle:420_friendly" || id === "lifestyle:no_420" || id === "lifestyle:no_drugs") acc0 &= ~W0_420_FRIENDLY;
      else if (id === "dating_preference:non_monogamous") acc0 &= ~W0_NON_MONOGAMOUS;
      else if (id === "dating_preference:monogamous") acc0 &= ~W0_MONOGAMOUS;
      else if (id === "dating_preference:has_kids") acc0 &= ~W0_HAS_KIDS;
      else if (id === "dating_preference:wants_kids") acc0 &= ~W0_WANTS_KIDS;
      else if (id === "dating_preference:childfree") acc0 &= ~W0_CHILDFREE;
      else if (id === "work_mode:in_person_only") acc1 &= ~W1_IN_PERSON_ONLY;
      else if (id === "work_mode:remote_only") acc1 &= ~W1_REMOTE_ONLY;
    }

    if (SEEK_POLARITIES.has(t.polarity) && t.filterMode === "hard") {
      if (id === "dating_preference:monogamous") acc0 &= ~W0_NON_MONOGAMOUS;
      else if (tagSubsumes("dating_preference:non_monogamous", id)) acc0 &= ~W0_MONOGAMOUS;
      else if (id === "dating_preference:wants_kids") acc0 &= ~W0_CHILDFREE;
      else if (id === "dating_preference:childfree") acc0 &= ~W0_WANTS_KIDS;
      else if (id === "work_mode:remote_only") acc1 &= ~W1_IN_PERSON_ONLY;
      else if (id === "work_mode:in_person_only") acc1 &= ~W1_REMOTE_ONLY;
    }
  }

  // Bit 0 (UNKNOWN) stays set in own whenever a word carries no exclusive conflict bit, and stays set in accepts
  // so masks are always a sound superset of evaluateTagHardFilters (spec/candidateSearch.md).
  const w0: EntityMask = { own: ((own0 === 0 ? MASK_UNKNOWN_BIT : own0 | MASK_UNKNOWN_BIT) >>> 0), accepts: (acc0 | MASK_UNKNOWN_BIT) >>> 0 };
  const w1: EntityMask = { own: ((own1 === 0 ? MASK_UNKNOWN_BIT : own1 | MASK_UNKNOWN_BIT) >>> 0), accepts: (acc1 | MASK_UNKNOWN_BIT) >>> 0 };

  // When a member has an exclusive bit that the partner cleared, remove UNKNOWN from own ONLY for single-trait exact rejections:
  const finalOwn0 = (own0 & (W0_MONOGAMOUS | W0_NON_MONOGAMOUS | W0_SMOKES | W0_HAS_CATS | W0_HAS_DOGS | W0_HEAVY_DRINKER | W0_420_FRIENDLY)) !== 0
    ? (own0 >>> 0)
    : w0.own;
  const finalOwn1 = (own1 & (W1_REMOTE_ONLY | W1_IN_PERSON_ONLY)) !== 0
    ? (own1 >>> 0)
    : w1.own;

  return [
    { own: finalOwn0, accepts: w0.accepts },
    { own: finalOwn1, accepts: w1.accepts },
  ];
}

export function tagMasksAdmit(
  a: readonly [EntityMask, EntityMask],
  b: readonly [EntityMask, EntityMask],
): boolean {
  const ab = ((a[0].accepts & b[0].own) !== 0) && ((a[1].accepts & b[1].own) !== 0);
  if (!ab) return false;
  return ((b[0].accepts & a[0].own) !== 0) && ((b[1].accepts & a[1].own) !== 0);
}

function edgeActiveInLane(lanes: readonly TagLaneContext[] | undefined, lane: TagLaneContext): boolean {
  return !lanes || lanes.length === 0 || lanes.includes(lane);
}

function partnerSatisfiesTag(
  requiredTagId: string,
  partnerOwn: readonly StructuredTagRecord[],
  lane: TagLaneContext,
): boolean {
  for (const p of partnerOwn) {
    if (tagSubsumes(requiredTagId, p.tagId)) return true;
  }
  for (const edge of complementsOf(requiredTagId)) {
    if (!edgeActiveInLane(edge.lanes, lane)) continue;
    for (const p of partnerOwn) {
      if (tagSubsumes(edge.dst, p.tagId)) return true;
    }
  }
  return false;
}

function isFhaServiceAnimalExempt(
  avoidTagId: string,
  partnerTagId: string,
  partnerHasServiceAnimal: boolean,
  lane: TagLaneContext,
): boolean {
  if (!partnerHasServiceAnimal) return false;
  if (avoidTagId === "pet:no_pets") return true;
  if ((lane === "Housing" || lane === "Exchange") && (
    avoidTagId === "pet:has_dogs"
    || avoidTagId === "pet:has_cats"
    || avoidTagId === "pet:has_other_pets"
  )) {
    return partnerTagId === FHA_SERVICE_ANIMAL_ID
      || partnerTagId === "pet:has_dogs"
      || partnerTagId === "pet:has_cats"
      || partnerTagId === "pet:has_other_pets";
  }
  return false;
}

function checkDirectionalHardFilters(
  seeker: readonly StructuredTagRecord[],
  partner: readonly StructuredTagRecord[],
  lane: TagLaneContext,
): string | null {
  const partnerOwn = partner.filter(t => POSITIVE_OWN_POLARITIES.has(t.polarity));
  const partnerAll = partner;
  const partnerHasServiceAnimal = partnerOwn.some(p => p.tagId === FHA_SERVICE_ANIMAL_ID);
  const seekerHasServiceAnimal = seeker.some(s => s.tagId === FHA_SERVICE_ANIMAL_ID && POSITIVE_OWN_POLARITIES.has(s.polarity));
  const strictLane = STRICT_MUST_HAVE_LANES.has(lane);

  for (const s of seeker) {
    // 1. Hard must-not-have (avoids)
    if (s.polarity === "avoids" && s.filterMode === "hard") {
      for (const p of partnerOwn) {
        if (isFhaServiceAnimalExempt(s.tagId, p.tagId, partnerHasServiceAnimal, lane)) continue;
        if (tagSubsumes(s.tagId, p.tagId)) return "tag_must_not_have";
      }
    }

    // 2. Hard must-have (wants / seeks)
    if (SEEK_POLARITIES.has(s.polarity) && s.filterMode === "hard") {
      const satisfied = partnerSatisfiesTag(s.tagId, partnerOwn, lane);
      if (!satisfied) {
        if (strictLane || s.facet === "language") return "tag_must_have_missing";
        const partnerSameFacet = partnerOwn.some(p => p.facet === s.facet);
        if (partnerSameFacet) return "tag_must_have_missing";
      }
    }

    // General pet allergy also hard-conflicts with other-pet owners. There is no
    // has_other_pets -> pet_allergy relation edge: cat_allergy/dog_allergy have
    // pet_allergy as a broader ancestor, so such an edge would make a species-
    // specific allergy reject other-pet owners too.
    if (s.tagId === "pet:pet_allergy" && (s.polarity === "has" || s.polarity === "avoids")) {
      for (const p of partnerOwn) {
        if (p.tagId === "pet:has_other_pets") return "tag_hard_conflict";
      }
    }

    // 3. Hard conflict edges (including ancestor closure)
    const sIds = [s.tagId, ...ancestorsOf(s.tagId).map(a => a.tagId)];
    for (const sid of sIds) {
      for (const edge of hardConflictsOf(sid)) {
        if (!edgeActiveInLane(edge.lanes, lane)) continue;
        if (s.polarity === "avoids" && sid === "lifestyle:smokes") continue;
        for (const p of partnerAll) {
          if (p.polarity === "avoids" && edge.dst === "lifestyle:smokes") continue;
          if (isFhaServiceAnimalExempt(sid, p.tagId, partnerHasServiceAnimal, lane)) continue;
          if (isFhaServiceAnimalExempt(edge.dst, s.tagId, seekerHasServiceAnimal, lane)) continue;
          if (partnerHasServiceAnimal && (sid === "pet:no_pets" || edge.dst === "pet:no_pets")) continue;
          if (seekerHasServiceAnimal && (p.tagId === "pet:no_pets" || edge.dst === "pet:no_pets")) continue;
          const pIds = [p.tagId, ...ancestorsOf(p.tagId).map(a => a.tagId)];
          const generalPetAllergy = p.tagId === "pet:pet_allergy"
            && (edge.dst === "pet:cat_allergy" || edge.dst === "pet:dog_allergy");
          if (!pIds.includes(edge.dst) && !generalPetAllergy) continue;
          const pIsSelfAvoidanceTag = p.tagId.includes("no_") || p.tagId.includes("allergy");
          const sIsSelfAvoidanceTag = s.tagId.includes("no_") || s.tagId.includes("allergy");
          if (p.polarity === "avoids" && !pIsSelfAvoidanceTag) continue;
          if (s.polarity === "avoids" && !sIsSelfAvoidanceTag) continue;
          return "tag_hard_conflict";
        }
      }
    }
  }
  return null;
}

export function evaluateTagHardFilters(
  aTags: readonly StructuredTagRecord[],
  bTags: readonly StructuredTagRecord[],
  lane: TagLaneContext,
  opts: TagFilterOptions = {},
): string | null {
  if (aTags.length === 0 && bTags.length === 0) return null;
  const culturalOptIn = opts.culturalOptIn ?? ALLOW_USER_STATED_CULTURAL_PREF;
  const a = projectTagsForLane(aTags, lane, opts.isMinorA === true, culturalOptIn);
  const b = projectTagsForLane(bTags, lane, opts.isMinorB === true, culturalOptIn);
  if (a.length === 0 && b.length === 0) return null;
  return checkDirectionalHardFilters(a, b, lane) ?? checkDirectionalHardFilters(b, a, lane);
}

export function tagIdfPm(df: number, n: number, staticPriorPm = 500): number {
  if (n < 20) return Math.max(200, Math.min(1000, Math.round(staticPriorPm)));
  const raw = Math.floor(250 * Math.log(1 + n / (1 + Math.max(0, df))));
  return Math.max(200, Math.min(1000, raw));
}

export function buildTagIdfTable(
  memberTagLists: readonly (readonly StructuredTagRecord[])[],
  lane: TagLaneContext,
): TagIdfTable {
  const n = memberTagLists.length;
  const df = new Map<string, number>();
  for (const list of memberTagLists) {
    const seen = new Set<string>();
    for (const rec of list) {
      if (!isTagAllowedInContext(rec.tagId, lane, rec.filterMode, rec.provenance, false)) continue;
      seen.add(rec.tagId);
      for (const anc of ancestorsOf(rec.tagId)) seen.add(anc.tagId);
    }
    for (const id of seen) df.set(id, (df.get(id) ?? 0) + 1);
  }
  const idfPm = new Map<string, number>();
  for (const [id, count] of df) {
    const prior = TAG_BY_ID.get(id)?.defaultIdfPm ?? 500;
    idfPm.set(id, tagIdfPm(count, n, prior));
  }
  return { totalProfiles: n, idfPm };
}

function provenanceWeightPm(t: StructuredTagRecord): number {
  const base = t.provenance === "vouched" || t.provenance === "explicit_user" || t.provenance === "connected_source" ? 1000 : 700;
  return Math.max(500, Math.min(1000, Math.floor((base * Math.max(500, t.confidencePm)) / 1000)));
}

export function directedTagAffinityPm(
  aTags: readonly StructuredTagRecord[],
  bTags: readonly StructuredTagRecord[],
  idfTable: TagIdfTable | undefined,
  lane: TagLaneContext,
  opts: TagFilterOptions = {},
): DirectedTagAffinity {
  const culturalOptIn = opts.culturalOptIn ?? ALLOW_USER_STATED_CULTURAL_PREF;
  const a = projectTagsForLane(aTags, lane, opts.isMinorA === true, culturalOptIn).filter(t => t.polarity !== "avoids");
  const b = projectTagsForLane(bTags, lane, opts.isMinorB === true, culturalOptIn).filter(t => t.polarity !== "avoids");
  if (a.length === 0 || b.length === 0) {
    return { scorePm: 0, hasStructured: false, matchedTags: [] };
  }

  let weightTotal = 0;
  let weightedScore = 0;
  const matchedTags: string[] = [];

  for (const sa of a) {
    const idf = idfTable?.idfPm.get(sa.tagId) ?? TAG_BY_ID.get(sa.tagId)?.defaultIdfPm ?? 500;
    const w = Math.max(1, Math.floor((idf * provenanceWeightPm(sa)) / 1000));
    weightTotal += w;

    let bestCredit = 0;
    for (const sb of b) {
      let credit = hierarchyCreditPm(sa.tagId, sb.tagId);
      // Two-sided seeks <-> offers gets full credit; same-polarity seeks vs seeks gets none on two-sided facets
      if (sa.polarity === "seeks" && sb.polarity === "seeks") credit = 0;
      if (sa.polarity === "offers" && sb.polarity === "offers" && (lane === "Hire" || lane === "Gig" || lane === "Exchange" || lane === "Housing")) {
        credit = 0;
      }
      if (credit > bestCredit) bestCredit = credit;
    }

    // Check complementary edges
    for (const edge of complementsOf(sa.tagId)) {
      if (!edgeActiveInLane(edge.lanes, lane)) continue;
      if (edge.srcPolarity && SEEK_POLARITIES.has(sa.polarity) && !SEEK_POLARITIES.has(edge.srcPolarity)) continue;
      for (const sb of b) {
        if (tagSubsumes(edge.dst, sb.tagId) && !(edge.dstPolarity && SEEK_POLARITIES.has(sb.polarity) && !SEEK_POLARITIES.has(edge.dstPolarity)) && edge.weightPm > bestCredit) {
          bestCredit = edge.weightPm;
        }
      }
    }

    if (bestCredit > 0) {
      weightedScore += w * bestCredit;
      if (!matchedTags.includes(sa.tagId)) matchedTags.push(sa.tagId);
    }
  }

  let scorePm = weightTotal > 0 ? Math.floor(weightedScore / weightTotal) : 0;

  // Soft-conflict attenuation with floor 500 permille (never silently vetoes)
  let softMult = 1000;
  for (const sa of a) {
    for (const edge of softConflictsOf(sa.tagId)) {
      if (!edgeActiveInLane(edge.lanes, lane)) continue;
      if (b.some(sb => tagSubsumes(edge.dst, sb.tagId))) {
        softMult = Math.max(500, Math.floor((softMult * edge.weightPm) / 1000));
      }
    }
  }
  scorePm = Math.max(0, Math.min(1000, Math.floor((scorePm * softMult) / 1000)));

  return { scorePm, hasStructured: true, matchedTags: matchedTags.sort() };
}

export const TAG_DELTA_CAP_BY_LANE: Readonly<Record<TagLaneContext, number>> = {
  Friend: 120,
  Intro: 120,
  Mentor: 120,
  Invest: 120,
  Date: 80,
  Hire: 80,
  Gig: 80,
  Cofounder: 80,
  Exchange: 1000,
  Housing: 1000,
};

export function boundedTagDeltaPm(affinity: DirectedTagAffinity, lane: TagLaneContext): number {
  if (!affinity.hasStructured) return 0;
  const cap = TAG_DELTA_CAP_BY_LANE[lane];
  return Math.max(0, Math.min(cap, Math.floor((affinity.scorePm * cap) / 1000)));
}

export function tagComplementPostings(
  tags: readonly StructuredTagRecord[],
  lane: TagLaneContext,
  isMinor = false,
): { readonly offers: readonly string[]; readonly seeks: readonly string[] } {
  const filtered = projectTagsForLane(tags, lane, isMinor);
  const offers = new Set<string>();
  const seeks = new Set<string>();
  for (const t of filtered) {
    if (t.polarity === "offers") offers.add(`comp:direct:${t.tagId}`);
    if (t.polarity === "seeks") seeks.add(`comp:direct:${t.tagId}`);
    if (t.facet === "language") {
      if (t.polarity === "has" || t.polarity === "offers") offers.add(`comp:lang:${t.tagId}`);
      if (t.polarity === "wants" || t.polarity === "seeks") seeks.add(`comp:lang:${t.tagId}`);
    }
    for (const edge of complementsOf(t.tagId)) {
      if (!edgeActiveInLane(edge.lanes, lane)) continue;
      const pairTok = edge.src < edge.dst ? `comp:${edge.src}<>${edge.dst}` : `comp:${edge.dst}<>${edge.src}`;
      if (POSITIVE_OWN_POLARITIES.has(t.polarity)) offers.add(pairTok);
      if (SEEK_POLARITIES.has(t.polarity) || edge.srcPolarity === edge.dstPolarity) seeks.add(pairTok);
    }
  }
  return { offers: [...offers].sort(), seeks: [...seeks].sort() };
}
