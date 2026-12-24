import type { Facet } from "./types.ts";

export const VENUE_RED_LINE_TAGS = [
  "strict_sober",
  "non_drinker",
  "alcohol_optional",
  "halal",
  "kosher",
  "gluten_free",
  "severe_allergen",
  "wheelchair",
  "low_walking",
  "low_noise",
  "daytime_only",
  "women_only",
  "all_ages",
] as const;

export type VenueRedLineTag = (typeof VENUE_RED_LINE_TAGS)[number];

export const STRICT_SOBER_TOKENS: ReadonlySet<string> = new Set([
  "strict_sober",
  "sober",
  "recovery",
  "no_alcohol",
  "alcohol_free",
  "alcohol_boundary",
  "sobriety_wellness",
  "dealbreaker:alcohol",
]);

export const NON_DRINKER_TOKENS: ReadonlySet<string> = new Set([
  "non_drinker",
  "nondrinker",
  "love:drinking:never",
  "love:drinking:none",
  "love:drinking:never",
  "love:drinking:none",
  "drinking:never",
  "drinking:none",
  "alcohol:none",
  ...STRICT_SOBER_TOKENS,
]);

export const DRINKING_VALUE_NON_DRINKER_TOKENS: ReadonlySet<string> = new Set([
  "never",
  "none",
  "non_drinker",
  "nondrinker",
  ...STRICT_SOBER_TOKENS,
]);

export const ALCOHOL_OPTIONAL_TOKENS: ReadonlySet<string> = new Set([
  "alcohol_optional",
  "low_alcohol",
  "sober_curious",
  "mocktail_friendly",
]);

export const VEGETARIAN_TOKENS: ReadonlySet<string> = new Set([
  "vegetarian",
]);

export const VEGAN_TOKENS: ReadonlySet<string> = new Set([
  "vegan",
]);

export const HALAL_TOKENS: ReadonlySet<string> = new Set([
  "halal",
]);

export const KOSHER_TOKENS: ReadonlySet<string> = new Set([
  "kosher",
]);

export const GLUTEN_FREE_TOKENS: ReadonlySet<string> = new Set([
  "gluten_free",
  "celiac",
]);

export const SEVERE_ALLERGEN_TOKENS: ReadonlySet<string> = new Set([
  "severe_allergen",
  "nut_allergy",
  "peanut_allergy",
  "shellfish_allergy",
]);

export const WHEELCHAIR_TOKENS: ReadonlySet<string> = new Set([
  "wheelchair",
  "wheelchair_accessible",
]);

export const LOW_WALKING_TOKENS: ReadonlySet<string> = new Set([
  "low_walking",
  "mobility",
  "no_hiking",
  ...WHEELCHAIR_TOKENS,
]);

export const SMOKE_FREE_TOKENS: ReadonlySet<string> = new Set([
  "smoke_free",
  "no_smoking",
  "non_smoker",
  "love:dealbreaker:smoker",
  "love:dealbreaker:smoker",
]);

export const LOW_NOISE_TOKENS: ReadonlySet<string> = new Set([
  "low_noise",
  "quiet_only",
  "hearing_accessible",
]);

export const DAYTIME_ONLY_TOKENS: ReadonlySet<string> = new Set([
  "daytime_only",
  "daytime",
  "no_after_dark",
]);

export const WOMEN_ONLY_TOKENS: ReadonlySet<string> = new Set([
  "women_only",
]);

export const ALL_AGES_TOKENS: ReadonlySet<string> = new Set([
  "all_ages",
  "all_ages_only",
]);

export interface MemberRedLines {
  readonly strictSober: boolean;
  readonly nonDrinker: boolean;
  readonly alcoholOptional: boolean;
  readonly vegetarian: boolean;
  readonly vegan: boolean;
  readonly halal: boolean;
  readonly kosher: boolean;
  readonly glutenFree: boolean;
  readonly severeAllergen: boolean;
  readonly wheelchairNeeded: boolean;
  readonly lowWalking: boolean;
  readonly smokeFree: boolean;
  readonly lowNoiseRequired: boolean;
  readonly daytimeOnly: boolean;
  readonly womenOnly: boolean;
  readonly allAgesOnly: boolean;
  readonly hasVenueRedLines: boolean;
}

const BIT_STRICT_SOBER = 1 << 0;
const BIT_NON_DRINKER = 1 << 1;
const BIT_ALCOHOL_OPTIONAL = 1 << 2;
const BIT_VEGETARIAN = 1 << 3;
const BIT_VEGAN = 1 << 4;
const BIT_HALAL = 1 << 5;
const BIT_KOSHER = 1 << 6;
const BIT_GLUTEN_FREE = 1 << 7;
const BIT_SEVERE_ALLERGEN = 1 << 8;
const BIT_WHEELCHAIR = 1 << 9;
const BIT_LOW_WALKING = 1 << 10;
const BIT_SMOKE_FREE = 1 << 11;
const BIT_LOW_NOISE = 1 << 12;
const BIT_DAYTIME_ONLY = 1 << 13;
const BIT_WOMEN_ONLY = 1 << 14;
const BIT_ALL_AGES = 1 << 15;

const RED_LINE_TOKEN_BITS = new Map<string, number>();
for (const [tokens, bit] of [
  [STRICT_SOBER_TOKENS, BIT_STRICT_SOBER],
  [NON_DRINKER_TOKENS, BIT_NON_DRINKER],
  [ALCOHOL_OPTIONAL_TOKENS, BIT_ALCOHOL_OPTIONAL],
  [VEGETARIAN_TOKENS, BIT_VEGETARIAN],
  [VEGAN_TOKENS, BIT_VEGAN],
  [HALAL_TOKENS, BIT_HALAL],
  [KOSHER_TOKENS, BIT_KOSHER],
  [GLUTEN_FREE_TOKENS, BIT_GLUTEN_FREE],
  [SEVERE_ALLERGEN_TOKENS, BIT_SEVERE_ALLERGEN],
  [WHEELCHAIR_TOKENS, BIT_WHEELCHAIR],
  [LOW_WALKING_TOKENS, BIT_LOW_WALKING],
  [SMOKE_FREE_TOKENS, BIT_SMOKE_FREE],
  [LOW_NOISE_TOKENS, BIT_LOW_NOISE],
  [DAYTIME_ONLY_TOKENS, BIT_DAYTIME_ONLY],
  [WOMEN_ONLY_TOKENS, BIT_WOMEN_ONLY],
  [ALL_AGES_TOKENS, BIT_ALL_AGES],
] as const) {
  for (const token of tokens) {
    RED_LINE_TOKEN_BITS.set(token, (RED_LINE_TOKEN_BITS.get(token) ?? 0) | bit);
  }
}

function tokenBits(raw: string): number {
  const low = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!low) return 0;
  let bits = RED_LINE_TOKEN_BITS.get(low) ?? 0;
  const colon = low.lastIndexOf(":");
  // A negation anywhere in the namespace negates the token ("not:diet:halal"),
  // not only the segment right before the named red line ("diet:not:halal").
  const negated = colon >= 0 && low.slice(0, colon).split(":").some(part => /^(?:not|no|never|non|false|anti)$/.test(part));
  if (colon >= 0 && !negated) {
    const suffix = RED_LINE_TOKEN_BITS.get(low.slice(colon + 1));
    if (suffix !== undefined) bits |= suffix;
  }
  return bits;
}

export function extractMemberRedLines(
  facets: readonly Pick<Facet, "tags" | "value">[],
  extraTokens: readonly string[] = [],
): MemberRedLines {
  let mask = 0;
  for (let i = 0; i < facets.length; i++) {
    const f = facets[i]!;
    const tags = f.tags;
    for (let j = 0; j < tags.length; j++) {
      mask |= tokenBits(tags[j]!);
    }
    if (f.value) mask |= tokenBits(f.value);
  }
  for (let i = 0; i < extraTokens.length; i++) {
    mask |= tokenBits(extraTokens[i]!);
  }

  const strictSober = (mask & BIT_STRICT_SOBER) !== 0;
  const nonDrinker = strictSober || (mask & BIT_NON_DRINKER) !== 0;
  const alcoholOptional = nonDrinker || (mask & BIT_ALCOHOL_OPTIONAL) !== 0;
  const vegetarian = (mask & BIT_VEGETARIAN) !== 0;
  const vegan = (mask & BIT_VEGAN) !== 0;
  const halal = (mask & BIT_HALAL) !== 0;
  const kosher = (mask & BIT_KOSHER) !== 0;
  const glutenFree = (mask & BIT_GLUTEN_FREE) !== 0;
  const severeAllergen = (mask & BIT_SEVERE_ALLERGEN) !== 0;
  const wheelchairNeeded = (mask & BIT_WHEELCHAIR) !== 0;
  const lowWalking = wheelchairNeeded || (mask & BIT_LOW_WALKING) !== 0;
  const smokeFree = (mask & BIT_SMOKE_FREE) !== 0;
  const lowNoiseRequired = (mask & BIT_LOW_NOISE) !== 0;
  const daytimeOnly = (mask & BIT_DAYTIME_ONLY) !== 0;
  const womenOnly = (mask & BIT_WOMEN_ONLY) !== 0;
  const allAgesOnly = (mask & BIT_ALL_AGES) !== 0;
  const hasVenueRedLines = mask !== 0;

  return {
    strictSober,
    nonDrinker,
    alcoholOptional,
    vegetarian,
    vegan,
    halal,
    kosher,
    glutenFree,
    severeAllergen,
    wheelchairNeeded,
    lowWalking,
    smokeFree,
    lowNoiseRequired,
    daytimeOnly,
    womenOnly,
    allAgesOnly,
    hasVenueRedLines,
  };
}

/**
 * Closed set of canonical machine-generated red-line boundary enum tokens stored in
 * `network.facets` (`kind = 'boundary'`, `privacy_scope = 'agent_private'`).
 *
 * These fixed enum identifiers are non-identifying system codes shared across many members —
 * NEVER free-text personal prose, names, secrets, custom notes, or canaries.
 */
export const CANONICAL_RED_LINE_ENUM_TOKENS: ReadonlySet<string> = new Set([
  ...VENUE_RED_LINE_TAGS,
  "vegetarian",
  "vegan",
  "smoke_free",
  "nondrinker",
  "no_alcohol",
  "alcohol_free",
  "alcohol_boundary",
  "sober_curious",
  "mocktail_friendly",
  "low_alcohol",
  "nut_allergy",
  "peanut_allergy",
  "shellfish_allergy",
  "wheelchair_accessible",
  "no_smoking",
  "non_smoker",
  "quiet_only",
  "hearing_accessible",
  "no_after_dark",
  "all_ages_only",
  "no_hiking",
]);

/**
 * Closed set of personal dietary/health/accessibility/sobriety red-line boundary enum tokens
 * enforced as private vocabulary in cross-member leak checks when held by another member.
 * Excludes generic venue tags like `all_ages` so public event descriptions are never falsely
 * tripped while personal boundaries (`vegetarian`, `vegan`, `wheelchair_accessible`, `nut_allergy`,
 * `strict_sober`, `halal`, etc.) remain 100% protected across members.
 */
export const PRIVATE_BOUNDARY_VOCAB_TOKENS: ReadonlySet<string> = new Set([
  "strict_sober",
  "non_drinker",
  "nondrinker",
  "no_alcohol",
  "alcohol_free",
  "alcohol_boundary",
  "vegetarian",
  "vegan",
  "halal",
  "kosher",
  "gluten_free",
  "severe_allergen",
  "nut_allergy",
  "peanut_allergy",
  "shellfish_allergy",
  "wheelchair",
  "wheelchair_accessible",
  "low_walking",
  "hearing_accessible",
  "smoke_free",
  "no_smoking",
  "non_smoker",
  "low_noise",
  "quiet_only",
  "daytime_only",
  "no_after_dark",
  "women_only",
  "no_hiking",
]);

/**
 * Returns the normalized canonical red-line enum token ONLY when `facet` is a closed-set
 * `boundary` enum code (e.g. `strict_sober`, `halal`, `wheelchair`).
 *
 * Returns `undefined` for ALL free-text private prose, names, secrets, custom notes, canaries,
 * and non-boundary facets (including `availability_pattern` summaries), ensuring they are NEVER
 * exempted from cross-member leak checks.
 */
export function canonicalRedLineEnumToken(
  facet: { readonly kind: string; readonly value: string },
): string | undefined {
  if (facet.kind !== "boundary") return undefined;
  const trimmed = facet.value.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.toLowerCase().replace(/^redline:/, "");
  return CANONICAL_RED_LINE_ENUM_TOKENS.has(normalized) ? normalized : undefined;
}
