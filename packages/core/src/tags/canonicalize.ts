import {
  TAG_BY_ID,
  TAG_ONTOLOGY,
  type TagFacetSlug,
  type TagFilterMode,
  type TagPolarity,
} from "./ontology.ts";

export interface AliasTarget {
  readonly tagId: string;
  readonly defaultPolarity?: TagPolarity;
  readonly defaultFilter?: TagFilterMode;
}

// A leet character standing for a letter: 0 for o, 1 for i, 3 for e, 4 for a,
// 5 for s, 7 for t, @ for a, $ for s, ! for i, and the rest of the usual set.
const LEET_TO_LETTER: Readonly<Record<string, string>> = {
  "0": "o",
  "1": "i",
  "2": "z",
  "3": "e",
  "4": "a",
  "5": "s",
  "6": "g",
  "7": "t",
  "8": "b",
  "9": "g",
  "@": "a",
  "$": "s",
  "!": "i",
};

// Fold a leet spelling back to its letters, but only for a leet character
// flanked by letters on both sides ("w1ne" -> "wine", "c0ffee" -> "coffee",
// "v3g@n" -> "vegan"). The flanking rule keeps digit aliases ("1br", "a24",
// "35mm", "no 420"), trailing punctuation ("wine!") and doubled leet
// ("l33t") exactly as they are.
function foldLeetSpelling(folded: string): string {
  let out = "";
  for (let i = 0; i < folded.length; i++) {
    const ch = folded[i]!;
    const letter = LEET_TO_LETTER[ch];
    const prev = folded[i - 1];
    const next = folded[i + 1];
    out +=
      letter && prev && next && /[a-z]/.test(prev) && /[a-z]/.test(next)
        ? letter
        : ch;
  }
  return out;
}

export function normalizeTagPhrase(raw: string): string {
  const folded = raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/æ/g, "ae")
    .replace(/œ/g, "oe")
    .replace(/ø/g, "o")
    .replace(/đ/g, "d")
    .replace(/ł/g, "l")
    .replace(/þ/g, "th")
    .replace(/ð/g, "d")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]+/g, "")
    .replace(/[‘’ʼ`´]/g, "'")
    .replace(/&/g, " and ");
  return foldLeetSpelling(folded)
    .replace(/[^a-z0-9'+]+/g, " ")
    .trim();
}

const CURATED_ALIASES: readonly [string, AliasTarget][] = [
  // Interests & hobbies
  ["boulder", { tagId: "interest:bouldering" }],
  ["bouldering", { tagId: "interest:bouldering" }],
  ["rock climbing", { tagId: "interest:climbing" }],
  ["climbing gym", { tagId: "interest:climbing" }],
  ["trail run", { tagId: "interest:trail_running" }],
  ["marathons", { tagId: "interest:marathon" }],
  ["half marathon", { tagId: "interest:marathon" }],
  ["jogging", { tagId: "interest:running" }],
  ["runners", { tagId: "interest:running" }],
  ["bike rides", { tagId: "interest:cycling" }],
  ["biking", { tagId: "interest:cycling" }],
  ["pickup basketball", { tagId: "interest:basketball" }],
  ["hoops", { tagId: "interest:basketball" }],
  ["pottery", { tagId: "interest:ceramics" }],
  ["wheel throwing", { tagId: "interest:ceramics" }],
  ["movies", { tagId: "interest:film" }],
  ["cinema", { tagId: "interest:film" }],
  ["a24", { tagId: "interest:film" }],
  ["letterboxd", { tagId: "interest:film" }],
  ["reading", { tagId: "interest:books" }],
  ["novels", { tagId: "interest:books" }],
  ["machine learning", { tagId: "interest:ai" }],
  ["artificial intelligence", { tagId: "interest:ai" }],
  ["natural wine", { tagId: "interest:wine" }],
  ["specialty coffee", { tagId: "interest:coffee" }],
  ["pour over", { tagId: "interest:coffee" }],
  ["board game", { tagId: "interest:board_games" }],
  ["catan", { tagId: "interest:board_games" }],
  ["dnd", { tagId: "interest:tabletop_rpg" }],
  ["dungeons and dragons", { tagId: "interest:tabletop_rpg" }],
  ["houseplants", { tagId: "interest:gardening" }],
  ["sourdough", { tagId: "interest:fermentation" }],
  ["modular synth", { tagId: "interest:modular_synths" }],
  ["modular synthesizers", { tagId: "interest:modular_synths" }],

  // Work modes
  ["onsite", { tagId: "work_mode:in_person" }],
  ["on site", { tagId: "work_mode:in_person" }],
  ["in office", { tagId: "work_mode:in_person" }],
  ["in person", { tagId: "work_mode:in_person" }],
  ["work from home", { tagId: "work_mode:remote" }],
  ["wfh", { tagId: "work_mode:remote" }],
  ["fully remote", { tagId: "work_mode:remote_only" }],
  ["remote only", { tagId: "work_mode:remote_only", defaultFilter: "hard" }],
  ["onsite only", { tagId: "work_mode:in_person_only", defaultFilter: "hard" }],
  ["in person only", { tagId: "work_mode:in_person_only", defaultFilter: "hard" }],

  // Jobs / gigs / cofounders / services
  ["full time", { tagId: "job_type:full_time" }],
  ["part time", { tagId: "job_type:part_time" }],
  ["technical co founder", { tagId: "job_type:technical_cofounder" }],
  ["business cofounder", { tagId: "job_type:gtm_cofounder" }],
  ["commercial cofounder", { tagId: "job_type:gtm_cofounder" }],
  ["freelance", { tagId: "gig_type:freelance_project" }],
  ["side gig", { tagId: "gig_type:one_off_task" }],
  ["movers", { tagId: "service_type:moving_help" }],
  ["ikea assembly", { tagId: "service_type:furniture_assembly" }],
  ["dog walker", { tagId: "service_type:dog_walking" }],
  ["dog sitter", { tagId: "service_type:pet_sitting" }],
  ["cat sitter", { tagId: "service_type:pet_sitting" }],
  ["plumber", { tagId: "service_type:plumbing" }],
  ["electrician", { tagId: "service_type:electrical" }],

  // Housing
  ["studio apt", { tagId: "housing_type:studio" }],
  ["1br", { tagId: "housing_type:1br" }],
  ["1 br", { tagId: "housing_type:1br" }],
  ["one bedroom", { tagId: "housing_type:1br" }],
  ["1 bed", { tagId: "housing_type:1br" }],
  ["2br", { tagId: "housing_type:2br" }],
  ["2 br", { tagId: "housing_type:2br" }],
  ["two bedroom", { tagId: "housing_type:2br" }],
  ["3br", { tagId: "housing_type:3br_plus" }],
  ["housemate", { tagId: "housing_type:roommate" }],
  ["roommates", { tagId: "housing_type:roommate" }],
  ["sublease", { tagId: "housing_type:sublet" }],
  ["subletting", { tagId: "housing_type:sublet", defaultPolarity: "offers" }],
  ["co living", { tagId: "housing_type:coliving" }],
  ["in unit laundry", { tagId: "housing_type:laundry_in_unit" }],
  ["pet friendly", { tagId: "housing_type:pet_friendly" }],

  // Pets
  ["dog owner", { tagId: "pet:has_dogs", defaultPolarity: "has" }],
  ["have a dog", { tagId: "pet:has_dogs", defaultPolarity: "has" }],
  ["have dogs", { tagId: "pet:has_dogs", defaultPolarity: "has" }],
  ["dog lover", { tagId: "pet:likes_dogs", defaultPolarity: "wants" }],
  ["love dogs", { tagId: "pet:likes_dogs", defaultPolarity: "wants" }],
  ["cat owner", { tagId: "pet:has_cats", defaultPolarity: "has" }],
  ["have a cat", { tagId: "pet:has_cats", defaultPolarity: "has" }],
  ["have cats", { tagId: "pet:has_cats", defaultPolarity: "has" }],
  ["cat lover", { tagId: "pet:likes_cats", defaultPolarity: "wants" }],
  ["love cats", { tagId: "pet:likes_cats", defaultPolarity: "wants" }],
  ["allergic to cats", { tagId: "pet:cat_allergy", defaultPolarity: "avoids", defaultFilter: "hard" }],
  ["allergic to dogs", { tagId: "pet:dog_allergy", defaultPolarity: "avoids", defaultFilter: "hard" }],
  ["allergic to pets", { tagId: "pet:pet_allergy", defaultPolarity: "avoids", defaultFilter: "hard" }],
  ["no pets allowed", { tagId: "pet:no_pets", defaultPolarity: "avoids", defaultFilter: "hard" }],
  ["service dog", { tagId: "pet:service_animal", defaultPolarity: "has" }],
  ["guide dog", { tagId: "pet:service_animal", defaultPolarity: "has" }],
  ["assistance animal", { tagId: "pet:service_animal", defaultPolarity: "has" }],

  // Love preferences
  ["monogamy", { tagId: "love_preference:monogamous" }],
  ["monogamous", { tagId: "love_preference:monogamous" }],
  ["enm", { tagId: "love_preference:non_monogamous" }],
  ["non monogamous", { tagId: "love_preference:non_monogamous" }],
  ["ethical non monogamy", { tagId: "love_preference:non_monogamous" }],
  ["poly", { tagId: "love_preference:polyamorous" }],
  ["polyamory", { tagId: "love_preference:polyamorous" }],
  ["open relationship", { tagId: "love_preference:open_relationship" }],
  ["serious relationship", { tagId: "love_preference:long_term" }],
  ["long term", { tagId: "love_preference:long_term" }],
  ["ltr", { tagId: "love_preference:long_term" }],
  ["marriage minded", { tagId: "love_preference:marriage_minded" }],
  ["child free", { tagId: "love_preference:childfree" }],
  ["no kids ever", { tagId: "love_preference:childfree", defaultFilter: "hard" }],
  ["want kids", { tagId: "love_preference:wants_kids" }],
  ["wants kids", { tagId: "love_preference:wants_kids" }],
  ["have kids", { tagId: "love_preference:has_kids" }],

  // Lifestyle
  ["smoker", { tagId: "lifestyle:smokes", defaultPolarity: "has" }],
  ["non smoker", { tagId: "lifestyle:no_smoking", defaultPolarity: "avoids", defaultFilter: "hard" }],
  ["smoke free", { tagId: "lifestyle:no_smoking", defaultPolarity: "avoids", defaultFilter: "hard" }],
  ["no smoking", { tagId: "lifestyle:no_smoking", defaultPolarity: "avoids", defaultFilter: "hard" }],
  ["strictly sober", { tagId: "lifestyle:strict_sober", defaultPolarity: "has", defaultFilter: "hard" }],
  ["alcohol free", { tagId: "lifestyle:strict_sober", defaultPolarity: "has", defaultFilter: "hard" }],
  ["teetotaler", { tagId: "lifestyle:non_drinker", defaultPolarity: "has" }],
  ["420 friendly", { tagId: "lifestyle:420_friendly", defaultPolarity: "has" }],
  ["cannabis friendly", { tagId: "lifestyle:420_friendly", defaultPolarity: "has" }],
  ["weed friendly", { tagId: "lifestyle:420_friendly", defaultPolarity: "has" }],
  ["no 420", { tagId: "lifestyle:no_420", defaultPolarity: "avoids", defaultFilter: "hard" }],
  ["drug free", { tagId: "lifestyle:no_drugs", defaultPolarity: "avoids", defaultFilter: "hard" }],
  ["no drugs", { tagId: "lifestyle:no_drugs", defaultPolarity: "avoids", defaultFilter: "hard" }],
  ["plant based", { tagId: "lifestyle:vegan", defaultPolarity: "has" }],
  ["celiac", { tagId: "lifestyle:gluten_free", defaultPolarity: "has", defaultFilter: "hard" }],
  ["morning person", { tagId: "lifestyle:early_bird", defaultPolarity: "has" }],
  ["night person", { tagId: "lifestyle:night_owl", defaultPolarity: "has" }],
  ["wheelchair accessible", { tagId: "lifestyle:wheelchair", defaultPolarity: "has", defaultFilter: "hard" }],
  ["quiet only", { tagId: "lifestyle:low_noise", defaultPolarity: "has", defaultFilter: "hard" }],

  // Music / art / events / classes / rentals
  ["live shows", { tagId: "interest:live_music" }],
  ["concerts", { tagId: "event_type:concert" }],
  ["standup", { tagId: "art_type:standup_comedy" }],
  ["stand up comedy", { tagId: "art_type:standup_comedy" }],
  ["hip hop", { tagId: "music_type:hip_hop_rnb" }],
  ["rnb", { tagId: "music_type:hip_hop_rnb" }],
  ["analog photography", { tagId: "art_type:film_photography" }],
  ["35mm photography", { tagId: "art_type:film_photography" }],
  ["pottery class", { tagId: "class_type:ceramics_class" }],
  ["camera rental", { tagId: "rental_category:camera_gear" }],
  ["pa system", { tagId: "rental_category:audio_pa_gear" }],
];

const ALIAS_MAP = new Map<string, AliasTarget>();
const FACET_ALIAS_MAP = new Map<string, AliasTarget>();

for (const node of TAG_ONTOLOGY) {
  const normSlug = normalizeTagPhrase(node.slug.replace(/_/g, " "));
  const normLabel = normalizeTagPhrase(node.label);
  FACET_ALIAS_MAP.set(`${node.facet}|${normSlug}`, { tagId: node.id });
  FACET_ALIAS_MAP.set(`${node.facet}|${normLabel}`, { tagId: node.id });
  if (!ALIAS_MAP.has(normSlug)) ALIAS_MAP.set(normSlug, { tagId: node.id });
  if (!ALIAS_MAP.has(normLabel)) ALIAS_MAP.set(normLabel, { tagId: node.id });
}

for (const [phrase, target] of CURATED_ALIASES) {
  const norm = normalizeTagPhrase(phrase);
  ALIAS_MAP.set(norm, target);
  const node = TAG_BY_ID.get(target.tagId);
  if (node) FACET_ALIAS_MAP.set(`${node.facet}|${norm}`, target);
}

export const TAG_ALIASES: ReadonlyMap<string, AliasTarget> = ALIAS_MAP;

const LEGACY_EXACT_MAP: Readonly<Record<string, string>> = {
  "love:smoking:regular": "lifestyle:smokes",
  "love:smoking:never": "lifestyle:no_smoking",
  "love:dealbreaker:smoker": "lifestyle:no_smoking",
  "love:drinking:never": "lifestyle:non_drinker",
  "love:drinking:none": "lifestyle:non_drinker",
  "love:drinking:social": "lifestyle:social_drinker",
  "love:drinking:regular": "lifestyle:heavy_drinker",
  "love:goal:casual": "love_preference:casual",
  "love:goal:long_term": "love_preference:long_term",
  "love:has_kids:yes": "love_preference:has_kids",
  "love:wants_kids:yes": "love_preference:wants_kids",
  "love:wants_kids:no": "love_preference:childfree",
  "love:wants_kids:open": "love_preference:open_to_kids",
  "career:mode:remote": "work_mode:remote",
  "career:mode:onsite": "work_mode:in_person",
  "career:mode:hybrid": "work_mode:hybrid",
  "cofounder:role:technical": "job_type:technical_cofounder",
  "cofounder:role:business": "job_type:gtm_cofounder",
  "cofounder:role:product": "job_type:product_cofounder",
  "cofounder:role:design": "job_type:design_cofounder",
  "spend:free": "lifestyle:spend_free",
  "hv:spend:free": "lifestyle:spend_free",
  "spend:low": "lifestyle:spend_low",
  "hv:spend:low": "lifestyle:spend_low",
  "spend:moderate": "lifestyle:spend_moderate",
  "hv:spend:moderate": "lifestyle:spend_moderate",
  "spend:high": "lifestyle:spend_high",
  "hv:spend:high": "lifestyle:spend_high",
  "smoke_free": "lifestyle:no_smoking",
  "strict_sober": "lifestyle:strict_sober",
  "non_drinker": "lifestyle:non_drinker",
  "alcohol_optional": "lifestyle:alcohol_optional",
  "vegan": "lifestyle:vegan",
  "vegetarian": "lifestyle:vegetarian",
  "halal": "lifestyle:halal",
  "kosher": "lifestyle:kosher",
  "gluten_free": "lifestyle:gluten_free",
  "severe_allergen": "lifestyle:severe_allergen",
  "wheelchair": "lifestyle:wheelchair",
  "low_walking": "lifestyle:low_walking",
  "low_noise": "lifestyle:low_noise",
  "daytime_only": "lifestyle:daytime_only",
  "women_only": "lifestyle:women_only",
  "all_ages": "lifestyle:all_ages",
};

export function canonicalizeLegacyTag(raw: string): string | null {
  const low = raw.trim().toLowerCase().replace(/\s*:\s*/g, ":").replace(/\s+/g, "_");
  if (!low) return null;
  if (TAG_BY_ID.has(low)) return low;
  const exact = Object.hasOwn(LEGACY_EXACT_MAP, low) ? LEGACY_EXACT_MAP[low] : undefined;
  if (exact) return exact;
  if (low.startsWith("lang:") || low.startsWith("lang_native:") || low.startsWith("lang_learn:")) {
    const lang = low.slice(low.indexOf(":") + 1);
    const id = `language:${lang}`;
    return TAG_BY_ID.has(id) ? id : null;
  }
  if (low.endsWith("_native") && low.length > 7) {
    const id = `language:${low.slice(0, -7)}`;
    return TAG_BY_ID.has(id) ? id : null;
  }
  if (low.startsWith("career:skill:") || low.startsWith("career:must:") || low.startsWith("career:nice:")) {
    const parts = low.split(":");
    const skill = parts.length === 3 ? parts[2] : undefined;
    if (skill && TAG_BY_ID.has(`skill:${skill}`)) return `skill:${skill}`;
  }
  if (low.startsWith("dealbreaker:")) {
    const sub = low.slice(12);
    if (sub === "smoker" || sub === "smoking") return "lifestyle:no_smoking";
    if (sub === "alcohol") return "lifestyle:strict_sober";
    if (sub === "pets") return "pet:no_pets";
  }
  if (TAG_BY_ID.has(`interest:${low}`)) return `interest:${low}`;
  if (TAG_BY_ID.has(`skill:${low}`)) return `skill:${low}`;
  if (TAG_BY_ID.has(`event_type:${low}`)) return `event_type:${low}`;
  if (TAG_BY_ID.has(`lifestyle:${low}`)) return `lifestyle:${low}`;
  const alias = ALIAS_MAP.get(normalizeTagPhrase(low));
  return alias ? alias.tagId : null;
}

export function canonicalizeTagInput(
  raw: string,
  hintFacet?: TagFacetSlug,
): AliasTarget | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (TAG_BY_ID.has(trimmed) && (!hintFacet || TAG_BY_ID.get(trimmed)?.facet === hintFacet)) return { tagId: trimmed };
  if (hintFacet) {
    const direct = `${hintFacet}:${trimmed.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`;
    if (TAG_BY_ID.has(direct)) return { tagId: direct };
    const norm = normalizeTagPhrase(raw);
    const facetHit = FACET_ALIAS_MAP.get(`${hintFacet}|${norm}`);
    if (facetHit) return facetHit;
  }
  const norm = normalizeTagPhrase(raw);
  const aliasHit = ALIAS_MAP.get(norm);
  if (aliasHit && (!hintFacet || TAG_BY_ID.get(aliasHit.tagId)?.facet === hintFacet)) {
    return aliasHit;
  }
  const legacy = canonicalizeLegacyTag(trimmed);
  if (legacy && (!hintFacet || TAG_BY_ID.get(legacy)?.facet === hintFacet)) {
    return { tagId: legacy };
  }
  return null;
}

const LEGACY_BARE_FACETS: ReadonlySet<TagFacetSlug> = new Set(["interest", "skill", "event_type"]);

export function projectLegacySlug(tagId: string): string | null {
  const node = TAG_BY_ID.get(tagId);
  if (!node || !LEGACY_BARE_FACETS.has(node.facet)) return null;
  return node.slug;
}
