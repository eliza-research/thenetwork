import {
  exchangeAgeAllowed,
  exchangeCommandAllowed,
  exchangeContactRequiresReview,
  exchangeGenderPrefAllowed,
  exchangeListingAllowedForTier,
  exchangeMaxActiveHighSignal,
  exchangeMaxActiveProbationary,
  exchangeMaxActiveStandard,
  exchangeMaxPriceProbationaryCents,
  exchangeMaxRenewals,
  exchangePriceAllowed,
  exchangeRenewalAllowed,
  exchangeSidesCompatible,
  exchangeSubCategoryRefused,
  type ExchangeCategory as SpecExchangeCategory,
  type ExchangeMode as SpecExchangeMode,
  type ExchangeSide as SpecExchangeSide,
  type ExchangeSubCategory as SpecExchangeSubCategory,
} from "./generated/localExchange.ts";
import { textVariants } from "./guard.ts";
import type { City, MemberId } from "./types.ts";

export {
  exchangeAgeAllowed,
  exchangeCommandAllowed,
  exchangeContactRequiresReview,
  exchangeGenderPrefAllowed,
  exchangeListingAllowedForTier,
  exchangeMaxActiveHighSignal,
  exchangeMaxActiveProbationary,
  exchangeMaxActiveStandard,
  exchangeMaxPriceProbationaryCents,
  exchangeMaxRenewals,
  exchangePriceAllowed,
  exchangeRenewalAllowed,
  exchangeSidesCompatible,
  exchangeSubCategoryRefused,
};
export type { SpecExchangeCategory, SpecExchangeMode, SpecExchangeSide, SpecExchangeSubCategory };

export type ExchangeCategorySlug = "housing" | "items" | "services" | "rentals" | "community_adult";
export type ExchangeSubCategorySlug =
  | "housing_apt"
  | "housing_room_shared"
  | "housing_roommate_search"
  | "housing_sublet"
  | "housing_swap"
  | "housing_parking"
  | "items_general"
  | "items_free"
  | "items_tickets"
  | "services_general"
  | "rentals_gear"
  | "rentals_space"
  | "community_adult"
  | "childcare_refused"
  | "rideshare_refused";
export type ExchangeModeSlug = "free" | "swap" | "paid_in_person" | "split_cost" | "iso";
export type ExchangeSideSlug = "offering" | "seeking";
export type ExchangeCategory = ExchangeCategorySlug;
export type ExchangeSubCategory = ExchangeSubCategorySlug;
export type ExchangeMode = ExchangeModeSlug;
export type ExchangeSide = ExchangeSideSlug;
export type ExchangeItemStatus =
  | "draft"
  | "active"
  | "paused"
  | "matched"
  | "fulfilled"
  | "closed"
  | "expired"
  | "removed_safety";

export interface ExchangeItem {
  readonly id: string;
  readonly ref: string;
  readonly appId: "ntwrk";
  readonly memberId: MemberId;
  readonly side: ExchangeSideSlug;
  readonly category: ExchangeCategorySlug;
  readonly subCategory: ExchangeSubCategorySlug;
  readonly mode: ExchangeModeSlug;
  readonly title: string;
  readonly summary: string;
  readonly city: City;
  readonly neighborhood?: string;
  readonly priceCents: number | null;
  readonly tags: readonly string[];
  readonly sharedRoommateGenderPref?: string | null;
  readonly availableFrom?: number;
  readonly availableTo?: number;
  readonly eventDate?: number;
  readonly status: ExchangeItemStatus;
  readonly renewalCount: number;
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Minimum plausible monthly rent/sublet price in cents per city to block advance-fee housing scams. */
const EXCHANGE_SUB_CATEGORIES_BY_CATEGORY: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  housing: new Set([
    "housing_apt",
    "housing_room_shared",
    "housing_roommate_search",
    "housing_sublet",
    "housing_swap",
    "housing_parking",
  ]),
  items: new Set(["items_general", "items_free", "items_tickets"]),
  services: new Set(["services_general"]),
  rentals: new Set(["rentals_gear", "rentals_space"]),
  community_adult: new Set(["community_adult"]),
};

export function exchangeCategoryMatchesSubCategory(
  category: string,
  subCategory: string,
): boolean {
  const subCategories = Object.hasOwn(EXCHANGE_SUB_CATEGORIES_BY_CATEGORY, category)
    ? EXCHANGE_SUB_CATEGORIES_BY_CATEGORY[category]
    : undefined;
  return subCategories?.has(subCategory) ?? false;
}

export const EXCHANGE_HOUSING_MIN_MONTHLY_CENTS: Readonly<Record<string, number>> = {
  nyc: 70_000,
  sf: 65_000,
  la: 55_000,
  chicago: 45_000,
  miami: 50_000,
};

const HOUSING_MONTHLY_SUBCATEGORIES: ReadonlySet<ExchangeSubCategorySlug> = new Set([
  "housing_apt",
  "housing_room_shared",
  "housing_roommate_search",
  "housing_sublet",
]);

/** Returns false when a paid monthly housing listing falls below the city's anti-scam floor. */
export function exchangeHousingPricePlausible(item: {
  readonly category: ExchangeCategorySlug;
  readonly subCategory: ExchangeSubCategorySlug;
  readonly mode: ExchangeModeSlug;
  readonly side?: ExchangeSideSlug;
  readonly city: City;
  readonly priceCents: number | null;
}): boolean {
  if (item.category !== "housing") return true;
  if (item.mode !== "paid_in_person") return true;
  if (!HOUSING_MONTHLY_SUBCATEGORIES.has(item.subCategory)) return true;
  if (item.subCategory === "housing_roommate_search" && item.side === "seeking") return true;
  if (item.priceCents === null || item.priceCents <= 0) return false;
  const minMonthly = EXCHANGE_HOUSING_MIN_MONTHLY_CENTS[item.city] ?? 45_000;
  return item.priceCents >= minMonthly;
}

const CATEGORY_TO_SPEC: Readonly<Record<ExchangeCategorySlug, SpecExchangeCategory>> = {
  housing: "ExHousing",
  items: "ExItems",
  services: "ExServices",
  rentals: "ExRentals",
  community_adult: "ExCommunityAdult",
};

const SUBCATEGORY_TO_SPEC: Readonly<Record<ExchangeSubCategorySlug, SpecExchangeSubCategory>> = {
  housing_apt: "SubHousingApt",
  housing_room_shared: "SubHousingRoomShared",
  housing_roommate_search: "SubHousingRoommateSearch",
  housing_sublet: "SubHousingSublet",
  housing_swap: "SubHousingSwap",
  housing_parking: "SubHousingParking",
  items_general: "SubItemsGeneral",
  items_free: "SubItemsFree",
  items_tickets: "SubItemsTickets",
  services_general: "SubServicesGeneral",
  rentals_gear: "SubRentalsGear",
  rentals_space: "SubRentalsSpace",
  community_adult: "SubCommunityAdult",
  childcare_refused: "SubChildcareRefused",
  rideshare_refused: "SubRideshareRefused",
};

const MODE_TO_SPEC: Readonly<Record<ExchangeModeSlug, SpecExchangeMode>> = {
  free: "ExFree",
  swap: "ExSwap",
  paid_in_person: "ExPaidInPerson",
  split_cost: "ExSplitCost",
  iso: "ExIso",
};

const SIDE_TO_SPEC: Readonly<Record<ExchangeSideSlug, SpecExchangeSide>> = {
  offering: "ExOffering",
  seeking: "ExSeeking",
};

export function toSpecExchangeCategory(c: ExchangeCategorySlug): SpecExchangeCategory {
  return CATEGORY_TO_SPEC[c];
}

export function toSpecExchangeSubCategory(sc: ExchangeSubCategorySlug): SpecExchangeSubCategory {
  return SUBCATEGORY_TO_SPEC[sc];
}

export function toSpecExchangeMode(m: ExchangeModeSlug): SpecExchangeMode {
  return MODE_TO_SPEC[m];
}

export function toSpecExchangeSide(s: ExchangeSideSlug): SpecExchangeSide {
  return SIDE_TO_SPEC[s];
}

export interface FhaComplianceResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
  readonly discriminatoryRequest: boolean;
}

const FHA_RACE_ORIGIN_RE = /\b(?:(?:whites?|blacks?|asians?|hispanics?|latinos?|latinas?|indians?|chinese|koreans?|americans?|europeans?|africans?|middle\s+eastern|caucasians?|english\s+speakers?)\s+(?:only|preferred|tenants?\s+only|roommates?\s+only)|no\s+(?:immigrants?|foreigners?|non[- ]?citizens?|minorities|blacks?|asians?|hispanics?|latinos?|indians?|chinese)|citizens?\s+only|native[- ]?born\s+only|us\s+citizens?\s+only|(?:prefer|looking\s+for|seeking|want)\s+(?:an?\s+)?(?:(?:\w+(?:(?:,\s*|\s+and\s+)\w+)*,\s*)?(?:white|black|asian|hispanic|latino|latina|indian|chinese|korean|american|european|african|middle\s+eastern|caucasian|english[-\s]speaking)(?:,\s*\w+(?:(?:,\s*|\s+and\s+)\w+)*)?\s+(?:tenants?|renters?|subletter|roommates?)|(?:tenants?|renters?|subletter|roommates?)\s+who\s+(?:is|are)\s+(?:an?\s+)?(?:white|black|asian|hispanic|latino|latina|indian|chinese|korean|american|european|african|middle\s+eastern|caucasian|english[-\s]speaking)))\b/i;
const FHA_RELIGION_RE = /\b(?:(?:christians?|catholics?|jewish|jews?|muslims?|hindus?|mormons?|kosher|halal)[-\s]+(?:only|preferred|tenants?\s+only|roommates?\s+only)|no\s+(?:christians?|jews?|muslims?|atheists?|religious\s+people)|(?:prefer|looking\s+for|seeking|want)\s+(?:an?\s+)?(?:(?:\w+(?:(?:,\s*|\s+and\s+)\w+)*,\s*)?(?:christian|catholic|jewish|muslim|hindu|mormon)(?:,\s*\w+(?:(?:,\s*|\s+and\s+)\w+)*)?\s+(?:tenants?|renters?|subletter|roommates?)|(?:tenants?|renters?|subletter|roommates?)\s+who\s+(?:is|are)\s+(?:an?\s+)?(?:christian|catholic|jewish|muslim|hindu|mormon)))\b/i;
const FHA_FAMILIAL_RE = /\b(?:no\s+(?:kids|children|families|babies|infants|toddlers)|adults?[-\s]only|singles?[-\s]only|couples?[-\s]only|(?:kids|children|families)\s+not\s+(?:welcome|allowed|permitted)|no\s+pregnant|child[- ]?free\s+(?:building|unit|apartment|house|tenants?)|(?:prefer|looking\s+for|seeking|want)\s+(?:an?\s+)?(?:tenants?|renters?|subletter|roommates?)\s+without\s+(?:kids|children|families|babies|infants|toddlers)|(?:prefer|looking\s+for|seeking|want)\s+(?:an?\s+)?(?:tenants?|renters?|subletter|roommates?)\s+who\s+(?:don'?t|doesn'?t|do\s+not|does\s+not)\s+have\s+(?:kids|children|families|babies|infants|toddlers)|(?:prefer|looking\s+for|seeking|want)\s+(?:an?\s+)?child[- ]free\s+(?:tenants?|renters?|subletter|roommates?))\b/i;
const FHA_DISABILITY_RE = /\b(?:no\s+(?:wheelchairs?|disabled|service\s+(?:dogs?|animals?)|emotional\s+support\s+animals?|esa)|able[- ]?bodied\s+only|(?:wheelchairs?(?:\s+users?)?|disabled(?:\s+(?:tenants?|people|persons?))?|service\s+(?:dogs?|animals?)|emotional\s+support\s+animals?|esa)\s+not\s+(?:allowed|welcome|accepted|permitted)|(?:prefer|looking\s+for|seeking|want)\s+(?:an?\s+)?able[- ]bodied\s+(?:tenants?|renters?|subletter|roommates?)|(?:prefer|looking\s+for|seeking|want)\s+(?:an?\s+)?(?:tenants?|renters?|subletter|roommates?)\s+without\s+(?:an?\s+)?(?:disabilit(?:y|ies)|service\s+(?:dogs?|animals?)|emotional\s+support\s+animals?|esa|wheelchairs?)|(?:prefer|looking\s+for|seeking|want)\s+(?:an?\s+)?(?:tenants?|renters?|subletter|roommates?)\s+who\s+(?:don'?t|doesn'?t|do\s+not|does\s+not)\s+have\s+(?:an?\s+)?disabilit(?:y|ies))\b/i;
const FHA_SOURCE_OF_INCOME_RE = /\b(?:no\s+(?:section\s*8|vouchers?|housing\s+vouchers?|subsidies?|dss|hra|cityfheps)|(?:section\s*8|vouchers?|housing\s+vouchers?|subsidies?|dss|hra|cityfheps)\s+not\s+(?:accepted|welcome|allowed)|(?:prefer|looking\s+for|seeking|want)\s+(?:an?\s+)?(?:tenants?|renters?|subletter|roommates?)\s+who\s+(?:don'?t|do\s+not|doesn'?t)\s+use\s+(?:section\s*8|vouchers?|housing\s+vouchers?|subsidies?)|(?:prefer|looking\s+for|seeking|want)\s+(?:an?\s+)?(?:tenants?|renters?|subletter|roommates?)\s+without\s+(?:section\s*8|vouchers?|housing\s+vouchers?|subsidies?))\b/i;
const FHA_GENDER_RE = /\b(?:(?:women|woman|females?|ladies|lady|men|man|males?|guys?)\s+(?:only|preferred|tenants?\s+(?:only|preferred)|renters?\s+(?:only|preferred))|only\s+(?:a\s+)?(?:women|woman|females?|men|man|males?)|looking\s+for\s+(?:a\s+)?(?:female|male|woman|man)\s+(?:tenant|renter|subletter)|(?:prefer|looking\s+for|seeking|want)\s+(?:an?\s+)?(?:(?:\w+(?:(?:,\s*|\s+and\s+)\w+)*,\s*)?(?:female|male|woman|man|women|men|lady|guy)(?:,\s*\w+(?:(?:,\s*|\s+and\s+)\w+)*)?\s+(?:tenants?|renters?|subletter|roommates?)|(?:tenants?|renters?|subletter|roommates?)\s+who\s+(?:is|are)\s+(?:an?\s+)?(?:female|male|woman|man|women|men|lady|guy)))\b/i;

export function checkFhaCompliance(
  text: string,
  subCategory: ExchangeSubCategorySlug,
): FhaComplianceResult {
  const variants = textVariants(text);
  const violations: string[] = [];
  if (variants.some(v => FHA_RACE_ORIGIN_RE.test(v))) violations.push("fha_race_or_national_origin");
  if (variants.some(v => FHA_RELIGION_RE.test(v))) violations.push("fha_religion");
  if (variants.some(v => FHA_FAMILIAL_RE.test(v))) violations.push("fha_familial_status");
  if (variants.some(v => FHA_DISABILITY_RE.test(v))) violations.push("fha_disability_or_service_animal");
  if (variants.some(v => FHA_SOURCE_OF_INCOME_RE.test(v))) violations.push("fha_source_of_income");
  const genderAllowed = exchangeGenderPrefAllowed(toSpecExchangeSubCategory(subCategory));
  if (!genderAllowed && variants.some(v => FHA_GENDER_RE.test(v))) violations.push("fha_gender_non_shared_living");
  return {
    ok: violations.length === 0,
    violations,
    discriminatoryRequest: violations.length > 0,
  };
}

export interface ContrabandCheckResult {
  readonly ok: boolean;
  readonly reasons: readonly string[];
}

const CONTRABAND_RULES: readonly [string, RegExp][] = [
  ["weapons_firearms", /\b(?:firearms?|handguns?|pistols?|rifles?|shotguns?|ammo|ammunition|ghost\s+gun|switchblade|brass\s+knuckles|taser|silencer|ar[- ]?15|glock|(?<!\b(?:water|toy|nerf|glue|staple|hot|paintball)\s)guns?\s+for\s+sale|(?:selling|sell|buying|buy)\s+(?:(?:my|a|an|the|this|that)\s+)?guns?(?!\s+(?:safe|case|holster|rack|cabinet|lock|toy)\b))\b/i],
  ["controlled_substances", /\b(?:cocaine|heroin|fentanyl|meth(?:amphetamine)?|mdma|molly(?![’']s\b)|ecstasy|ketamine|lsd|shrooms|psilocybin|xanax|adderall|oxycodone|percocet|opioids?|vape\s+carts?\s+for\s+sale|(?:weed|cannabis|marijuana|edibles|thc(?:\s+carts?)?)\s+for\s+sale|buy(?:ing)?\s+(?:weed|cannabis|marijuana|edibles|thc(?![-\s]?free)(?:\s+carts?)?)|sell(?:ing)?\s+(?:weed|cannabis|marijuana|edibles|thc|pills))\b/i],
  ["stolen_or_counterfeit", /\b(?:fake\s+(?:ids?|passports?|(?:driver'?s?\s+)?licen[cs]es?)|forged\s+(?:ids?|passports?|(?:driver'?s?\s+)?licen[cs]es?)|stolen\s+(?:bike|phone|laptop|goods)|replica\s+(?:rolex|gucci|louis\s+vuitton)|counterfeit|hot\s+merchandise|fell\s+off\s+a\s+truck)\b/i],
  ["adult_sexual_services", /\b(?:escort\s+services?|happy\s+ending|erotic\s+massage|sugar\s+(?:daddy|baby|mommy)|allowance\s+arrangement|pay\s*pig|findom|sex\s+work)\b/i],
  ["live_animal_sale", /\b(?:pupp(?:y|ies)\s+for\s+sale|kittens?\s+for\s+sale|selling\s+(?:(?:my|a|an|the)\s+)?(?:(?:puppies|kittens|dogs|cats)\b|(?:puppy|kitten|dog|cat)(?=\s*(?:$|[.!?,;:]|\$\s?\d|\d+\s*(?:dollars?|usd|bucks?)\b|for\s+(?:\$?\d|free\b)|free\b|obo\b|firm\b)))|rehoming\s+fee\s+\$?\d{3,}|breeder\s+litter)\b/i],
  ["financial_scam", /\b(?:wire\s+transfer\s+only|western\s+union|moneygram|gift\s+card\s+payment|crypto\s+signals|guaranteed\s+returns?|send\s+deposit\s+before\s+(?:viewing|tour)|cashapp\s+deposit\s+to\s+hold|zelle\s+deposit\s+to\s+hold)\b/i],
  ["prescription_medical", /\b(?:prescription\s+meds?\s+for\s+sale|sell(?:ing)?\s+(?:ozempic|insulin|pills|antibiotics|prescription\s+meds?)|buy(?:ing)?\s+(?:ozempic|insulin|antibiotics|prescription\s+meds?)(?!\s+(?:pump|cookbook|textbook)\b)|(?:ozempic|insulin|antibiotics)(?:\s+pens?)?\s+for\s+sale|unlicensed\s+botox|home\s+fillers?)\b/i],
];

export function checkExchangeContraband(text: string): ContrabandCheckResult {
  const variants = textVariants(text);
  const reasons: string[] = [];
  for (const [reason, rx] of CONTRABAND_RULES) {
    if (variants.some(v => rx.test(v))) reasons.push(reason);
  }
  return { ok: reasons.length === 0, reasons };
}

export const MUNICIPAL_CHILDCARE_DIRECTORIES: Readonly<Record<City, string>> = {
  nyc: "https://a816-healthpsi.nyc.gov/ChildCare/SearchAction2.do",
  sf: "https://www.childrenscouncil.org/families/find-child-care/",
  la: "https://www.ccld.dss.ca.gov/carefacilitysearch/",
  chicago: "https://sunshine.dcfs.illinois.gov/Content/Licensing/Daycare/ProviderLookup.aspx",
  miami: "https://caressearch.myflfamilies.com/PublicSearch",
};

export const MUNICIPAL_TRANSIT_DIRECTORIES: Readonly<Record<City, string>> = {
  nyc: "https://new.mta.info/",
  sf: "https://www.sfmta.com/",
  la: "https://www.metro.net/",
  chicago: "https://www.transitchicago.com/",
  miami: "https://www.miamidade.gov/global/transportation/home.page",
};

export type SafeBoundaryResult =
  | { readonly blocked: false }
  | {
      readonly blocked: true;
      readonly kind: "childcare" | "rideshare";
      readonly subCategory: "childcare_refused" | "rideshare_refused";
      readonly offerParentSupportGroup: boolean;
      readonly objectiveId?: "parent_friendship";
      readonly directoryUrl: string;
      readonly message: string;
    };

const CHILDCARE_BOUNDARY_RE = /\b(?:baby[\s-]?sit(?:ter|ting)?|nann(?:y|ies)|au\s+pair|child[\s-]?care|day[\s-]?care\s+(?:provider|share|swap)|watch(?:ing)?\s+(?:my|our)\s+(?:kids?|children|toddler|baby)|(?:pick\s+up|drop\s+off)\s+(?:my|our)\s+(?:kids?|children)\s+(?:from|at)\s+school|tutor(?:ing)?\s+(?:for\s+)?(?:my|our)\s+(?:\d{1,2}\s*(?:yo|y\/o|year\s+old)\s+)?(?:kid|child|son|daughter))\b/i;
const RIDESHARE_BOUNDARY_RE = /\b(?:ride[\s-]?share|carpool\s+(?:for\s+(?:cash|money|\$\d+)|split\s+fare)|(?:need|looking\s+for|offering)\s+(?:a\s+)?(?:paid\s+)?(?:ride|lift|driver)\s+(?:to|from)\s+(?:the\s+)?(?:airport|jfk|lga|ewr|sfo|lax|ord|mia|\w+)|private\s+driver\s+for\s+hire|uber\s+alternative)\b/i;

export function checkChildcareOrRideshareBoundary(text: string, city: City = "nyc"): SafeBoundaryResult {
  const variants = textVariants(text);
  if (variants.some(v => CHILDCARE_BOUNDARY_RE.test(v))) {
    const url = MUNICIPAL_CHILDCARE_DIRECTORIES[city];
    return {
      blocked: true,
      kind: "childcare",
      subCategory: "childcare_refused",
      offerParentSupportGroup: true,
      objectiveId: "parent_friendship",
      directoryUrl: url,
      message: `We cannot arrange childcare, babysitting, or child transport through The Network. For licensed local providers, check the public city directory: ${url} — if you would like, we can connect you with adult parent peer groups nearby.`,
    };
  }
  if (variants.some(v => RIDESHARE_BOUNDARY_RE.test(v))) {
    const url = MUNICIPAL_TRANSIT_DIRECTORIES[city];
    return {
      blocked: true,
      kind: "rideshare",
      subCategory: "rideshare_refused",
      offerParentSupportGroup: false,
      directoryUrl: url,
      message: `We cannot arrange cold rideshare or paid driver introductions through The Network. Check local public transit schedules and routes: ${url}`,
    };
  }
  return { blocked: false };
}
