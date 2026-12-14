import {
  isAdultOnlyFacet,
  isProtectedCulturalFacet,
  maxActiveTagsPerMember,
  maxTagsPerListing,
  tagFacetAllowedInLane,
  tagScopeFor,
  type TagContext as SpecTagContext,
  type TagFacet as SpecTagFacet,
  type TagFilterMode as SpecTagFilterMode,
  type TagProvenance as SpecTagProvenance,
  type TagScope as SpecTagScope,
} from "../generated/tagPolicy.ts";

export {
  isAdultOnlyFacet,
  isProtectedCulturalFacet,
  maxActiveTagsPerMember,
  maxTagsPerListing,
  tagFacetAllowedInLane,
  tagScopeFor,
};
export type { SpecTagContext, SpecTagFacet, SpecTagFilterMode, SpecTagProvenance, SpecTagScope };

export const ALLOW_USER_STATED_CULTURAL_PREF = false;

export const TAG_FACET_SLUGS = [
  "interest",
  "skill",
  "service_type",
  "job_type",
  "gig_type",
  "work_mode",
  "language",
  "nationality",
  "ethnicity",
  "housing_type",
  "pet",
  "event_type",
  "class_type",
  "art_type",
  "music_type",
  "rental_category",
  "dating_preference",
  "lifestyle",
] as const;

export type TagFacetSlug = (typeof TAG_FACET_SLUGS)[number];
export type TagPolarity = "has" | "wants" | "avoids" | "offers" | "seeks";
export type TagFilterMode = "hard" | "soft" | "info";
export type TagProvenance = "explicit_user" | "connected_source" | "inferred_chat" | "vouched";
export type TagPrivacyScope = "matchable" | "shareable" | "agent_private";
export type TagLaneContext =
  | "Friend"
  | "Date"
  | "Hire"
  | "Gig"
  | "Cofounder"
  | "Intro"
  | "Mentor"
  | "Invest"
  | "Exchange"
  | "Housing";

export interface StructuredTagRecord {
  readonly tagId: string;
  readonly facet: TagFacetSlug;
  readonly polarity: TagPolarity;
  readonly filterMode: TagFilterMode;
  readonly privacyScope: TagPrivacyScope;
  readonly provenance: TagProvenance;
  readonly confidencePm: number;
  readonly confirmedByMember: boolean;
}

export interface TagNode {
  readonly id: string;
  readonly intId: number;
  readonly facet: TagFacetSlug;
  readonly slug: string;
  readonly label: string;
  readonly teenAllowed: boolean;
  readonly allAgesSafe: boolean;
  readonly sensitive: boolean;
  readonly adultSubstance?: boolean;
  readonly defaultIdfPm: number;
}

export const TAG_FACET_TO_SPEC: Readonly<Record<TagFacetSlug, SpecTagFacet>> = {
  interest: "FacetInterest",
  skill: "FacetSkill",
  service_type: "FacetServiceType",
  job_type: "FacetJobType",
  gig_type: "FacetGigType",
  work_mode: "FacetWorkMode",
  language: "FacetLanguage",
  nationality: "FacetNationality",
  ethnicity: "FacetEthnicity",
  housing_type: "FacetHousingType",
  pet: "FacetPet",
  event_type: "FacetEventType",
  class_type: "FacetClassType",
  art_type: "FacetArtType",
  music_type: "FacetMusicType",
  rental_category: "FacetRentalCategory",
  dating_preference: "FacetDatingPreference",
  lifestyle: "FacetLifestyle",
};

export const SPEC_TO_TAG_FACET: Readonly<Record<SpecTagFacet, TagFacetSlug>> = Object.fromEntries(
  Object.entries(TAG_FACET_TO_SPEC).map(([slug, spec]) => [spec, slug as TagFacetSlug]),
) as Record<SpecTagFacet, TagFacetSlug>;

export const TAG_LANE_TO_SPEC: Readonly<Record<TagLaneContext, SpecTagContext>> = {
  Friend: "TagFriend",
  Date: "TagDate",
  Hire: "TagHire",
  Gig: "TagGig",
  Cofounder: "TagCofounder",
  Intro: "TagIntro",
  Mentor: "TagMentor",
  Invest: "TagInvest",
  Exchange: "TagExchange",
  Housing: "TagHousing",
};

export function toSpecFilterMode(mode: TagFilterMode): SpecTagFilterMode {
  if (mode === "hard") return "FilterHard";
  if (mode === "soft") return "FilterSoft";
  return "FilterInfo";
}

export function toSpecProvenance(prov: TagProvenance): SpecTagProvenance {
  if (prov === "explicit_user") return "ProvenanceExplicit";
  if (prov === "connected_source") return "ProvenanceConnected";
  if (prov === "vouched") return "ProvenanceVouched";
  return "ProvenanceInferred";
}

interface RawTagDef {
  readonly facet: TagFacetSlug;
  readonly slug: string;
  readonly label: string;
  readonly teenAllowed?: boolean;
  readonly allAgesSafe?: boolean;
  readonly sensitive?: boolean;
  readonly adultSubstance?: boolean;
  readonly defaultIdfPm?: number;
}

const RAW_TAGS: readonly RawTagDef[] = [
  // ---- interest (roots + leaves + all 50 ALL_INTERESTS) ----
  { facet: "interest", slug: "outdoors", label: "outdoors", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 350 },
  { facet: "interest", slug: "climbing", label: "climbing", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 550 },
  { facet: "interest", slug: "bouldering", label: "bouldering", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 650 },
  { facet: "interest", slug: "sport_climbing", label: "sport climbing", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 720 },
  { facet: "interest", slug: "running", label: "running", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 450 },
  { facet: "interest", slug: "trail_running", label: "trail running", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 680 },
  { facet: "interest", slug: "marathon", label: "marathon training", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 700 },
  { facet: "interest", slug: "hiking", label: "hiking", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 420 },
  { facet: "interest", slug: "cycling", label: "cycling", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 520 },
  { facet: "interest", slug: "sailing", label: "sailing", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 780 },
  { facet: "interest", slug: "camping", label: "camping", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "interest", slug: "backcountry_travel", label: "backcountry travel", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 760 },
  { facet: "interest", slug: "gardening", label: "gardening", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "interest", slug: "sports", label: "sports", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 350 },
  { facet: "interest", slug: "tennis", label: "tennis", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "interest", slug: "pickleball", label: "pickleball", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 560 },
  { facet: "interest", slug: "basketball", label: "basketball", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 540 },
  { facet: "interest", slug: "soccer", label: "soccer", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 540 },
  { facet: "interest", slug: "swimming", label: "swimming", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "interest", slug: "music", label: "music", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 300 },
  { facet: "interest", slug: "rock_music", label: "rock music", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 520 },
  { facet: "interest", slug: "jazz", label: "jazz", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 600 },
  { facet: "interest", slug: "electronic_music", label: "electronic music", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "interest", slug: "live_music", label: "live music", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 440 },
  { facet: "interest", slug: "modular_synths", label: "modular synths", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 880 },
  { facet: "interest", slug: "arts", label: "arts", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 350 },
  { facet: "interest", slug: "film", label: "film and cinema", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 460 },
  { facet: "interest", slug: "ceramics", label: "ceramics", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 640 },
  { facet: "interest", slug: "painting", label: "painting", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "interest", slug: "photography", label: "photography", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 520 },
  { facet: "interest", slug: "theater", label: "theater", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 600 },
  { facet: "interest", slug: "dancing", label: "dancing", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 540 },
  { facet: "interest", slug: "woodworking", label: "woodworking", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 740 },
  { facet: "interest", slug: "indie_games", label: "indie games", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 680 },
  { facet: "interest", slug: "ideas", label: "books and ideas", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 380 },
  { facet: "interest", slug: "books", label: "reading books", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 420 },
  { facet: "interest", slug: "philosophy", label: "philosophy", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 640 },
  { facet: "interest", slug: "writing", label: "writing", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 560 },
  { facet: "interest", slug: "history_economics", label: "history and economics", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 680 },
  { facet: "interest", slug: "language_exchange", label: "language exchange", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 620 },
  { facet: "interest", slug: "tech", label: "technology", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 380 },
  { facet: "interest", slug: "ai", label: "AI and machine learning", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 540 },
  { facet: "interest", slug: "climate_tech", label: "climate tech", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 680 },
  { facet: "interest", slug: "startups", label: "startups", teenAllowed: false, allAgesSafe: true, defaultIdfPm: 540 },
  { facet: "interest", slug: "crypto", label: "crypto", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 680 },
  { facet: "interest", slug: "hardware", label: "hardware hacking", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 740 },
  { facet: "interest", slug: "robotics", label: "robotics", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 760 },
  { facet: "interest", slug: "biotech", label: "biotech", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 780 },
  { facet: "interest", slug: "physics_math", label: "physics and math", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 740 },
  { facet: "interest", slug: "food", label: "food and cooking", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 320 },
  { facet: "interest", slug: "cooking", label: "cooking", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 440 },
  { facet: "interest", slug: "baking", label: "baking", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 540 },
  { facet: "interest", slug: "fermentation", label: "fermentation", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 780 },
  { facet: "interest", slug: "wine", label: "natural wine", teenAllowed: false, allAgesSafe: false, adultSubstance: true, defaultIdfPm: 580 },
  { facet: "interest", slug: "coffee", label: "specialty coffee", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 400 },
  { facet: "interest", slug: "play", label: "games", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 400 },
  { facet: "interest", slug: "board_games", label: "board games", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 540 },
  { facet: "interest", slug: "chess", label: "chess", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 620 },
  { facet: "interest", slug: "tabletop_rpg", label: "tabletop RPGs", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 700 },
  { facet: "interest", slug: "civic", label: "community and civic", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 460 },
  { facet: "interest", slug: "volunteering", label: "volunteering", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 540 },
  { facet: "interest", slug: "urbanism", label: "urbanism", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 700 },
  { facet: "interest", slug: "mutual_aid", label: "mutual aid", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 680 },
  { facet: "interest", slug: "parenting", label: "parenting", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 620 },
  { facet: "interest", slug: "dogs", label: "dogs", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 440 },
  { facet: "interest", slug: "wellness", label: "wellness", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 420 },
  { facet: "interest", slug: "meditation", label: "meditation", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "interest", slug: "yoga", label: "yoga", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 500 },
  { facet: "interest", slug: "sobriety_wellness", label: "alcohol-free wellness", teenAllowed: false, allAgesSafe: true, defaultIdfPm: 720 },

  // ---- skill ----
  { facet: "skill", slug: "software_eng", label: "software engineering", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 480 },
  { facet: "skill", slug: "ml_engineering", label: "ML engineering", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 650 },
  { facet: "skill", slug: "systems_engineer", label: "distributed systems", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 720 },
  { facet: "skill", slug: "frontend_react", label: "frontend React", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "skill", slug: "backend_postgres", label: "backend Postgres", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 620 },
  { facet: "skill", slug: "design", label: "product design", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "skill", slug: "industrial_designer", label: "industrial design", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 760 },
  { facet: "skill", slug: "hardware_eng", label: "hardware engineering", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 740 },
  { facet: "skill", slug: "gtm_operator", label: "go-to-market", teenAllowed: false, allAgesSafe: true, defaultIdfPm: 680 },
  { facet: "skill", slug: "fundraising", label: "fundraising", teenAllowed: false, allAgesSafe: true, defaultIdfPm: 700 },
  { facet: "skill", slug: "guitar", label: "guitar", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "skill", slug: "drums", label: "drums", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 720 },
  { facet: "skill", slug: "bass", label: "bass guitar", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 740 },
  { facet: "skill", slug: "vocals", label: "vocals", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 640 },
  { facet: "skill", slug: "piano", label: "piano", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 620 },
  { facet: "skill", slug: "producer_mixer", label: "music production", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 720 },
  { facet: "skill", slug: "audio_engineer", label: "audio engineering", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 760 },
  { facet: "skill", slug: "photography_pro", label: "photography", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 620 },
  { facet: "skill", slug: "woodworker", label: "woodworking", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 740 },
  { facet: "skill", slug: "bike_mechanic", label: "bike repair", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 760 },
  { facet: "skill", slug: "home_repair_hvac", label: "home repair", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 740 },
  { facet: "skill", slug: "pottery_wheel", label: "wheel pottery", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 720 },
  { facet: "skill", slug: "chef", label: "group cooking", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 640 },
  { facet: "skill", slug: "writing_editor", label: "editing", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 680 },
  { facet: "skill", slug: "climbing_belay", label: "climbing belay", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 720 },

  // ---- service_type (adult-only) ----
  { facet: "service_type", slug: "home_services", label: "home services", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 480 },
  { facet: "service_type", slug: "moving_help", label: "moving help", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 620 },
  { facet: "service_type", slug: "furniture_assembly", label: "furniture assembly", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 660 },
  { facet: "service_type", slug: "handyman", label: "handyman", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 620 },
  { facet: "service_type", slug: "house_cleaning", label: "house cleaning", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 600 },
  { facet: "service_type", slug: "plumbing", label: "plumbing", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 720 },
  { facet: "service_type", slug: "electrical", label: "electrical work", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 740 },
  { facet: "service_type", slug: "dog_walking", label: "dog walking", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 620 },
  { facet: "service_type", slug: "pet_sitting", label: "pet sitting", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 640 },
  { facet: "service_type", slug: "portrait_photography", label: "portrait photography", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 680 },
  { facet: "service_type", slug: "event_photography", label: "event photography", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 680 },
  { facet: "service_type", slug: "video_editing", label: "video editing", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 680 },
  { facet: "service_type", slug: "web_design", label: "web design", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 620 },
  { facet: "service_type", slug: "dj_services", label: "DJ services", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 720 },
  { facet: "service_type", slug: "tutoring", label: "adult tutoring", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 600 },
  { facet: "service_type", slug: "music_lessons", label: "music lessons", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 660 },
  { facet: "service_type", slug: "fitness_coaching", label: "fitness coaching", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 620 },
  { facet: "service_type", slug: "bike_repair", label: "bike repair service", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 720 },

  // ---- job_type (adult-only) ----
  { facet: "job_type", slug: "full_time", label: "full-time", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 320 },
  { facet: "job_type", slug: "part_time", label: "part-time", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 480 },
  { facet: "job_type", slug: "contract", label: "contract", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 500 },
  { facet: "job_type", slug: "founding_engineer", label: "founding engineer", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 680 },
  { facet: "job_type", slug: "technical_cofounder", label: "technical cofounder", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 680 },
  { facet: "job_type", slug: "gtm_cofounder", label: "GTM cofounder", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 700 },
  { facet: "job_type", slug: "product_cofounder", label: "product cofounder", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 700 },
  { facet: "job_type", slug: "design_cofounder", label: "design cofounder", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 720 },
  { facet: "job_type", slug: "engineering", label: "engineering", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 420 },
  { facet: "job_type", slug: "product_management", label: "product management", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 560 },
  { facet: "job_type", slug: "sales_gtm", label: "sales and GTM", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 540 },
  { facet: "job_type", slug: "operations", label: "operations", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 560 },
  { facet: "job_type", slug: "finance", label: "finance", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 580 },

  // ---- gig_type (adult-only) ----
  { facet: "gig_type", slug: "one_off_task", label: "one-off task", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 520 },
  { facet: "gig_type", slug: "short_term_contract", label: "short-term contract", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 540 },
  { facet: "gig_type", slug: "freelance_project", label: "freelance project", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 500 },
  { facet: "gig_type", slug: "event_staffing", label: "event staffing", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 640 },
  { facet: "gig_type", slug: "creative_commission", label: "creative commission", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 660 },
  { facet: "gig_type", slug: "consulting_sprint", label: "consulting sprint", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 660 },
  { facet: "gig_type", slug: "weekend_shift", label: "weekend shift", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 620 },

  // ---- work_mode ----
  { facet: "work_mode", slug: "remote", label: "remote", teenAllowed: false, allAgesSafe: true, defaultIdfPm: 380 },
  { facet: "work_mode", slug: "in_person", label: "in-person", teenAllowed: false, allAgesSafe: true, defaultIdfPm: 400 },
  { facet: "work_mode", slug: "hybrid", label: "hybrid", teenAllowed: false, allAgesSafe: true, defaultIdfPm: 440 },
  { facet: "work_mode", slug: "remote_only", label: "remote only", teenAllowed: false, allAgesSafe: true, defaultIdfPm: 520 },
  { facet: "work_mode", slug: "in_person_only", label: "in-person only", teenAllowed: false, allAgesSafe: true, defaultIdfPm: 540 },

  // ---- language ----
  { facet: "language", slug: "english", label: "English", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 220 },
  { facet: "language", slug: "spanish", label: "Spanish", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 520 },
  { facet: "language", slug: "mandarin", label: "Mandarin", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 640 },
  { facet: "language", slug: "cantonese", label: "Cantonese", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 740 },
  { facet: "language", slug: "french", label: "French", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 620 },
  { facet: "language", slug: "japanese", label: "Japanese", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 680 },
  { facet: "language", slug: "korean", label: "Korean", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 680 },
  { facet: "language", slug: "portuguese", label: "Portuguese", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 700 },
  { facet: "language", slug: "german", label: "German", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 700 },
  { facet: "language", slug: "italian", label: "Italian", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 680 },
  { facet: "language", slug: "arabic", label: "Arabic", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 720 },
  { facet: "language", slug: "hindi", label: "Hindi", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 680 },
  { facet: "language", slug: "russian", label: "Russian", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 720 },
  { facet: "language", slug: "hebrew", label: "Hebrew", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 740 },
  { facet: "language", slug: "asl", label: "ASL", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 820 },

  // ---- nationality (strict legal firewall; sensitive; never minors/work/housing/exchange) ----
  { facet: "nationality", slug: "american", label: "American", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 400 },
  { facet: "nationality", slug: "mexican", label: "Mexican", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 640 },
  { facet: "nationality", slug: "brazilian", label: "Brazilian", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 700 },
  { facet: "nationality", slug: "indian", label: "Indian", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 640 },
  { facet: "nationality", slug: "chinese", label: "Chinese", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 640 },
  { facet: "nationality", slug: "japanese", label: "Japanese", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 720 },
  { facet: "nationality", slug: "korean", label: "Korean", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 700 },
  { facet: "nationality", slug: "french", label: "French", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 700 },
  { facet: "nationality", slug: "italian", label: "Italian", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 700 },
  { facet: "nationality", slug: "british", label: "British", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 680 },
  { facet: "nationality", slug: "canadian", label: "Canadian", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 660 },
  { facet: "nationality", slug: "nigerian", label: "Nigerian", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 740 },
  { facet: "nationality", slug: "colombian", label: "Colombian", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 720 },

  // ---- ethnicity (strict legal firewall; sensitive; never minors/work/housing/exchange) ----
  { facet: "ethnicity", slug: "east_asian", label: "East Asian", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 600 },
  { facet: "ethnicity", slug: "south_asian", label: "South Asian", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 620 },
  { facet: "ethnicity", slug: "southeast_asian", label: "Southeast Asian", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 660 },
  { facet: "ethnicity", slug: "black_african_diaspora", label: "Black / African diaspora", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 600 },
  { facet: "ethnicity", slug: "hispanic_latino", label: "Hispanic / Latino", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 600 },
  { facet: "ethnicity", slug: "middle_eastern_north_african", label: "Middle Eastern / North African", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 680 },
  { facet: "ethnicity", slug: "white_european", label: "White / European", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 520 },
  { facet: "ethnicity", slug: "indigenous", label: "Indigenous", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 780 },
  { facet: "ethnicity", slug: "pacific_islander", label: "Pacific Islander", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 780 },
  { facet: "ethnicity", slug: "mixed_heritage", label: "Mixed heritage", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 640 },

  // ---- housing_type (adult-only) ----
  { facet: "housing_type", slug: "studio", label: "studio apartment", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 560 },
  { facet: "housing_type", slug: "1br", label: "1-bedroom", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 520 },
  { facet: "housing_type", slug: "2br", label: "2-bedroom", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 540 },
  { facet: "housing_type", slug: "3br_plus", label: "3+ bedroom", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 620 },
  { facet: "housing_type", slug: "roommate", label: "roommate", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 480 },
  { facet: "housing_type", slug: "private_room", label: "private room", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 540 },
  { facet: "housing_type", slug: "shared_room", label: "shared room", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 640 },
  { facet: "housing_type", slug: "sublet", label: "sublet", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 560 },
  { facet: "housing_type", slug: "lease_takeover", label: "lease takeover", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 640 },
  { facet: "housing_type", slug: "short_term", label: "short-term housing", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 540 },
  { facet: "housing_type", slug: "long_term_lease", label: "long-term lease", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 520 },
  { facet: "housing_type", slug: "coliving", label: "co-living", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 660 },
  { facet: "housing_type", slug: "furnished", label: "furnished", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 540 },
  { facet: "housing_type", slug: "unfurnished", label: "unfurnished", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 540 },
  { facet: "housing_type", slug: "pet_friendly", label: "pet-friendly", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 540 },
  { facet: "housing_type", slug: "utilities_included", label: "utilities included", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 580 },
  { facet: "housing_type", slug: "laundry_in_unit", label: "in-unit laundry", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 560 },
  { facet: "housing_type", slug: "elevator", label: "elevator", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 600 },
  { facet: "housing_type", slug: "parking", label: "parking spot", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 600 },

  // ---- pet ----
  { facet: "pet", slug: "has_dogs", label: "has dogs", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 540 },
  { facet: "pet", slug: "likes_dogs", label: "likes dogs", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 440 },
  { facet: "pet", slug: "dog_allergy", label: "dog allergy", teenAllowed: true, allAgesSafe: true, sensitive: true, defaultIdfPm: 740 },
  { facet: "pet", slug: "has_cats", label: "has cats", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 560 },
  { facet: "pet", slug: "likes_cats", label: "likes cats", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 480 },
  { facet: "pet", slug: "cat_allergy", label: "cat allergy", teenAllowed: true, allAgesSafe: true, sensitive: true, defaultIdfPm: 720 },
  { facet: "pet", slug: "has_other_pets", label: "has other pets", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 700 },
  { facet: "pet", slug: "pet_allergy", label: "pet allergy", teenAllowed: true, allAgesSafe: true, sensitive: true, defaultIdfPm: 680 },
  { facet: "pet", slug: "no_pets", label: "no pets", teenAllowed: false, allAgesSafe: true, defaultIdfPm: 560 },
  { facet: "pet", slug: "pet_friendly", label: "pet-friendly", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 500 },
  { facet: "pet", slug: "service_animal", label: "service animal", teenAllowed: true, allAgesSafe: true, sensitive: true, defaultIdfPm: 850 },

  // ---- event_type ----
  { facet: "event_type", slug: "concert", label: "concert", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 500 },
  { facet: "event_type", slug: "comedy_show", label: "comedy show", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 560 },
  { facet: "event_type", slug: "film_screening", label: "film screening", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "event_type", slug: "gallery_opening", label: "gallery opening", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 640 },
  { facet: "event_type", slug: "dinner_party", label: "dinner party", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 540 },
  { facet: "event_type", slug: "book_club", label: "book club", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "event_type", slug: "salon", label: "intellectual salon", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 680 },
  { facet: "event_type", slug: "hackathon", label: "hackathon", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 680 },
  { facet: "event_type", slug: "run_club", label: "run club", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 560 },
  { facet: "event_type", slug: "board_game_night", label: "board game night", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "event_type", slug: "trivia_night", label: "trivia night", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "event_type", slug: "volunteer_shift", label: "volunteer shift", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 600 },
  { facet: "event_type", slug: "farmers_market", label: "farmers market", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 560 },
  { facet: "event_type", slug: "open_mic", label: "open mic", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 640 },

  // ---- class_type ----
  { facet: "class_type", slug: "ceramics_class", label: "ceramics class", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 640 },
  { facet: "class_type", slug: "cooking_class", label: "cooking class", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 600 },
  { facet: "class_type", slug: "painting_class", label: "painting class", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 640 },
  { facet: "class_type", slug: "photography_workshop", label: "photography workshop", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 660 },
  { facet: "class_type", slug: "improv_class", label: "improv class", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 660 },
  { facet: "class_type", slug: "dance_class", label: "dance class", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 600 },
  { facet: "class_type", slug: "yoga_class", label: "yoga class", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 560 },
  { facet: "class_type", slug: "woodworking_class", label: "woodworking class", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 740 },
  { facet: "class_type", slug: "language_class", label: "language class", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 620 },
  { facet: "class_type", slug: "writing_workshop", label: "writing workshop", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 660 },

  // ---- art_type ----
  { facet: "art_type", slug: "visual_art", label: "visual art", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 460 },
  { facet: "art_type", slug: "illustration", label: "illustration", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 640 },
  { facet: "art_type", slug: "printmaking", label: "printmaking", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 780 },
  { facet: "art_type", slug: "sculpture", label: "sculpture", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 740 },
  { facet: "art_type", slug: "photography", label: "photography", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 520 },
  { facet: "art_type", slug: "film_photography", label: "film photography", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 680 },
  { facet: "art_type", slug: "street_photography", label: "street photography", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 700 },
  { facet: "art_type", slug: "improv", label: "improv", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 660 },
  { facet: "art_type", slug: "standup_comedy", label: "stand-up comedy", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 620 },
  { facet: "art_type", slug: "indie_film", label: "indie film", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 620 },

  // ---- music_type ----
  { facet: "music_type", slug: "rock", label: "rock", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 500 },
  { facet: "music_type", slug: "indie_rock", label: "indie rock", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "music_type", slug: "punk", label: "punk", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 680 },
  { facet: "music_type", slug: "electronic", label: "electronic", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 540 },
  { facet: "music_type", slug: "techno", label: "techno", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 660 },
  { facet: "music_type", slug: "house", label: "house music", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 640 },
  { facet: "music_type", slug: "ambient", label: "ambient music", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 720 },
  { facet: "music_type", slug: "jazz", label: "jazz", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 600 },
  { facet: "music_type", slug: "hip_hop_rnb", label: "hip-hop and R&B", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 520 },
  { facet: "music_type", slug: "folk_acoustic", label: "folk and acoustic", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 620 },
  { facet: "music_type", slug: "classical", label: "classical music", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 660 },
  { facet: "music_type", slug: "latin_music", label: "Latin music", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 600 },

  // ---- rental_category (adult-only) ----
  { facet: "rental_category", slug: "camera_gear", label: "camera gear", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 680 },
  { facet: "rental_category", slug: "audio_pa_gear", label: "audio and PA gear", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 720 },
  { facet: "rental_category", slug: "musical_instruments", label: "musical instruments", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 680 },
  { facet: "rental_category", slug: "camping_gear", label: "camping gear", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 660 },
  { facet: "rental_category", slug: "power_tools", label: "power tools", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 680 },
  { facet: "rental_category", slug: "rehearsal_space", label: "rehearsal space", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 740 },
  { facet: "rental_category", slug: "photo_studio_space", label: "photo studio space", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 740 },
  { facet: "rental_category", slug: "parking_spot", label: "parking spot", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 640 },

  // ---- dating_preference (adult Dating-only; sensitive) ----
  { facet: "dating_preference", slug: "monogamous", label: "monogamous", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 440 },
  { facet: "dating_preference", slug: "non_monogamous", label: "non-monogamous", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 680 },
  { facet: "dating_preference", slug: "open_relationship", label: "open relationship", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 740 },
  { facet: "dating_preference", slug: "polyamorous", label: "polyamorous", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 760 },
  { facet: "dating_preference", slug: "casual", label: "casual dating", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 520 },
  { facet: "dating_preference", slug: "long_term", label: "serious / long-term", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 460 },
  { facet: "dating_preference", slug: "marriage_minded", label: "marriage-minded", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 600 },
  { facet: "dating_preference", slug: "wants_kids", label: "wants kids", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 520 },
  { facet: "dating_preference", slug: "open_to_kids", label: "open to kids", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 520 },
  { facet: "dating_preference", slug: "has_kids", label: "has kids", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 600 },
  { facet: "dating_preference", slug: "childfree", label: "childfree", teenAllowed: false, allAgesSafe: false, sensitive: true, defaultIdfPm: 600 },

  // ---- lifestyle ----
  { facet: "lifestyle", slug: "smokes", label: "smokes", teenAllowed: false, allAgesSafe: false, adultSubstance: true, defaultIdfPm: 620 },
  { facet: "lifestyle", slug: "no_smoking", label: "smoke-free", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 460 },
  { facet: "lifestyle", slug: "drinks", label: "drinks alcohol", teenAllowed: false, allAgesSafe: false, adultSubstance: true, defaultIdfPm: 380 },
  { facet: "lifestyle", slug: "social_drinker", label: "social drinker", teenAllowed: false, allAgesSafe: false, adultSubstance: true, defaultIdfPm: 400 },
  { facet: "lifestyle", slug: "heavy_drinker", label: "heavy drinker", teenAllowed: false, allAgesSafe: false, adultSubstance: true, sensitive: true, defaultIdfPm: 700 },
  { facet: "lifestyle", slug: "non_drinker", label: "non-drinker", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 560 },
  { facet: "lifestyle", slug: "sober", label: "sober", teenAllowed: false, allAgesSafe: true, sensitive: true, defaultIdfPm: 660 },
  { facet: "lifestyle", slug: "strict_sober", label: "strict sober", teenAllowed: false, allAgesSafe: true, sensitive: true, defaultIdfPm: 740 },
  { facet: "lifestyle", slug: "alcohol_optional", label: "alcohol optional", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 520 },
  { facet: "lifestyle", slug: "420_friendly", label: "420-friendly", teenAllowed: false, allAgesSafe: false, sensitive: true, adultSubstance: true, defaultIdfPm: 640 },
  { facet: "lifestyle", slug: "no_420", label: "no cannabis", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 640 },
  { facet: "lifestyle", slug: "no_drugs", label: "drug-free", teenAllowed: false, allAgesSafe: true, defaultIdfPm: 560 },
  { facet: "lifestyle", slug: "vegan", label: "vegan", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 640 },
  { facet: "lifestyle", slug: "vegetarian", label: "vegetarian", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 560 },
  { facet: "lifestyle", slug: "kosher", label: "kosher", teenAllowed: true, allAgesSafe: true, sensitive: true, defaultIdfPm: 720 },
  { facet: "lifestyle", slug: "halal", label: "halal", teenAllowed: true, allAgesSafe: true, sensitive: true, defaultIdfPm: 720 },
  { facet: "lifestyle", slug: "gluten_free", label: "gluten-free", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 640 },
  { facet: "lifestyle", slug: "severe_allergen", label: "severe food allergy", teenAllowed: true, allAgesSafe: true, sensitive: true, defaultIdfPm: 760 },
  { facet: "lifestyle", slug: "early_bird", label: "early bird", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 540 },
  { facet: "lifestyle", slug: "night_owl", label: "night owl", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 540 },
  { facet: "lifestyle", slug: "daytime_only", label: "daytime only", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 660 },
  { facet: "lifestyle", slug: "wheelchair", label: "wheelchair accessible", teenAllowed: true, allAgesSafe: true, sensitive: true, defaultIdfPm: 780 },
  { facet: "lifestyle", slug: "low_walking", label: "low walking", teenAllowed: true, allAgesSafe: true, sensitive: true, defaultIdfPm: 720 },
  { facet: "lifestyle", slug: "low_noise", label: "low noise", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 660 },
  { facet: "lifestyle", slug: "women_only", label: "women-only venues", teenAllowed: false, allAgesSafe: true, defaultIdfPm: 700 },
  { facet: "lifestyle", slug: "all_ages", label: "all ages", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 640 },
  { facet: "lifestyle", slug: "spend_free", label: "free hangouts", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 580 },
  { facet: "lifestyle", slug: "spend_low", label: "low spend", teenAllowed: true, allAgesSafe: true, defaultIdfPm: 520 },
  { facet: "lifestyle", slug: "spend_moderate", label: "moderate spend", teenAllowed: false, allAgesSafe: true, defaultIdfPm: 440 },
  { facet: "lifestyle", slug: "spend_high", label: "high spend", teenAllowed: false, allAgesSafe: false, defaultIdfPm: 620 },
];

const SORTED_RAW = [...RAW_TAGS].sort((a, b) => {
  const ia = `${a.facet}:${a.slug}`;
  const ib = `${b.facet}:${b.slug}`;
  return ia < ib ? -1 : ia > ib ? 1 : 0;
});

export const TAG_ONTOLOGY: readonly TagNode[] = SORTED_RAW.map((raw, idx) => ({
  id: `${raw.facet}:${raw.slug}`,
  intId: idx,
  facet: raw.facet,
  slug: raw.slug,
  label: raw.label,
  teenAllowed: raw.teenAllowed === true,
  allAgesSafe: raw.allAgesSafe === true,
  sensitive: raw.sensitive === true,
  ...(raw.adultSubstance ? { adultSubstance: true } : {}),
  defaultIdfPm: raw.defaultIdfPm ?? 500,
}));

class ImmutableTagByIdMap extends Map<string, TagNode> {
  constructor(entries: Iterable<readonly [string, TagNode]>) {
    super();
    for (const [key, value] of entries) super.set(key, value);
  }
  set(): this {
    throw new TypeError("TAG_BY_ID is immutable");
  }
  delete(): boolean {
    throw new TypeError("TAG_BY_ID is immutable");
  }
  clear(): void {
    throw new TypeError("TAG_BY_ID is immutable");
  }
}

class ImmutableTagIntByIdMap extends Map<string, number> {
  constructor(entries: Iterable<readonly [string, number]>) {
    super();
    for (const [key, value] of entries) super.set(key, value);
  }
  set(): this {
    throw new TypeError("TAG_INT_BY_ID is immutable");
  }
  delete(): boolean {
    throw new TypeError("TAG_INT_BY_ID is immutable");
  }
  clear(): void {
    throw new TypeError("TAG_INT_BY_ID is immutable");
  }
}

export const TAG_BY_ID: ReadonlyMap<string, TagNode> = new ImmutableTagByIdMap(TAG_ONTOLOGY.map(n => [n.id, n] as const));
export const TAG_INT_BY_ID: ReadonlyMap<string, number> = new ImmutableTagIntByIdMap(TAG_ONTOLOGY.map(n => [n.id, n.intId] as const));

const TAGS_BY_FACET = new Map<TagFacetSlug, TagNode[]>();
for (const node of TAG_ONTOLOGY) {
  const list = TAGS_BY_FACET.get(node.facet);
  if (list) list.push(node);
  else TAGS_BY_FACET.set(node.facet, [node]);
}

export function isKnownTagId(tagId: string): boolean {
  return TAG_BY_ID.has(tagId);
}

export function getTagNode(tagId: string): TagNode | undefined {
  return TAG_BY_ID.get(tagId);
}

export function listTagsByFacet(facet: TagFacetSlug): readonly TagNode[] {
  return TAGS_BY_FACET.get(facet) ?? [];
}

const HOUSING_RELIGION_DIET_BLOCKED = new Set(["lifestyle:kosher", "lifestyle:halal"]);
const ADULT_SUBSTANCE_ALLOWED_LANES: ReadonlySet<TagLaneContext> = new Set(["Date", "Housing"]);

export function isTagAllowedInContext(
  tagId: string,
  lane: TagLaneContext,
  filterMode: TagFilterMode,
  provenance: TagProvenance,
  isMinor: boolean,
  culturalOptIn: boolean = ALLOW_USER_STATED_CULTURAL_PREF,
): boolean {
  const node = TAG_BY_ID.get(tagId);
  if (!node) return false;
  const specAllowed = tagFacetAllowedInLane(
    TAG_FACET_TO_SPEC[node.facet],
    TAG_LANE_TO_SPEC[lane],
    toSpecFilterMode(filterMode),
    toSpecProvenance(provenance),
    isMinor,
    culturalOptIn,
  );
  if (!specAllowed) return false;
  if (isMinor && (!node.teenAllowed || !node.allAgesSafe || node.adultSubstance === true)) return false;
  if (node.id === "lifestyle:420_friendly" || node.id === "lifestyle:no_420") {
    if (!ADULT_SUBSTANCE_ALLOWED_LANES.has(lane)) return false;
  }
  if ((lane === "Housing" || lane === "Exchange") && HOUSING_RELIGION_DIET_BLOCKED.has(node.id)) return false;
  if ((lane === "Hire" || lane === "Gig") && (node.facet === "lifestyle" || node.facet === "pet" || node.facet === "interest")) {
    return false;
  }
  return true;
}

export function privacyScopeForTag(tagId: string, requested?: TagPrivacyScope): TagPrivacyScope {
  const node = TAG_BY_ID.get(tagId);
  const isSensitive = node ? node.sensitive || isProtectedCulturalFacet(TAG_FACET_TO_SPEC[node.facet]) : true;
  if (tagScopeFor(isSensitive) === "AgentPrivateTag") return "agent_private";
  return requested ?? "matchable";
}
