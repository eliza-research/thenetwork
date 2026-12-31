import type { AppId, Category } from "../types.ts";

export const CORE_INTENT_LANES = [
  "money_work",
  "ideal_friends",
  "soulmate_dating",
  "elite_serendipity",
] as const;

export const EXTENSIBLE_INTENT_LANES = [
  "cofounder_venture",
  "career_gigs",
  "investors_patrons",
  "mentorship_mastery",
  "creative_collab",
  "sport_wellness_crew",
  "shared_living_home",
  "local_items_exchange",
  "local_services",
  "local_rentals_share",
  "community_classes_events",
  "community_volunteers",
  "travel_expedition",
  "bespoke_irl_experience",
] as const;

export type CoreIntentLaneId = (typeof CORE_INTENT_LANES)[number];
export type ExtensibleIntentLaneId = (typeof EXTENSIBLE_INTENT_LANES)[number];
export type AnalyticsDesireLaneId = CoreIntentLaneId | ExtensibleIntentLaneId;

export interface IntentTaxonomyEntry {
  readonly id: AnalyticsDesireLaneId;
  readonly label: string;
  readonly defaultAppId: AppId;
  readonly compatibleApps: readonly AppId[];
  readonly networkCategories: readonly Category[];
  readonly teenEligible: boolean;
  readonly subTags: readonly string[];
  readonly keywords: readonly string[];
}

export const INTENT_TAXONOMY: readonly IntentTaxonomyEntry[] = [
  {
    id: "money_work",
    label: "Money & Work",
    defaultAppId: "career",
    compatibleApps: ["career", "ntwrk"],
    networkCategories: ["professional", "growth"],
    teenEligible: false,
    subTags: ["job_search", "hiring_talent", "freelance_clients", "contract_work", "career_switch"],
    keywords: ["job", "hiring", "career", "engineer", "freelance", "contract", "salary", "recruiter", "client"],
  },
  {
    id: "ideal_friends",
    label: "Ideal Friends",
    defaultAppId: "friendship",
    compatibleApps: ["friendship", "ntwrk"],
    networkCategories: ["social", "hobby", "events", "help"],
    teenEligible: true,
    subTags: ["new_in_city", "dinner_crew_3x3", "weekend_hangout", "board_games", "quiet_1on1"],
    keywords: ["friend", "friendship", "hangout", "meetup", "new in town", "supper club", "trivia", "board game"],
  },
  {
    id: "soulmate_dating",
    label: "Soulmate & Dating",
    defaultAppId: "love",
    compatibleApps: ["love"],
    networkCategories: ["romance"],
    teenEligible: false,
    subTags: ["serious_relationship", "casual_dates", "shared_values_match", "first_drink"],
    keywords: ["love", "date", "romance", "soulmate", "single", "partner", "relationship"],
  },
  {
    id: "elite_serendipity",
    label: "Elite Serendipity",
    defaultAppId: "ntwrk",
    compatibleApps: ["ntwrk"],
    networkCategories: ["social", "events", "professional"],
    teenEligible: false,
    subTags: ["salon_6_seat", "founder_dinner", "polymath_exchange", "curated_room"],
    keywords: ["salon", "founder dinner", "curated", "polymath", "fellowship", "executive", "serendipity"],
  },
  {
    id: "cofounder_venture",
    label: "Co-Founders & Venture",
    defaultAppId: "career",
    compatibleApps: ["career", "ntwrk"],
    networkCategories: ["professional", "growth"],
    teenEligible: false,
    subTags: ["technical_cofounder", "commercial_cofounder", "founding_engineer", "hackathon_team"],
    keywords: ["cofounder", "co-founder", "startup", "stealth", "founding engineer", "venture", "hackathon"],
  },
  {
    id: "investors_patrons",
    label: "Investors & Patrons",
    defaultAppId: "ntwrk",
    compatibleApps: ["ntwrk", "career"],
    networkCategories: ["professional"],
    teenEligible: false,
    subTags: ["angel_investor", "seed_round", "grant_patron", "lp_intro"],
    keywords: ["investor", "angel", "seed", "fundraise", "lp", "grant", "patron", "capital"],
  },
  {
    id: "mentorship_mastery",
    label: "Mentorship & Mastery",
    defaultAppId: "ntwrk",
    compatibleApps: ["ntwrk", "career", "friendship"],
    networkCategories: ["growth", "help", "professional"],
    teenEligible: false,
    subTags: ["domain_mentor", "peer_study_group", "skill_exchange", "career_advisor"],
    keywords: ["mentor", "mentorship", "coach", "advisor", "learn", "mastery", "study"],
  },
  {
    id: "creative_collab",
    label: "Creative Collaboration",
    defaultAppId: "friendship",
    compatibleApps: ["friendship", "ntwrk", "career"],
    networkCategories: ["hobby", "social", "professional"],
    teenEligible: false,
    subTags: ["film_video_crew", "music_jam", "writing_circle", "design_collab"],
    keywords: ["film", "music", "art", "design", "podcast", "writer", "creative", "studio", "collab"],
  },
  {
    id: "sport_wellness_crew",
    label: "Sport & Wellness Crew",
    defaultAppId: "friendship",
    compatibleApps: ["friendship", "ntwrk"],
    networkCategories: ["hobby", "social"],
    teenEligible: false,
    subTags: ["running_club", "climbing_partner", "tennis_pickleball", "cycling_group"],
    keywords: ["run", "running", "climbing", "bouldering", "tennis", "pickleball", "cycling", "gym", "yoga", "hike"],
  },
  {
    id: "shared_living_home",
    label: "Shared Living & Home",
    defaultAppId: "friendship",
    compatibleApps: ["friendship", "ntwrk"],
    networkCategories: ["help", "social"],
    teenEligible: false,
    subTags: ["roommate_match", "coliving_house", "sublet_trust"],
    keywords: ["roommate", "apartment", "lease", "coliving", "housing", "sublet"],
  },
  {
    id: "travel_expedition",
    label: "Travel & Expeditions",
    defaultAppId: "friendship",
    compatibleApps: ["friendship", "ntwrk"],
    networkCategories: ["events", "social", "hobby"],
    teenEligible: false,
    subTags: ["weekend_trip", "ski_surf_crew", "remote_work_trip"],
    keywords: ["travel", "trip", "expedition", "ski", "surf", "camp", "backpacking"],
  },
  {
    id: "bespoke_irl_experience",
    label: "Bespoke IRL Experiences",
    defaultAppId: "ntwrk",
    compatibleApps: ["ntwrk", "friendship"],
    networkCategories: ["events", "social"],
    teenEligible: false,
    subTags: ["private_tasting", "gallery_night", "secret_supper"],
    keywords: ["tasting", "gallery", "concert", "theatre", "museum", "experience", "private event"],
  },
  {
    id: "career_gigs",
    label: "Career Short-Term Gigs",
    defaultAppId: "career",
    compatibleApps: ["career", "ntwrk"],
    networkCategories: ["professional", "help"],
    teenEligible: false,
    subTags: ["event_staff", "design_sprint", "dev_contract", "photo_shoot", "local_gig"],
    keywords: ["gig", "gigs", "short-term", "day rate", "hourly gig", "side hustle", "task", "sprint"],
  },
  {
    id: "local_items_exchange",
    label: "Local Items Exchange",
    defaultAppId: "ntwrk",
    compatibleApps: ["ntwrk"],
    networkCategories: ["help", "social"],
    teenEligible: false,
    subTags: ["buy_sell", "free_curb", "swap_barter", "spare_ticket"],
    keywords: ["buy", "sell", "swap", "barter", "free item", "spare ticket", "spare seat", "furniture", "bike"],
  },
  {
    id: "local_services",
    label: "Local Adult Services",
    defaultAppId: "ntwrk",
    compatibleApps: ["ntwrk", "career"],
    networkCategories: ["help", "professional"],
    teenEligible: false,
    subTags: ["moving_help", "handyman", "tutoring", "skill_swap", "pet_sitting"],
    keywords: ["handyman", "moving help", "assembly", "tutor", "lessons", "pet sitting", "repair"],
  },
  {
    id: "local_rentals_share",
    label: "Local Rentals & Gear Share",
    defaultAppId: "ntwrk",
    compatibleApps: ["ntwrk"],
    networkCategories: ["help", "hobby"],
    teenEligible: false,
    subTags: ["tool_library", "camera_gear", "studio_space", "court_split"],
    keywords: ["rent", "borrow", "lend", "tool library", "camera lens", "studio space", "rehearsal space", "projector"],
  },
  {
    id: "community_classes_events",
    label: "Community Classes & Events",
    defaultAppId: "friendship",
    compatibleApps: ["friendship", "ntwrk"],
    networkCategories: ["events", "hobby", "social"],
    teenEligible: true,
    subTags: ["parks_workshop", "library_event", "all_ages_class", "public_lecture"],
    keywords: ["workshop", "class", "parks event", "library", "sketch walk", "public event", "all ages"],
  },
  {
    id: "community_volunteers",
    label: "Community Volunteering",
    defaultAppId: "friendship",
    compatibleApps: ["friendship", "ntwrk"],
    networkCategories: ["help", "events", "social"],
    teenEligible: true,
    subTags: ["park_cleanup", "food_pantry", "civic_volunteer", "youth_service"],
    keywords: ["volunteer", "volunteering", "cleanup", "food pantry", "civic", "community service"],
  },
] as const;

const TAXONOMY_BY_ID = new Map<string, IntentTaxonomyEntry>(INTENT_TAXONOMY.map(entry => [entry.id, entry]));

export function getIntentTaxonomy(laneId: string): IntentTaxonomyEntry | undefined {
  return TAXONOMY_BY_ID.get(laneId);
}

export function isKnownDesireLane(laneId: string): laneId is AnalyticsDesireLaneId {
  return TAXONOMY_BY_ID.has(laneId);
}

const KEYWORD_PATTERNS = new Map<string, RegExp>();
function keywordPattern(keyword: string): RegExp {
  let pattern = KEYWORD_PATTERNS.get(keyword);
  if (!pattern) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const plural = keyword.endsWith("y") ? `${escaped.slice(0, -1)}(?:ies|ied)` : `${escaped}(?:s|es)`;
    const stem = keyword.endsWith("e") ? escaped.slice(0, -1) : escaped;
    const doubled = /[^aeiou]$/.test(keyword) ? escaped + keyword.slice(-1) : escaped;
    pattern = new RegExp(`\\b(?:${escaped}(?:ing|ed|d|er|ers|or|ors|ian|ians|ist|ists)?|${stem}(?:ing|er|ers)|${doubled}(?:ing|ed|er|ers)|${plural})\\b`);
    KEYWORD_PATTERNS.set(keyword, pattern);
  }
  return pattern;
}

const NEGATIONS = new Set([
  "no", "not", "never", "without", "dont", "don't", "isnt", "isn't", "arent", "aren't",
  "wont", "won't", "cant", "can't", "cannot", "neither", "nor",
]);

function hasUnnegatedKeyword(text: string, keyword: string): boolean {
  const pattern = new RegExp(keywordPattern(keyword).source, "g");
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const prefix = text.slice(Math.max(0, match.index - 48), match.index);
    const clause = prefix.split(/[.;!?]/).pop() ?? "";
    const words = clause.match(/[a-z']+/g) ?? [];
    const recent = words.slice(-4);
    // "not only dating" affirms dating; other nearby negations refuse the keyword
    // ("not dating", "no job search", "neither dating nor friends").
    const negated = recent.some((word, i) => NEGATIONS.has(word) && !(word === "not" && recent[i + 1] === "only"));
    if (!negated) return true;
  }
  return false;
}

export function resolveDesireLane(input: {
  appId?: AppId;
  category?: Category | string;
  desireId?: string;
  objective?: string;
}): AnalyticsDesireLaneId {
  if (input.desireId && TAXONOMY_BY_ID.has(input.desireId)) {
    return input.desireId as AnalyticsDesireLaneId;
  }
  const text = `${input.objective ?? ""} ${input.desireId ?? ""}`.toLowerCase();
  if (text.trim().length > 0) {
    let best: { id: AnalyticsDesireLaneId; score: number } | undefined;
    for (const entry of INTENT_TAXONOMY) {
      let score = 0;
      for (const kw of entry.keywords) {
        if (hasUnnegatedKeyword(text, kw)) score += kw.includes(" ") ? 3 : 2;
      }
      if (input.appId && entry.compatibleApps.includes(input.appId)) score += 0.5;
      if (score >= 2 && (!best || score > best.score)) {
        best = { id: entry.id, score };
      }
    }
    if (best) return best.id;
  }
  if (input.category === "romance" || input.appId === "love") return "soulmate_dating";
  if (input.category === "professional" || input.appId === "career") return "money_work";
  if (input.appId === "friendship") return "ideal_friends";
  if (input.category === "events" || input.appId === "ntwrk") return "elite_serendipity";
  return "ideal_friends";
}

export function computeUnfulfilledDemandRatio(openRequests7d: number, fulfilledProposals7d: number): number {
  const open = Math.max(0, openRequests7d);
  const fulfilled = Math.max(1, fulfilledProposals7d);
  return Number((open / fulfilled).toFixed(3));
}

export interface IntentDemandSignal {
  appId: AppId;
  city: string;
  desireLane: AnalyticsDesireLaneId;
  openRequests7d: number;
  fulfilledProposals7d: number;
  unfulfilledDemandRatio: number;
  teenEligible: boolean;
}

export function summarizeIntentDemand(
  requests: readonly { appId: AppId; city: string; category?: Category | string; desireId?: string; objective?: string; fulfilled: boolean }[],
): IntentDemandSignal[] {
  const buckets = new Map<string, { appId: AppId; city: string; desireLane: AnalyticsDesireLaneId; open: number; fulfilled: number }>();
  for (const req of requests) {
    const desireLane = resolveDesireLane(req);
    const key = `${req.appId}:${req.city}:${desireLane}`;
    const bucket = buckets.get(key) ?? { appId: req.appId, city: req.city, desireLane, open: 0, fulfilled: 0 };
    if (req.fulfilled) bucket.fulfilled += 1;
    else bucket.open += 1;
    buckets.set(key, bucket);
  }
  return [...buckets.values()]
    .map(b => ({
      appId: b.appId,
      city: b.city,
      desireLane: b.desireLane,
      openRequests7d: b.open,
      fulfilledProposals7d: b.fulfilled,
      unfulfilledDemandRatio: computeUnfulfilledDemandRatio(b.open, b.fulfilled),
      teenEligible: TAXONOMY_BY_ID.get(b.desireLane)?.teenEligible ?? false,
    }))
    .sort((a, b) => b.unfulfilledDemandRatio - a.unfulfilledDemandRatio || a.city.localeCompare(b.city));
}
