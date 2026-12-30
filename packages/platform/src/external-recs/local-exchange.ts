import {
  findNeighborhood,
  getCity,
  HOUR,
  validateExternalUrl,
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
  gigs: { code: "ggg", exchangeCategory: "gigs", kind: "ExtClassifiedExchange", domain: "exchange" },
  earning: { code: "ggg", exchangeCategory: "gigs", kind: "ExtClassifiedExchange", domain: "exchange" },
  freelance: { code: "ggg", exchangeCategory: "gigs", kind: "ExtClassifiedExchange", domain: "exchange" },
  gigs_creative: { code: "crg", exchangeCategory: "gigs", kind: "ExtClassifiedExchange", domain: "exchange" },
  gigs_computer: { code: "cpg", exchangeCategory: "gigs", kind: "ExtClassifiedExchange", domain: "exchange" },
  gigs_event: { code: "evg", exchangeCategory: "gigs", kind: "ExtClassifiedExchange", domain: "exchange" },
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

function resolveTaskRabbitServiceSlug(publicTags: readonly string[]): string {
  const joined = publicTags.join(" ").toLowerCase();
  if (joined.includes("furniture_assembly") || joined.includes("assembly")) return "furniture-assembly";
  if (joined.includes("moving")) return "help-moving";
  if (joined.includes("house_cleaning") || joined.includes("cleaning")) return "cleaning";
  if (joined.includes("electrical")) return "electrical-help";
  if (joined.includes("plumbing")) return "plumbing";
  if (joined.includes("handyman") || joined.includes("home_repair")) return "minor-home-repairs";
  return "featured-tasks";
}

function resolveThumbtackCategorySlug(publicTags: readonly string[]): string {
  const joined = publicTags.join(" ").toLowerCase();
  if (joined.includes("electrical")) return "electricians";
  if (joined.includes("plumbing")) return "plumbers";
  if (joined.includes("house_cleaning") || joined.includes("cleaning")) return "house-cleaning";
  if (joined.includes("moving")) return "movers";
  if (joined.includes("furniture_assembly") || joined.includes("assembly")) return "furniture-assembly";
  return "handyman";
}

function resolvePeerspaceActivity(publicTags: readonly string[], category?: string): string {
  const joined = `${category ?? ""} ${publicTags.join(" ")}`.toLowerCase();
  if (joined.includes("photo")) return "photo-shoot";
  if (joined.includes("music") || joined.includes("audio") || joined.includes("podcast")) return "recording";
  if (joined.includes("event") || joined.includes("gathering")) return "event";
  return "meeting";
}

function normalizeNeighborhoodSlug(city: City, rawNeighborhood?: string): { readonly label: string; readonly slug: string } | null {
  if (!rawNeighborhood || !rawNeighborhood.trim()) return null;
  const canonical = findNeighborhood(city, rawNeighborhood.trim());
  if (!canonical) return null;
  const cleanLabel = canonical.name.replace(/[^a-zA-Z0-9 -]/g, "").trim();
  const slug = cleanLabel.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
  if (!cleanLabel || !slug) return null;
  return { label: cleanLabel, slug };
}

function normalizeBudgetDollars(maxBudgetCents?: number): number | null {
  if (typeof maxBudgetCents !== "number" || !Number.isFinite(maxBudgetCents) || maxBudgetCents <= 0) return null;
  const dollars = Math.round(maxBudgetCents / 100);
  if (dollars < 1 || dollars > 50_000) return null;
  return dollars;
}

export interface LocalExchangeUrlParams {
  readonly city: City;
  readonly category?: string;
  readonly neighborhood?: string;
  readonly maxBudgetCents?: number;
  readonly publicTags?: readonly string[];
}

export function parameterizeLocalExchangeUrl(rawUrl: string, params: LocalExchangeUrlParams): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  const host = parsed.hostname.toLowerCase();
  const hood = normalizeNeighborhoodSlug(params.city, params.neighborhood);
  const maxDollars = normalizeBudgetDollars(params.maxBudgetCents);
  const terms = sanitizeSearchTerms(params.publicTags ?? []);

  if (host.endsWith("streeteasy.com")) {
    if (hood && !parsed.searchParams.has("area")) parsed.searchParams.set("area", hood.slug);
    if (maxDollars !== null && !parsed.searchParams.has("price")) parsed.searchParams.set("price", `-${maxDollars}`);
    if (terms && !parsed.searchParams.has("q")) parsed.searchParams.set("q", terms);
  } else if (host.endsWith("zillow.com") || host.endsWith("hotpads.com")) {
    if (hood && !parsed.searchParams.has("neighborhood")) parsed.searchParams.set("neighborhood", hood.slug);
    if (maxDollars !== null && !parsed.searchParams.has("maxPrice")) parsed.searchParams.set("maxPrice", String(maxDollars));
    if (terms && !parsed.searchParams.has("keywords") && !parsed.searchParams.has("q")) {
      parsed.searchParams.set(host.endsWith("hotpads.com") ? "keywords" : "q", terms);
    }
  } else if (host.endsWith("spareroom.com")) {
    if (hood && !parsed.searchParams.has("neighborhood")) parsed.searchParams.set("neighborhood", hood.slug);
    if (maxDollars !== null && !parsed.searchParams.has("max_rent")) parsed.searchParams.set("max_rent", String(maxDollars));
    if (terms && !parsed.searchParams.has("search")) parsed.searchParams.set("search", terms);
  } else if (host.endsWith("furnishedfinder.com")) {
    if (maxDollars !== null && !parsed.searchParams.has("maxPrice")) parsed.searchParams.set("maxPrice", String(maxDollars));
  } else if (host.endsWith("leasebreak.com")) {
    if (hood && !parsed.searchParams.has("neighborhood")) parsed.searchParams.set("neighborhood", hood.slug);
    if (maxDollars !== null && !parsed.searchParams.has("max_price")) parsed.searchParams.set("max_price", String(maxDollars));
  } else if (host.endsWith("peerspace.com")) {
    if (hood && !parsed.searchParams.has("neighborhood")) parsed.searchParams.set("neighborhood", hood.slug);
    if (maxDollars !== null && !parsed.searchParams.has("max_price")) parsed.searchParams.set("max_price", String(maxDollars));
  } else if (host.endsWith("craigslist.org")) {
    if (maxDollars !== null && !parsed.searchParams.has("max_price")) parsed.searchParams.set("max_price", String(maxDollars));
    if (hood && !parsed.searchParams.has("query")) parsed.searchParams.set("query", hood.label);
  } else if (host.endsWith("facebook.com") && parsed.pathname.startsWith("/marketplace/")) {
    if (maxDollars !== null && !parsed.searchParams.has("maxPrice")) parsed.searchParams.set("maxPrice", String(maxDollars));
    // Facebook Marketplace carries both the search terms and the
    // neighborhood in the single `query` parameter of its search path
    // (the shape buildDeepLinksForQuery emits). Merge the neighborhood
    // into that query instead of dropping it, and turn a bare city
    // landing into the same search path when only the neighborhood (or
    // terms a cached landing missed) is known. Item paths stay untouched.
    const cityLanding = /^\/marketplace\/[^/]+\/?$/.test(parsed.pathname);
    if (cityLanding || parsed.pathname.includes("/search")) {
      const existingQuery = parsed.searchParams.get("query")?.trim() ?? "";
      const baseQuery = existingQuery || terms;
      const hoodAlreadyNamed =
        hood !== null &&
        new RegExp(`(?<![a-z0-9])${hood.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "i").test(baseQuery);
      const mergedQuery = [baseQuery, hood && !hoodAlreadyNamed ? hood.label : ""]
        .filter(Boolean)
        .join(" ");
      if (mergedQuery && mergedQuery !== existingQuery) {
        if (cityLanding) {
          parsed.pathname = `${parsed.pathname.replace(/\/?$/, "/")}search/`;
        }
        parsed.searchParams.set("query", mergedQuery);
      }
    }
  } else if (host.endsWith("offerup.com")) {
    if (maxDollars !== null && !parsed.searchParams.has("price_max")) parsed.searchParams.set("price_max", String(maxDollars));
    // OfferUp likewise carries terms and neighborhood in the single `q`
    // parameter of its /search path (the shape buildDeepLinksForQuery
    // emits); its no-terms landing is /explore/k/1. Merge the
    // neighborhood into `q` instead of dropping it, and move the
    // explore landing to /search when terms or a neighborhood is known.
    // Item paths stay untouched.
    if (parsed.pathname === "/search" || /^\/explore\/k\/1\/?$/.test(parsed.pathname)) {
      const existingQuery = parsed.searchParams.get("q")?.trim() ?? "";
      const baseQuery = existingQuery || terms;
      const hoodAlreadyNamed =
        hood !== null &&
        new RegExp(`(?<![a-z0-9])${hood.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "i").test(baseQuery);
      const mergedQuery = [baseQuery, hood && !hoodAlreadyNamed ? hood.label : ""]
        .filter(Boolean)
        .join(" ");
      if (mergedQuery && mergedQuery !== existingQuery) {
        parsed.pathname = "/search";
        parsed.searchParams.set("q", mergedQuery);
      }
    }
  } else if (host.endsWith("taskrabbit.com") || host.endsWith("thumbtack.com")) {
    if (maxDollars !== null && !parsed.searchParams.has("max_price")) parsed.searchParams.set("max_price", String(maxDollars));
    if (hood && !parsed.searchParams.has("area")) parsed.searchParams.set("area", hood.slug);
  } else if (host.endsWith("upwork.com")) {
    if (terms && !parsed.searchParams.has("q")) parsed.searchParams.set("q", terms);
  }

  const candidate = parsed.toString();
  return validateExternalUrl(candidate) ?? rawUrl;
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
  const relevantTagPattern =
    spec.exchangeCategory.startsWith("housing")
      ? /^housing_type:/
      : spec.exchangeCategory === "services"
        ? /^(?:service_type|gig_type):/
        : spec.exchangeCategory === "rentals"
          ? /^rental_category:/
          : /^(?:interest|rental_category):/;
  const relevantTags = query.publicTags.filter((t) => relevantTagPattern.test(t));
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
      tags: [...new Set([spec.exchangeCategory, ...extraTags, ...relevantTags])],
      vettedAllAges: false,
      ttlMs: 12 * HOUR,
    });
  };

  if (spec.exchangeCategory === "housing" || spec.exchangeCategory === "housing_apt") {
    if (slugs.hasStreetEasy) {
      const seUrl = encodedQuery
        ? `https://streeteasy.com/for-rent/nyc?sort_by=listed_desc&q=${encodedQuery}`
        : `https://streeteasy.com/for-rent/nyc?sort_by=listed_desc`;
      pushLink(
        "streeteasy",
        `StreetEasy ${slugs.label} Apartment Rentals${querySuffix}`,
        `Verified NYC rental search on StreetEasy with broker-fee disclosures. Tour in person before paying any deposit.`,
        seUrl,
        ["streeteasy", "housing"],
      );
    }
    const zillowUrl = encodedQuery
      ? `https://www.zillow.com/${slugs.zillow}/rentals/?q=${encodedQuery}`
      : `https://www.zillow.com/${slugs.zillow}/rentals/`;
    pushLink(
      "zillow",
      `Zillow ${slugs.label} Apartment Rentals${querySuffix}`,
      `Browse active ${slugs.label} apartments and homes for rent on Zillow. Never wire money before an in-person tour.`,
      zillowUrl,
      ["zillow", "housing"],
    );
    if (!slugs.hasStreetEasy) {
      const hotpadsUrl = encodedQuery
        ? `https://hotpads.com/${slugs.hotpads}/apartments-for-rent?keywords=${encodedQuery}`
        : `https://hotpads.com/${slugs.hotpads}/apartments-for-rent`;
      pushLink(
        "hotpads",
        `HotPads ${slugs.label} Map-Based Rentals${querySuffix}`,
        `Map-first apartment and room rentals in ${slugs.label} on HotPads.`,
        hotpadsUrl,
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
    const spareRoomUrl = encodedQuery
      ? `https://www.spareroom.com/rooms-for-rent/${slugs.spareroom}?search=${encodedQuery}`
      : `https://www.spareroom.com/rooms-for-rent/${slugs.spareroom}`;
    pushLink(
      "spareroom",
      `SpareRoom ${slugs.label} Rooms & Roommates${querySuffix}`,
      `Moderated rooms for rent and roommate searches across ${slugs.label} on SpareRoom.`,
      spareRoomUrl,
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
  } else if (spec.exchangeCategory === "gigs") {
    const clCode = spec.code === "cpg" || spec.code === "crg" || spec.code === "evg" ? spec.code : "ggg";
    pushLink(
      `craigslist_${clCode}`,
      `Craigslist ${slugs.label} Local Gigs Deep-Link${querySuffix}`,
      `Read-only search link for local ${slugs.label} Craigslist gigs (adults 18+ only; zero upfront fees, verify in public).`,
      encodedQuery
        ? `https://${clSlug}.craigslist.org/search/${clCode}?query=${encodedQuery}`
        : `https://${clSlug}.craigslist.org/search/${clCode}`,
      ["craigslist", "gigs"],
    );
    const upworkUrl = encodedQuery
      ? `https://www.upwork.com/nx/search/jobs/?q=${encodedQuery}`
      : `https://www.upwork.com/nx/search/jobs/`;
    pushLink(
      "upwork_jobs",
      `Upwork Freelance & Contract Gigs${querySuffix}`,
      `Browse paid remote and local freelance projects on Upwork with milestone protection.`,
      upworkUrl,
      ["upwork", "gigs", "freelance"],
    );
    pushLink(
      "contra_projects",
      `Contra Independent Freelance Projects${querySuffix}`,
      `Commission-free freelance design, engineering, and creative projects on Contra.`,
      `https://contra.com/discover/projects`,
      ["contra", "gigs", "freelance"],
    );
  } else if (spec.exchangeCategory === "services") {
    const trSlug = resolveTaskRabbitServiceSlug(query.publicTags);
    const ttSlug = resolveThumbtackCategorySlug(query.publicTags);
    const trUrl = encodedQuery
      ? `https://www.taskrabbit.com/services/${trSlug}?q=${encodedQuery}`
      : `https://www.taskrabbit.com/services/${trSlug}`;
    const ttUrl = encodedQuery
      ? `https://www.thumbtack.com/k/${ttSlug}/near-me/?q=${encodedQuery}`
      : `https://www.thumbtack.com/k/${ttSlug}/near-me/`;
    pushLink(
      "taskrabbit",
      `TaskRabbit ${slugs.label} Local Help & Handyman${querySuffix}`,
      `Book background-checked local Taskers in ${slugs.label} for assembly, moving, mounting, and errands.`,
      trUrl,
      ["taskrabbit", "services"],
    );
    pushLink(
      "thumbtack",
      `Thumbtack ${slugs.label} Vetted Local Pros${querySuffix}`,
      `Compare quotes from reviewed local service professionals in ${slugs.label} on Thumbtack.`,
      ttUrl,
      ["thumbtack", "services"],
    );
  } else if (spec.exchangeCategory === "rentals") {
    const activity = resolvePeerspaceActivity(query.publicTags, query.category);
    const psUrl = encodedQuery
      ? `https://www.peerspace.com/s/?a=${encodeURIComponent(activity)}&location=${encodeURIComponent(slugs.peerspace)}&q=${encodedQuery}`
      : `https://www.peerspace.com/s/?a=${encodeURIComponent(activity)}&location=${encodeURIComponent(slugs.peerspace)}`;
    pushLink(
      "peerspace",
      `Peerspace ${slugs.label} Hourly Studios, Lofts & Coworking${querySuffix}`,
      `Book verified hourly event spaces, studios, meeting rooms, and coworking lofts in ${slugs.label}.`,
      psUrl,
      ["peerspace", "spaces"],
    );
  } else {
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
