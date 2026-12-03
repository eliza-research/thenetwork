import {
  getCity,
  HOUR,
  type City,
  type ExternalRecKind,
  type ExternalRecProviderId,
  type RawExternalCandidate,
  type SanitizedExternalQuery,
} from "@thenetwork/core";
import type {
  ExternalRecFetchContext,
  ExternalRecProvider,
  ExternalRecProviderPacing,
  ExternalRecProviderResult,
} from "./types.ts";

export interface LocalExchangeCategorySpec {
  readonly code: string;
  readonly exchangeCategory: string;
  readonly kind: ExternalRecKind;
  readonly domain: "exchange";
}

export const SAFE_LOCAL_EXCHANGE_CATEGORIES: Readonly<Record<string, LocalExchangeCategorySpec>> = {
  housing: { code: "apa", exchangeCategory: "housing", kind: "ExtClassifiedExchange", domain: "exchange" },
  housing_apt: { code: "apa", exchangeCategory: "housing_apt", kind: "ExtClassifiedExchange", domain: "exchange" },
  housing_room_shared: { code: "roo", exchangeCategory: "housing_roommate_search", kind: "ExtClassifiedExchange", domain: "exchange" },
  housing_roommate_search: { code: "roo", exchangeCategory: "housing_roommate_search", kind: "ExtClassifiedExchange", domain: "exchange" },
  housing_sublet: { code: "sub", exchangeCategory: "housing_sublet", kind: "ExtClassifiedExchange", domain: "exchange" },
  items: { code: "sss", exchangeCategory: "items", kind: "ExtClassifiedExchange", domain: "exchange" },
  items_free: { code: "zip", exchangeCategory: "items", kind: "ExtClassifiedExchange", domain: "exchange" },
  items_bikes: { code: "bik", exchangeCategory: "items", kind: "ExtClassifiedExchange", domain: "exchange" },
  items_furniture: { code: "fua", exchangeCategory: "items", kind: "ExtClassifiedExchange", domain: "exchange" },
  items_electronics: { code: "ela", exchangeCategory: "items", kind: "ExtClassifiedExchange", domain: "exchange" },
  services: { code: "bbb", exchangeCategory: "services", kind: "ExtClassifiedExchange", domain: "exchange" },
  rentals: { code: "spaces", exchangeCategory: "rentals", kind: "ExtClassifiedExchange", domain: "exchange" },
  spaces: { code: "spaces", exchangeCategory: "rentals", kind: "ExtClassifiedExchange", domain: "exchange" },
  coworking: { code: "spaces", exchangeCategory: "rentals", kind: "ExtClassifiedExchange", domain: "exchange" },
};

const BLOCKED_EXCHANGE_CATEGORIES = new Set([
  "cas",
  "stp",
  "msr",
  "ppa",
  "rnr",
  "kid",
  "chc",
  "rid",
  "bar",
  "escort",
  "childcare",
  "weapons",
  "drugs",
]);

interface CityExchangeSlugs {
  readonly label: string;
  readonly zillow: string;
  readonly hotpads: string;
  readonly spareroom: string;
  readonly facebookMarketplace: string;
  readonly furnishedFinder: string;
  readonly listingsProject?: string;
  readonly peerspace: string;
  readonly craigslist: string;
  readonly hasStreetEasy?: boolean;
  readonly hasLeasebreak?: boolean;
}

const CITY_EXCHANGE_SLUGS: Readonly<Record<City, CityExchangeSlugs>> = {
  nyc: {
    label: "New York City",
    zillow: "new-york-ny",
    hotpads: "new-york-ny",
    spareroom: "newyork",
    facebookMarketplace: "nyc",
    furnishedFinder: "us--ny--new-york",
    listingsProject: "new-york-city",
    peerspace: "new-york-ny",
    craigslist: "newyork",
    hasStreetEasy: true,
    hasLeasebreak: true,
  },
  sf: {
    label: "San Francisco",
    zillow: "san-francisco-ca",
    hotpads: "san-francisco-ca",
    spareroom: "sanfrancisco",
    facebookMarketplace: "sanfrancisco",
    furnishedFinder: "us--ca--san-francisco",
    listingsProject: "san-francisco",
    peerspace: "san-francisco-ca",
    craigslist: "sfbay",
  },
  la: {
    label: "Los Angeles",
    zillow: "los-angeles-ca",
    hotpads: "los-angeles-ca",
    spareroom: "losangeles",
    facebookMarketplace: "la",
    furnishedFinder: "us--ca--los-angeles",
    listingsProject: "los-angeles",
    peerspace: "los-angeles-ca",
    craigslist: "losangeles",
  },
  chicago: {
    label: "Chicago",
    zillow: "chicago-il",
    hotpads: "chicago-il",
    spareroom: "chicago",
    facebookMarketplace: "chicago",
    furnishedFinder: "us--il--chicago",
    peerspace: "chicago-il",
    craigslist: "chicago",
  },
  miami: {
    label: "Miami",
    zillow: "miami-fl",
    hotpads: "miami-fl",
    spareroom: "miami",
    facebookMarketplace: "miami",
    furnishedFinder: "us--fl--miami",
    peerspace: "miami-fl",
    craigslist: "miami",
  },
};

export function craigslistSlugForCity(city: City): string | undefined {
  return getCity(city)?.externalSlugs?.craigslist ?? CITY_EXCHANGE_SLUGS[city]?.craigslist;
}

function sanitizeSearchTerms(publicTags: readonly string[]): string {
  const words = publicTags
    .map((t) =>
      t
        .split(":")
        .pop()!
        .replace(/[_-]+/g, " ")
        .replace(/[^a-zA-Z ]+/g, " ")
        .trim(),
    )
    .filter((w) => w.length >= 2)
    .slice(0, 3);
  return words.join(" ").slice(0, 48).trim();
}

function buildDeepLinksForQuery(
  query: SanitizedExternalQuery,
  spec: LocalExchangeCategorySpec,
  slugs: CityExchangeSlugs,
): RawExternalCandidate[] {
  const searchTerms = sanitizeSearchTerms(query.publicTags);
  const querySuffix = searchTerms ? ` (${searchTerms})` : "";
  const encodedQuery = searchTerms ? encodeURIComponent(searchTerms) : "";
  const clSlug = craigslistSlugForCity(query.city) ?? slugs.craigslist;
  const out: RawExternalCandidate[] = [];

  const pushLink = (
    idPart: string,
    title: string,
    summary: string,
    url: string,
    extraTags: readonly string[],
  ): void => {
    out.push({
      id: `lx:${query.city}:${spec.exchangeCategory}:${idPart}`,
      provider: "local_exchange_deeplink",
      kind: "ExtClassifiedExchange",
      domain: "exchange",
      category: spec.exchangeCategory,
      title,
      summary,
      url,
      tags: [...new Set([...query.publicTags, spec.exchangeCategory, ...extraTags])],
      vettedAllAges: false,
      ttlMs: 12 * HOUR,
    });
  };

  if (spec.exchangeCategory === "housing" || spec.exchangeCategory === "housing_apt") {
    if (slugs.hasStreetEasy) {
      pushLink(
        "streeteasy",
        `StreetEasy ${slugs.label} Apartment Rentals${querySuffix}`,
        `Verified NYC rental search on StreetEasy with broker-fee disclosures. Tour in person before paying any deposit.`,
        `https://streeteasy.com/for-rent/nyc?sort_by=listed_desc`,
        ["streeteasy", "housing"],
      );
    }
    pushLink(
      "zillow",
      `Zillow ${slugs.label} Apartment Rentals${querySuffix}`,
      `Browse active ${slugs.label} apartments and homes for rent on Zillow. Never wire money before an in-person tour.`,
      `https://www.zillow.com/${slugs.zillow}/rentals/`,
      ["zillow", "housing"],
    );
    if (!slugs.hasStreetEasy) {
      pushLink(
        "hotpads",
        `HotPads ${slugs.label} Map-Based Rentals${querySuffix}`,
        `Map-first apartment and room rentals in ${slugs.label} on HotPads.`,
        `https://hotpads.com/${slugs.hotpads}/apartments-for-rent`,
        ["hotpads", "housing"],
      );
    }
    if (slugs.listingsProject) {
      pushLink(
        "listingsproject",
        `Listings Project ${slugs.label} Vetted Direct Rentals`,
        `Weekly vetted, no-fee direct-from-owner apartments and studios in ${slugs.label}.`,
        `https://www.listingsproject.com/real-estate/${slugs.listingsProject}`,
        ["listingsproject", "housing"],
      );
    }
    pushLink(
      "craigslist_apa",
      `Craigslist ${slugs.label} Apartments Deep-Link${querySuffix}`,
      `Direct search link for ${slugs.label} Craigslist apartment listings (adults 18+ only; verify in person).`,
      encodedQuery
        ? `https://${clSlug}.craigslist.org/search/apa?query=${encodedQuery}`
        : `https://${clSlug}.craigslist.org/search/apa`,
      ["craigslist", "housing"],
    );
  } else if (spec.exchangeCategory === "housing_roommate_search") {
    pushLink(
      "spareroom",
      `SpareRoom ${slugs.label} Rooms & Roommates${querySuffix}`,
      `Moderated rooms for rent and roommate searches across ${slugs.label} on SpareRoom.`,
      `https://www.spareroom.com/rooms-for-rent/${slugs.spareroom}`,
      ["spareroom", "roommates"],
    );
    if (slugs.listingsProject) {
      pushLink(
        "listingsproject_rooms",
        `Listings Project ${slugs.label} Shared Spaces`,
        `Vetted weekly shared apartments and creative roommate listings in ${slugs.label}.`,
        `https://www.listingsproject.com/real-estate/${slugs.listingsProject}`,
        ["listingsproject", "roommates"],
      );
    }
    pushLink(
      "craigslist_roo",
      `Craigslist ${slugs.label} Rooms & Shared Deep-Link${querySuffix}`,
      `Direct search link for ${slugs.label} shared rooms on Craigslist (meet in public first).`,
      encodedQuery
        ? `https://${clSlug}.craigslist.org/search/roo?query=${encodedQuery}`
        : `https://${clSlug}.craigslist.org/search/roo`,
      ["craigslist", "roommates"],
    );
  } else if (spec.exchangeCategory === "housing_sublet") {
    if (slugs.hasLeasebreak) {
      pushLink(
        "leasebreak",
        `Leasebreak ${slugs.label} Sublets & Lease Takeovers`,
        `NYC lease takeovers and 30+ day sublets on Leasebreak (NYC Local Law 18 compliant stays).`,
        `https://www.leasebreak.com/listings`,
        ["leasebreak", "sublet"],
      );
    }
    pushLink(
      "furnishedfinder",
      `Furnished Finder ${slugs.label} 30+ Day Furnished Stays`,
      `Mid-term 30+ day furnished rentals in ${slugs.label} without short-term booking markups.`,
      `https://www.furnishedfinder.com/housing/${slugs.furnishedFinder}`,
      ["furnishedfinder", "sublet"],
    );
    if (slugs.listingsProject) {
      pushLink(
        "listingsproject_sublet",
        `Listings Project ${slugs.label} Vetted Sublets`,
        `Vetted weekly direct sublets and creative spaces in ${slugs.label}.`,
        `https://www.listingsproject.com/real-estate/${slugs.listingsProject}`,
        ["listingsproject", "sublet"],
      );
    }
    pushLink(
      "craigslist_sub",
      `Craigslist ${slugs.label} Sublets Deep-Link${querySuffix}`,
      `Direct search link for ${slugs.label} sublets and temporary rooms on Craigslist.`,
      encodedQuery
        ? `https://${clSlug}.craigslist.org/search/sub?query=${encodedQuery}`
        : `https://${clSlug}.craigslist.org/search/sub`,
      ["craigslist", "sublet"],
    );
  } else if (spec.exchangeCategory === "services") {
    pushLink(
      "taskrabbit",
      `TaskRabbit ${slugs.label} Local Help & Handyman${querySuffix}`,
      `Book background-checked local Taskers in ${slugs.label} for assembly, moving, mounting, and errands.`,
      `https://www.taskrabbit.com/services/featured-tasks`,
      ["taskrabbit", "services"],
    );
    pushLink(
      "thumbtack",
      `Thumbtack ${slugs.label} Vetted Local Pros${querySuffix}`,
      `Compare quotes from reviewed local service professionals in ${slugs.label} on Thumbtack.`,
      `https://www.thumbtack.com/k/handyman/near-me/`,
      ["thumbtack", "services"],
    );
  } else if (spec.exchangeCategory === "rentals") {
    pushLink(
      "peerspace",
      `Peerspace ${slugs.label} Hourly Studios, Lofts & Coworking${querySuffix}`,
      `Book verified hourly event spaces, studios, meeting rooms, and coworking lofts in ${slugs.label}.`,
      `https://www.peerspace.com/s/?a=meeting&location=${encodeURIComponent(slugs.peerspace)}`,
      ["peerspace", "spaces"],
    );
  } else {
    // Local Buy / Sell & Free Stuff
    const fbUrl = encodedQuery
      ? `https://www.facebook.com/marketplace/${slugs.facebookMarketplace}/search/?query=${encodedQuery}`
      : `https://www.facebook.com/marketplace/${slugs.facebookMarketplace}/`;
    pushLink(
      "fb_marketplace",
      `Facebook Marketplace ${slugs.label} Local Buy/Sell${querySuffix}`,
      `Browse local ${slugs.label} furniture, bikes, and household items. Meet in public and inspect in person.`,
      fbUrl,
      ["facebook_marketplace", "items"],
    );
    const offerUpUrl = encodedQuery
      ? `https://offerup.com/search?q=${encodedQuery}`
      : `https://offerup.com/explore/k/1`;
    pushLink(
      "offerup",
      `OfferUp ${slugs.label} Local Cash-and-Carry${querySuffix}`,
      `Local pickup items in ${slugs.label} with TruYou-verified sellers and Community MeetUp Spots.`,
      offerUpUrl,
      ["offerup", "items"],
    );
    const clCode = spec.code === "zip" || spec.code === "bik" || spec.code === "fua" || spec.code === "ela" ? spec.code : "sss";
    pushLink(
      `craigslist_${clCode}`,
      `Craigslist ${slugs.label} ${clCode === "zip" ? "Free Stuff" : "For Sale"} Deep-Link${querySuffix}`,
      `Direct search link for local ${slugs.label} Craigslist listings (in-person public pickup only).`,
      encodedQuery
        ? `https://${clSlug}.craigslist.org/search/${clCode}?query=${encodedQuery}`
        : `https://${clSlug}.craigslist.org/search/${clCode}`,
      ["craigslist", "items"],
    );
  }

  return out.slice(0, query.limit);
}

/**
 * Zero-scraping, zero-outbound deep-link router for Pareto local exchange platforms
 * (StreetEasy, Zillow/HotPads, SpareRoom, Facebook Marketplace, OfferUp, TaskRabbit,
 * Thumbtack, Peerspace, Leasebreak, Listings Project, Furnished Finder, Craigslist).
 * Adults 18+ only; every generated URL is strictly path-locked under ALLOWED_EXTERNAL_RULES.
 */
export class LocalExchangeDeepLinkProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "local_exchange_deeplink";
  readonly supportedDomains = ["exchange"] as const;
  readonly supportedKinds = ["ExtClassifiedExchange"] as const;
  readonly allowsMinors = false;
  readonly pacing: ExternalRecProviderPacing = {
    complianceMode: "public_open_data",
    cacheTtlMs: 12 * HOUR,
    staleWhileRevalidateMs: 24 * HOUR,
    providerLimitPerHour: 1_000,
    cityLimitPerHour: 500,
    burst: 20,
    maxConcurrency: 5,
    maxResponseBytes: 64 * 1024,
    timeoutMs: 1_000,
  };

  isConfigured(): boolean {
    return true;
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    _ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (query.audienceCeiling === "AudienceAllAges") {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "local_exchange_adults_only" };
    }
    const slugs = CITY_EXCHANGE_SLUGS[query.city];
    if (!slugs) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "unsupported_exchange_city" };
    }
    const requestedCat = (query.category ?? "items").toLowerCase().trim();
    if (BLOCKED_EXCHANGE_CATEGORIES.has(requestedCat)) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "local_exchange_category_blocked" };
    }
    const spec = SAFE_LOCAL_EXCHANGE_CATEGORIES[requestedCat] ?? SAFE_LOCAL_EXCHANGE_CATEGORIES.items!;
    const candidates = buildDeepLinksForQuery(query, spec, slugs);
    return { ok: true, provider: this.id, candidates, status: 200 };
  }
}

/**
 * Drop-in zero-scraping replacement alias for legacy `CraigslistProvider` callers
 * (e.g. `packages/network/service/fallback.ts`). Routes to vetted Pareto deep-links
 * with zero RSS/HTML scraping and zero outbound recruiting.
 */
export const CraigslistProvider = LocalExchangeDeepLinkProvider;
export const SAFE_CRAIGSLIST_CATEGORIES = SAFE_LOCAL_EXCHANGE_CATEGORIES;
