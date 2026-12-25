import type { SQL } from "@thenetwork/core/runtime/postgres";
import { km } from "../../core/src/geo.ts";
import {
  DAY,
  HOUR,
  MINUTE,
  chooseFairMidpoint,
  defaultLocalSufficiencyThreshold,
  devLoopbackUrl,
  findNeighborhood,
  fromLocal,
  getCity,
  isCity,
  isVenueOpenAt,
  localParts,
  needsPreRecommendOpenCheck,
  rankVenuesForMatch,
  resolveDevLoopbackUrl,
  resolvePublicHttpsUrl,
  shouldFetchExternalVenues,
  timeZoneOf,
  venueOpenCheckFreshHours,
  venueShortFreshnessDay,
  type AppId,
  type City,
  type CityId,
  type Clock,
  type VenueCandidateResult,
  type VenueCategory,
  type VenueHoursSlot,
  type VenueNoiseLevel,
  type VenuePriceTier,
  type VenueRankRequest,
  type VenueRecord,
} from "../../core/src/index.ts";
import { readCappedText } from "@thenetwork/core/body";
import {
  currentVenueCatalog,
  getCachedSearch,
  hasFirstPartyVenueMetadata,
  listVenues,
  putCachedSearch,
  readVenueOpenChecks,
  recordVenueOpenCheck,
  recordVenueProviderObservation,
  upsertVenues,
  venueProviderIds,
} from "./venue-store.ts";

export interface VenueSearchQuery {
  city: CityId;
  neighborhood?: string;
  lat: number;
  lng: number;
  radiusMeters?: number;
  categories?: VenueCategory[];
  maxPriceTier?: VenuePriceTier;
  limit?: number;
}

export interface VenueOpenStatusResult {
  venueId?: string;
  externalPlaceId?: string;
  status: "operational" | "closed_temporary" | "closed_permanent" | "unknown";
  isOpenNow?: boolean;
  hours?: VenueHoursSlot[];
  hoursValidDuring?: { from: number; to: number };
  rating?: number;
  reviewCount?: number;
  checkedAt: number;
}

export interface VenueExternalProvider {
  readonly name: string;
  isConfigured(): boolean;
  searchVenues(query: VenueSearchQuery, nowMs: number, signal?: AbortSignal): Promise<VenueRecord[]>;
  canVerifyVenue(venue: VenueRecord): boolean;
  verifyVenueOpen(venue: VenueRecord, nowMs: number, signal?: AbortSignal): Promise<VenueOpenStatusResult>;
}

const DEFAULT_MAX_VERIFY_CALLS = 5;
const DEFAULT_UNKNOWN_COOLDOWN_MS = 15 * MINUTE;

function reportedVenueLocation(city: CityId, lat: unknown, lng: unknown) {
  if (typeof lat !== "number" || typeof lng !== "number" || !Number.isFinite(lat) || !Number.isFinite(lng)
    || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
  const point = { lat, lng };
  let nearest: string | undefined;
  let distance = Number.POSITIVE_INFINITY;
  for (const hood of getCity(city)?.neighborhoods ?? []) {
    const next = km(point, hood);
    if (next >= distance) continue;
    nearest = hood.name;
    distance = next;
  }
  return nearest ? { lat, lng, neighborhood: nearest } : undefined;
}

function mapYelpPrice(price?: string): VenuePriceTier {
  if (!price) return 2;
  const len = price.trim().length;
  if (len <= 1) return 1;
  if (len === 2) return 2;
  if (len === 3) return 3;
  return 4;
}

const YELP_ALCOHOL_BAR_ALIASES = new Set([
  "bars",
  "divebars",
  "cocktailbars",
  "pubs",
  "irish_pubs",
  "beerbar",
  "beergardens",
  "sportsbars",
  "whiskeybars",
  "tikibars",
  "speakeasies",
  "vermouthbars",
  "absinthebars",
  "champagne_bars",
  "cigarbars",
  "gaybars",
  "hotelbar",
  "pianobars",
  "lounges",
  "nightlife",
  "danceclubs",
  "taverns",
  "sakebars",
  "cidery",
  "distilleries",
  "meaderies",
  "wineries",
]);

function mapYelpCategory(categories: Array<{ alias?: string; title?: string }> = []): {
  category: VenueCategory;
  isBarOnly: boolean;
  isAlcoholCentric: boolean;
  alcoholOptional: boolean;
  ageMin: number;
} {
  const aliases = categories.map(c => (c.alias ?? "").toLowerCase());
  // Fail-closed: evaluate alcohol-centric categories before cafe/bakery/food tags
  // so bar/cafe hybrids never classify as ageMin-0, non-alcohol-centric coffee shops.
  if (aliases.some(a => a.includes("brewer") || a.includes("brewpub") || a.includes("taproom"))) {
    return { category: "brewery", isBarOnly: false, isAlcoholCentric: true, alcoholOptional: true, ageMin: 21 };
  }
  if (aliases.some(a => a.includes("wine_bar") || a.includes("winebar"))) {
    return { category: "wine_bar", isBarOnly: false, isAlcoholCentric: true, alcoholOptional: true, ageMin: 21 };
  }
  if (aliases.some(a => a.includes("cocktail") || YELP_ALCOHOL_BAR_ALIASES.has(a))) {
    return { category: "cocktail_bar", isBarOnly: true, isAlcoholCentric: true, alcoholOptional: false, ageMin: 21 };
  }
  if (aliases.some(a => a === "gastropubs")) {
    return { category: "cocktail_bar", isBarOnly: false, isAlcoholCentric: true, alcoholOptional: true, ageMin: 21 };
  }
  if (aliases.some(a => a.includes("food_court") || a.includes("foodhall"))) {
    return { category: "food_hall", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
  }
  if (aliases.some(a => a.includes("coffee") || a.includes("cafe"))) {
    return { category: "coffee_shop", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
  }
  if (aliases.some(a => a.includes("baker"))) {
    return { category: "bakery_cafe", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
  }
  if (aliases.some(a => a.includes("book"))) {
    return { category: "bookstore_cafe", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
  }
  if (aliases.some(a => a.includes("park"))) {
    return { category: "park", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
  }
  return { category: "diner", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
}

function parseHhmm(hhmm: string): number {
  const clean = hhmm.padStart(4, "0");
  return Number(clean.slice(0, 2)) * 60 + Number(clean.slice(2, 4));
}

function parseYelpHours(hoursList?: Array<{ open?: Array<{ day: number; start: string; end: string; is_overnight?: boolean }> }>): VenueHoursSlot[] {
  const open = hoursList?.[0]?.open;
  if (!open || open.length === 0) return [];
  return open.map(s => {
    const openMin = parseHhmm(s.start);
    let closeMin = parseHhmm(s.end);
    if (s.is_overnight || closeMin <= openMin) closeMin += 1440;
    return { weekday: s.day, openMin, closeMin };
  }).filter(slot => Number.isInteger(slot.weekday) && slot.weekday >= 0 && slot.weekday <= 6
    && Number.isFinite(slot.openMin) && Number.isFinite(slot.closeMin));
}

export class YelpFusionProvider implements VenueExternalProvider {
  readonly name = "yelp_fusion";
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;

  constructor(opts: { apiKey?: string; env?: Record<string, string | undefined>; fetchImpl?: typeof fetch; baseUrl?: string } = {}) {
    const env = opts.env ?? process.env;
    this.apiKey = (opts.apiKey ?? env.YELP_API_KEY)?.trim() || undefined;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.baseUrl = (opts.baseUrl ?? resolveDevLoopbackUrl(env.YELP_API_BASE_URL, "https://api.yelp.com/v3", env)).replace(/\/$/, "");
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  async searchVenues(query: VenueSearchQuery, nowMs: number, signal?: AbortSignal): Promise<VenueRecord[]> {
    if (!this.apiKey) return [];
    const params = new URLSearchParams({
      latitude: String(query.lat),
      longitude: String(query.lng),
      radius: String(Math.min(40_000, Math.max(500, query.radiusMeters ?? 4000))),
      limit: String(Math.min(50, Math.max(1, query.limit ?? 20))),
      categories: "coffee,cafes,food_court,breweries,bookstores,parks,diners,wine_bars",
    });
    let data: { businesses?: any[] } | undefined;
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/businesses/search?${params.toString()}`, {
        signal,
        redirect: "error",
        headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json" },
      });
      if (!res.ok) return [];
      data = await readJsonCapped<{ businesses?: any[] }>(res, DEFAULT_MAX_PROVIDER_RESPONSE_BYTES);
    } catch {
      return [];
    }
    if (!data || !Array.isArray(data.businesses)) return [];
    const out: VenueRecord[] = [];
    for (const b of data.businesses) {
      if (!b?.id || !b?.name || b.is_closed) continue;
      const cat = mapYelpCategory(b.categories);
      const point = reportedVenueLocation(query.city, b.coordinates?.latitude, b.coordinates?.longitude);
      if (!point) continue;
      // Real Yelp Fusion v3 GET /businesses/search omits `hours` (only /businesses/{id} returns them).
      // Treat missing hours cleanly as unverified (lastVerifiedAt: 0) so pre-recommend verifyVenueOpen fetches live hours.
      const hours = Array.isArray(b.hours) ? parseYelpHours(b.hours) : [];
      const address = Array.isArray(b.location?.display_address) ? b.location.display_address.join(", ") : String(b.location?.address1 ?? "");
      const rating = typeof b.rating === "number" ? b.rating : 4.2;
      const alpha = Math.max(2, Math.round(rating * 2));
      const beta = Math.max(1, Math.round((5 - rating) * 2) + 1);
      out.push({
        id: `yelp-${b.id}`,
        name: String(b.name),
        city: query.city,
        ...point,
        address,
        category: cat.category,
        public: true,
        status: "active",
        priceTier: mapYelpPrice(b.price),
        ageMin: cat.ageMin,
        allAges: false,
        isBarOnly: cat.isBarOnly,
        isAlcoholCentric: cat.isAlcoholCentric,
        alcoholOptional: cat.alcoholOptional,
        servesVegetarian: false,
        servesVegan: false,
        halalFriendly: false,
        kosherFriendly: false,
        glutenFreeFriendly: false,
        severeAllergenSafe: false,
        wheelchairAccessible: false,
        isSmokeFree: false,
        separateChecks: true,
        walkInGroupCapacity: cat.category === "food_hall" || cat.category === "brewery" || cat.category === "park" ? 10 : 6,
        reservationRequired: false,
        openEventEligible: false,
        noiseLevel: "conversational",
        liveMusicAtNight: false,
        indoor: cat.category !== "park",
        outdoor: cat.category === "park",
        weatherSensitive: cat.category === "park",
        arrivalLandmark: `At the main entrance of ${b.name}`,
        hours,
        hobbies: [],
        cuisineTags: [],
        yelpRating: rating,
        externalPlaceId: String(b.id),
        yelpId: String(b.id),
        source: "listing",
        lastVerifiedAt: b.is_closed === false && hours.length > 0 ? nowMs : 0,
        geoExpiresAt: nowMs + DAY,
        closureReports: 0,
        safetyScore: 8,
        transitScore: 4,
        personaPriors: { default: { alpha, beta } },
      });
    }
    return out;
  }

  canVerifyVenue(venue: VenueRecord): boolean {
    return !!venueProviderIds(venue).yelpId;
  }

  async verifyVenueOpen(venue: VenueRecord, nowMs: number, signal?: AbortSignal): Promise<VenueOpenStatusResult> {
    const { yelpId } = venueProviderIds(venue);
    if (!this.apiKey || !yelpId) {
      return { venueId: venue.id, status: "unknown", checkedAt: nowMs };
    }
    let b: any;
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/businesses/${encodeURIComponent(yelpId)}`, {
        signal,
        redirect: "error",
        headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json" },
      });
      if (!res.ok) {
        return { venueId: venue.id, externalPlaceId: yelpId, status: "unknown", checkedAt: nowMs };
      }
      b = await readJsonCapped<any>(res, DEFAULT_MAX_PROVIDER_RESPONSE_BYTES);
    } catch {
      return { venueId: venue.id, externalPlaceId: yelpId, status: "unknown", checkedAt: nowMs };
    }
    if (!b || typeof b !== "object") {
      return { venueId: venue.id, externalPlaceId: yelpId, status: "unknown", checkedAt: nowMs };
    }
    const status = b.is_closed === true ? "closed_permanent" : b.is_closed === false ? "operational" : "unknown";
    return {
      venueId: venue.id,
      externalPlaceId: yelpId,
      status,
      isOpenNow: typeof b.hours?.[0]?.is_open_now === "boolean" ? b.hours[0].is_open_now : status === "operational",
      hours: Array.isArray(b.hours) ? parseYelpHours(b.hours) : undefined,
      rating: typeof b.rating === "number" ? b.rating : undefined,
      reviewCount: typeof b.review_count === "number" ? b.review_count : undefined,
      checkedAt: nowMs,
    };
  }
}

const GOOGLE_DETAILS_FIELD_MASK = "businessStatus,currentOpeningHours";
const GOOGLE_SEARCH_FIELD_MASK = [
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.location",
  "places.priceLevel",
  "places.businessStatus",
  "places.currentOpeningHours",
  "places.types",
  "places.rating",
  "places.servesVegetarianFood",
  "places.accessibilityOptions",
  "places.outdoorSeating",
].join(",");

function mapGooglePrice(level?: string): VenuePriceTier {
  switch (level) {
    case "PRICE_LEVEL_FREE": return 0;
    case "PRICE_LEVEL_INEXPENSIVE": return 1;
    case "PRICE_LEVEL_MODERATE": return 2;
    case "PRICE_LEVEL_EXPENSIVE": return 3;
    case "PRICE_LEVEL_VERY_EXPENSIVE": return 4;
    default: return 2;
  }
}

function mapGoogleStatus(status?: string): VenueOpenStatusResult["status"] {
  switch (status) {
    case "OPERATIONAL": return "operational";
    case "CLOSED_TEMPORARILY": return "closed_temporary";
    case "CLOSED_PERMANENTLY": return "closed_permanent";
    default: return "unknown";
  }
}

function mapGoogleTypes(types: string[] = []): {
  category: VenueCategory;
  isBarOnly: boolean;
  isAlcoholCentric: boolean;
  alcoholOptional: boolean;
  ageMin: number;
} {
  const set = new Set(types.map(t => t.toLowerCase()));
  // Fail-closed: evaluate alcohol-centric Google Place types before cafe/bakery/park
  // so bar/cafe hybrids never classify as ageMin-0, non-alcohol-centric coffee shops.
  if (set.has("brewery") || set.has("brewpub")) return { category: "brewery", isBarOnly: false, isAlcoholCentric: true, alcoholOptional: true, ageMin: 21 };
  if (set.has("wine_bar")) return { category: "wine_bar", isBarOnly: false, isAlcoholCentric: true, alcoholOptional: true, ageMin: 21 };
  const hasBarType =
    set.has("bar") ||
    set.has("pub") ||
    set.has("night_club") ||
    set.has("cocktail_bar") ||
    set.has("sports_bar") ||
    set.has("lounge") ||
    set.has("liquor_store");
  if (hasBarType) {
    if (!set.has("restaurant")) {
      return { category: "cocktail_bar", isBarOnly: true, isAlcoholCentric: true, alcoholOptional: false, ageMin: 21 };
    }
    return { category: "cocktail_bar", isBarOnly: false, isAlcoholCentric: true, alcoholOptional: true, ageMin: 21 };
  }
  if (set.has("coffee_shop") || set.has("cafe")) return { category: "coffee_shop", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
  if (set.has("bakery")) return { category: "bakery_cafe", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
  if (set.has("book_store")) return { category: "bookstore_cafe", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
  if (set.has("park")) return { category: "park", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
  return { category: "diner", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
}

export function parseGoogleHours(opening?: { periods?: Array<{ open?: { day: number; hour: number; minute: number }; close?: { day: number; hour: number; minute: number } }> }): VenueHoursSlot[] {
  const periods = opening?.periods;
  if (!periods || periods.length === 0) return [];
  // Per Google Places API (New) v1 docs, a single period with open { day: 0, hour: 0, minute: 0 }
  // and no close represents a venue open 24/7 (all 7 days).
  if (
    periods.length === 1 &&
    periods[0]?.open &&
    !periods[0].close &&
    (periods[0].open.day ?? 0) === 0 &&
    (periods[0].open.hour ?? 0) === 0 &&
    (periods[0].open.minute ?? 0) === 0
  ) {
    return [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, openMin: 0, closeMin: 1440 }));
  }
  const out: VenueHoursSlot[] = [];
  for (const p of periods) {
    if (!p.open) continue;
    const day = p.open.day ?? 0;
    const weekday = (day + 6) % 7;
    const openMin = (p.open.hour ?? 0) * 60 + (p.open.minute ?? 0);
    let closeMin = p.close ? (p.close.hour ?? 0) * 60 + (p.close.minute ?? 0) : 24 * 60;
    if (p.close && ((p.close.day ?? 0) !== day || closeMin <= openMin)) closeMin += 1440;
    out.push({ weekday, openMin, closeMin });
  }
  return out;
}

export class GooglePlacesProvider implements VenueExternalProvider {
  readonly name = "google_places";
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;

  constructor(opts: { apiKey?: string; env?: Record<string, string | undefined>; fetchImpl?: typeof fetch; baseUrl?: string } = {}) {
    const env = opts.env ?? process.env;
    this.apiKey = (opts.apiKey ?? env.GOOGLE_PLACES_API_KEY)?.trim() || undefined;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.baseUrl = (opts.baseUrl ?? resolveDevLoopbackUrl(env.GOOGLE_PLACES_BASE_URL, "https://places.googleapis.com/v1", env)).replace(/\/$/, "");
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  async searchVenues(query: VenueSearchQuery, nowMs: number, signal?: AbortSignal): Promise<VenueRecord[]> {
    if (!this.apiKey) return [];
    let data: { places?: any[] } | undefined;
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/places:searchNearby`, {
        signal,
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": this.apiKey,
          "x-goog-fieldmask": GOOGLE_SEARCH_FIELD_MASK,
        },
        body: JSON.stringify({
          includedTypes: ["cafe", "coffee_shop", "bakery", "park", "restaurant", "book_store"],
          maxResultCount: Math.min(20, Math.max(1, query.limit ?? 15)),
          locationRestriction: {
            circle: {
              center: { latitude: query.lat, longitude: query.lng },
              radius: Math.min(50_000, Math.max(500, query.radiusMeters ?? 4000)),
            },
          },
        }),
      });
      if (!res.ok) return [];
      data = await readJsonCapped<{ places?: any[] }>(res, DEFAULT_MAX_PROVIDER_RESPONSE_BYTES);
    } catch {
      return [];
    }
    if (!data || !Array.isArray(data.places)) return [];
    const geoExpiresAt = nowMs + 30 * DAY;
    const out: VenueRecord[] = [];
    for (const p of data.places) {
      const placeId = String(p?.id ?? "");
      const name = String(p?.displayName?.text ?? "");
      if (!placeId || !name) continue;
      if (p.businessStatus && p.businessStatus !== "OPERATIONAL") continue;
      const cat = mapGoogleTypes(p.types);
      const point = reportedVenueLocation(query.city, p.location?.latitude, p.location?.longitude);
      if (!point) continue;
      const hours = parseGoogleHours(p.currentOpeningHours ?? p.regularOpeningHours);
      const rating = typeof p.rating === "number" ? p.rating : 4.3;
      const alpha = Math.max(2, Math.round(rating * 2));
      const beta = Math.max(1, Math.round((5 - rating) * 2) + 1);
      out.push({
        id: `gplaces-${placeId}`,
        name,
        city: query.city,
        ...point,
        address: String(p.formattedAddress ?? ""),
        category: cat.category,
        public: true,
        status: "active",
        priceTier: mapGooglePrice(p.priceLevel),
        ageMin: cat.ageMin,
        allAges: false,
        isBarOnly: cat.isBarOnly,
        isAlcoholCentric: cat.isAlcoholCentric,
        alcoholOptional: cat.alcoholOptional,
        servesVegetarian: p.servesVegetarianFood === true,
        servesVegan: false,
        halalFriendly: false,
        kosherFriendly: false,
        glutenFreeFriendly: false,
        severeAllergenSafe: false,
        wheelchairAccessible: p.accessibilityOptions?.wheelchairAccessibleEntrance === true,
        isSmokeFree: false,
        separateChecks: true,
        walkInGroupCapacity: cat.category === "park" ? 12 : 6,
        reservationRequired: false,
        openEventEligible: false,
        noiseLevel: "conversational",
        liveMusicAtNight: false,
        indoor: cat.category !== "park",
        outdoor: Boolean(p.outdoorSeating) || cat.category === "park",
        weatherSensitive: cat.category === "park",
        arrivalLandmark: `At the main entrance of ${name}`,
        hours,
        hobbies: [],
        cuisineTags: [],
        yelpRating: rating,
        externalPlaceId: placeId,
        googlePlaceId: placeId,
        source: "google_places",
        lastVerifiedAt: p.businessStatus === "OPERATIONAL" && hours.length > 0 ? nowMs : 0,
        geoExpiresAt,
        closureReports: 0,
        safetyScore: 8,
        transitScore: 4,
        personaPriors: { default: { alpha, beta } },
      });
    }
    return out;
  }

  canVerifyVenue(venue: VenueRecord): boolean {
    return !!venueProviderIds(venue).googlePlaceId;
  }

  async verifyVenueOpen(venue: VenueRecord, nowMs: number, signal?: AbortSignal): Promise<VenueOpenStatusResult> {
    const { googlePlaceId } = venueProviderIds(venue);
    if (!this.apiKey || !googlePlaceId) {
      return { venueId: venue.id, status: "unknown", checkedAt: nowMs };
    }
    let p: any;
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/places/${encodeURIComponent(googlePlaceId)}`, {
        signal,
        method: "GET",
        redirect: "error",
        headers: {
          "x-goog-api-key": this.apiKey,
          "x-goog-fieldmask": GOOGLE_DETAILS_FIELD_MASK,
        },
      });
      if (!res.ok) {
        return { venueId: venue.id, externalPlaceId: googlePlaceId, status: "unknown", checkedAt: nowMs };
      }
      p = await readJsonCapped<any>(res, DEFAULT_MAX_PROVIDER_RESPONSE_BYTES);
    } catch {
      return { venueId: venue.id, externalPlaceId: googlePlaceId, status: "unknown", checkedAt: nowMs };
    }
    if (!p || typeof p !== "object") {
      return { venueId: venue.id, externalPlaceId: googlePlaceId, status: "unknown", checkedAt: nowMs };
    }
    const status = mapGoogleStatus(p.businessStatus);
    const tz = timeZoneOf(venue.city);
    const { year, month, day } = localParts(nowMs, tz);
    const opening = p.currentOpeningHours ?? p.regularOpeningHours;
    return {
      venueId: venue.id,
      externalPlaceId: googlePlaceId,
      status,
      isOpenNow: typeof opening?.openNow === "boolean" ? opening.openNow : status === "operational",
      hours: opening ? parseGoogleHours(opening) : undefined,
      hoursValidDuring: opening ? {
        from: fromLocal(year, month, day, 0, tz),
        to: fromLocal(year, month, day + 7, 0, tz),
      } : undefined,
      checkedAt: nowMs,
    };
  }
}

export interface SimulatedVenueProviderOptions {
  discoveredByCity?: Partial<Record<CityId, VenueRecord[]>>;
  closedStatuses?: Record<string, VenueOpenStatusResult["status"]>;
  hoursOverrides?: Record<string, VenueHoursSlot[]>;
  ratingOverrides?: Record<string, { rating: number; reviewCount?: number }>;
}

export class SimulatedVenueProvider implements VenueExternalProvider {
  readonly name = "simulated";

  canVerifyVenue(): boolean { return true; }
  searchCalls = 0;
  verifyCalls = 0;
  readonly searchLog: VenueSearchQuery[] = [];
  readonly verifyLog: string[] = [];

  private readonly discoveredByCity: Partial<Record<CityId, VenueRecord[]>>;
  private readonly closedStatuses: Map<string, VenueOpenStatusResult["status"]>;
  private readonly hoursOverrides: Map<string, VenueHoursSlot[]>;
  private readonly ratingOverrides: Map<string, { rating: number; reviewCount?: number }>;

  constructor(opts: SimulatedVenueProviderOptions = {}) {
    this.discoveredByCity = opts.discoveredByCity ?? {};
    this.closedStatuses = new Map(Object.entries(opts.closedStatuses ?? {}));
    this.hoursOverrides = new Map(Object.entries(opts.hoursOverrides ?? {}));
    this.ratingOverrides = new Map(Object.entries(opts.ratingOverrides ?? {}));
  }

  get totalCalls(): number {
    return this.searchCalls + this.verifyCalls;
  }

  isConfigured(): boolean {
    return true;
  }

  setClosedStatus(venueIdOrExternalId: string, status: VenueOpenStatusResult["status"]): void {
    this.closedStatuses.set(venueIdOrExternalId, status);
  }

  resetCounters(): void {
    this.searchCalls = 0;
    this.verifyCalls = 0;
    this.searchLog.length = 0;
    this.verifyLog.length = 0;
  }

  async searchVenues(query: VenueSearchQuery, nowMs: number): Promise<VenueRecord[]> {
    this.searchCalls += 1;
    this.searchLog.push({ ...query });
    const list = this.discoveredByCity[query.city] ?? [];
    return list.map(v => ({
      ...v,
      lastVerifiedAt: nowMs,
      geoExpiresAt: v.source === "google_places" ? (v.geoExpiresAt ?? nowMs + 30 * DAY) : v.geoExpiresAt,
    }));
  }

  async verifyVenueOpen(venue: VenueRecord, nowMs: number): Promise<VenueOpenStatusResult> {
    this.verifyCalls += 1;
    this.verifyLog.push(venue.id);
    const status =
      this.closedStatuses.get(venue.id) ??
      (venue.externalPlaceId ? this.closedStatuses.get(venue.externalPlaceId) : undefined) ??
      "operational";
    const hours =
      this.hoursOverrides.get(venue.id) ??
      (venue.externalPlaceId ? this.hoursOverrides.get(venue.externalPlaceId) : undefined);
    const ratingInfo =
      this.ratingOverrides.get(venue.id) ??
      (venue.externalPlaceId ? this.ratingOverrides.get(venue.externalPlaceId) : undefined);
    return {
      venueId: venue.id,
      externalPlaceId: venue.externalPlaceId,
      status,
      isOpenNow: status === "operational",
      ...(hours ? { hours } : {}),
      ...(ratingInfo ? { rating: ratingInfo.rating, reviewCount: ratingInfo.reviewCount } : {}),
      checkedAt: nowMs,
    };
  }
}

export interface CompositeVenueProviderOptions {
  pool: SQL;
  providers?: VenueExternalProvider[];
  cacheTtlMs?: number;
  maxExternalSearchCalls?: number;
  maxVerifyCalls?: number;
  unknownCooldownMs?: number;
  sufficiencyThreshold?: number;
  clock?: Clock;
  now?: () => number;
}

export interface VenueDiscoveryResult {
  candidates: VenueCandidateResult[];
  localQualifiedBeforeFetch: number;
  fetchedExternal: boolean;
  cacheHit: boolean;
  externalSearchCalls: number;
  discoveredCount: number;
}

export interface VerifyOpenResult {
  ok: boolean;
  venue: VenueRecord;
  verifiedViaProvider: boolean;
  providerCallsMade: number;
  reason?: "closed_temporary" | "closed_permanent";
}

export interface VerifiedRecommendationResult {
  primary?: VenueCandidateResult;
  backup?: VenueCandidateResult;
  candidates: VenueCandidateResult[];
  cacheHit: boolean;
  externalSearchCalls: number;
  externalVerifyCalls: number;
  quarantinedIds: string[];
}

/**
 * Center for the external venue search. The search cache key sorts
 * memberAreas, so the same areas in a different roster order share one
 * cache entry; the search itself must therefore not depend on that order
 * (it previously centered on memberAreas[0], so whichever order searched
 * first silently decided the center for the whole cache TTL). With two or
 * more distinct areas, center on the same fair midpoint local ranking
 * uses; otherwise fall back to the canonically-first area, then the city
 * center.
 */
export function resolveExternalVenueSearchCenter(
  city: CityId,
  memberAreas: readonly string[],
  mode: VenueRankRequest["mode"],
): { neighborhood?: string; lat: number; lng: number } {
  const canonicalAreas = memberAreas
    .map(area => area.trim())
    .filter(area => area.length > 0)
    .sort((a, b) => {
      const x = a.toLowerCase();
      const y = b.toLowerCase();
      return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
    });
  const distinctAreas = new Set(canonicalAreas.map(area => area.toLowerCase()));
  if (distinctAreas.size > 1) {
    const midpoint = chooseFairMidpoint(city, canonicalAreas, mode === "group" ? "group" : "date");
    if (midpoint) {
      return {
        neighborhood: midpoint.neighborhood.name,
        lat: midpoint.neighborhood.lat,
        lng: midpoint.neighborhood.lng,
      };
    }
  }
  const area = canonicalAreas[0];
  const neighborhood = area ? findNeighborhood(city, area) : undefined;
  const center = neighborhood ?? getCity(city)?.center ?? { lat: 40.7359, lng: -73.9911 };
  return { neighborhood: neighborhood?.name ?? area, lat: center.lat, lng: center.lng };
}

export class CompositeVenueProvider {
  private readonly pool: SQL;
  private readonly providers: VenueExternalProvider[];
  private readonly cacheTtlMs: number;
  private readonly maxExternalSearchCalls: number;
  private readonly maxVerifyCalls: number;
  private readonly unknownCooldownMs: number;
  private readonly sufficiencyThreshold: number;
  private readonly nowFn?: () => number;
  private readonly unknownCooldownUntil = new Map<string, number>();
  private externalSearchCallsUsed = 0;

  constructor(opts: CompositeVenueProviderOptions) {
    this.pool = opts.pool;
    this.providers = opts.providers ?? [];
    this.cacheTtlMs = opts.cacheTtlMs ?? 24 * HOUR;
    this.maxExternalSearchCalls = opts.maxExternalSearchCalls ?? 100;
    this.maxVerifyCalls = opts.maxVerifyCalls ?? DEFAULT_MAX_VERIFY_CALLS;
    this.unknownCooldownMs = opts.unknownCooldownMs ?? DEFAULT_UNKNOWN_COOLDOWN_MS;
    this.sufficiencyThreshold = opts.sufficiencyThreshold ?? defaultLocalSufficiencyThreshold;
    this.nowFn = opts.clock ? () => opts.clock!.now() : opts.now;
  }

  private resolveNow(nowMs?: number): number {
    if (nowMs !== undefined) return nowMs;
    if (this.nowFn) return this.nowFn();
    throw new Error("CompositeVenueProvider requires explicit nowMs, clock, or now()");
  }

  private configuredProviders(): VenueExternalProvider[] {
    return this.providers.filter(p => p.isConfigured());
  }

  private buildCacheKey(request: VenueRankRequest): string {
    const areas = [...request.memberAreas].map(a => a.trim().toLowerCase()).sort().join(",");
    const maxBudget = request.members.length > 0 ? Math.min(...request.members.map(m => m.maxBudgetTier)) : 2;
    return `venues:${request.city}:${request.mode}:${maxBudget}:${areas || "any"}`;
  }

  canVerifyVenue(venue: VenueRecord): boolean {
    return this.configuredProviders().some(provider => provider.canVerifyVenue(venue));
  }

  async findAndRankVenues(request: VenueRankRequest, nowMs?: number, options: {
    fallbackVenues?: readonly VenueRecord[]; signal?: AbortSignal; allowExternalSearch?: boolean;
  } = {}): Promise<VenueDiscoveryResult> {
    const resolvedNow = this.resolveNow(nowMs);
    const savedVenues = await listVenues(this.pool, { city: request.city });
    const localVenues = currentVenueCatalog(savedVenues, options.fallbackVenues ?? [], resolvedNow);
    const localCandidates = rankVenuesForMatch(localVenues, request, resolvedNow);
    const localQualifiedBeforeFetch = localCandidates.length;
    const budgetRemaining = Math.max(0, this.maxExternalSearchCalls - this.externalSearchCallsUsed);

    if (options.allowExternalSearch === false || budgetRemaining <= 0 || localQualifiedBeforeFetch >= this.sufficiencyThreshold || !shouldFetchExternalVenues(localQualifiedBeforeFetch)) {
      return {
        candidates: localCandidates,
        localQualifiedBeforeFetch,
        fetchedExternal: false,
        cacheHit: false,
        externalSearchCalls: 0,
        discoveredCount: 0,
      };
    }

    const cacheKey = this.buildCacheKey(request);
    const cached = await getCachedSearch(this.pool, cacheKey, resolvedNow);
    if (cached) {
      return {
        candidates: localCandidates,
        localQualifiedBeforeFetch,
        fetchedExternal: false,
        cacheHit: true,
        externalSearchCalls: 0,
        discoveredCount: 0,
      };
    }

    const activeProviders = this.configuredProviders();
    if (activeProviders.length === 0) {
      return {
        candidates: localCandidates,
        localQualifiedBeforeFetch,
        fetchedExternal: false,
        cacheHit: false,
        externalSearchCalls: 0,
        discoveredCount: 0,
      };
    }

    const center = resolveExternalVenueSearchCenter(request.city, request.memberAreas, request.mode);
    const maxBudgetTier = (
      request.members.length > 0 ? Math.min(...request.members.map(m => m.maxBudgetTier)) : 2
    ) as VenuePriceTier;
    const query: VenueSearchQuery = {
      city: request.city,
      neighborhood: center.neighborhood,
      lat: center.lat,
      lng: center.lng,
      maxPriceTier: maxBudgetTier,
      limit: 20,
    };

    let externalSearchCalls = 0;
    const discoveredById = new Map<string, VenueRecord>();
    const simulated = new Map<string, VenueRecord>();
    let primaryProviderName = activeProviders[0]!.name;

    for (const provider of activeProviders) {
      if (this.externalSearchCallsUsed >= this.maxExternalSearchCalls) break;
      options.signal?.throwIfAborted();
      this.externalSearchCallsUsed += 1;
      externalSearchCalls += 1;
      primaryProviderName = provider.name;
      const found = await provider.searchVenues(query, resolvedNow, options.signal);
      for (const v of found) {
        if (v.public === true && v.city === request.city) {
          discoveredById.set(v.id, v);
          if (provider.name === "simulated") simulated.set(v.id, v);
        }
      }
      if (localQualifiedBeforeFetch + discoveredById.size >= this.sufficiencyThreshold) break;
    }

    const discovered = [...discoveredById.values()];
    const savedDiscovered = await upsertVenues(this.pool, [...simulated.values()], undefined, true);

    await putCachedSearch(this.pool, {
      cacheKey,
      provider: primaryProviderName,
      city: request.city,
      payload: discovered.map(v => v.id),
      resultCount: discovered.length,
      fetchedAt: resolvedNow,
      expiresAt: resolvedNow + this.cacheTtlMs,
    });

    if (savedDiscovered.length === 0) {
      return {
        candidates: localCandidates,
        localQualifiedBeforeFetch,
        fetchedExternal: true,
        cacheHit: false,
        externalSearchCalls,
        discoveredCount: discovered.length,
      };
    }

    const mergedById = new Map<string, VenueRecord>();
    for (const v of localVenues) mergedById.set(v.id, v);
    for (const v of savedDiscovered) {
      if (v.status === "active") mergedById.set(v.id, v);
      else mergedById.delete(v.id);
    }
    const candidates = rankVenuesForMatch([...mergedById.values()], request, resolvedNow);
    return {
      candidates,
      localQualifiedBeforeFetch,
      fetchedExternal: true,
      cacheHit: false,
      externalSearchCalls,
      discoveredCount: discovered.length,
    };
  }

  async verifyVenueOpenBeforeRecommend(
    venue: VenueRecord,
    opts: { appId?: AppId; nowMs?: number; isWeekendOrHoliday?: boolean; startMs?: number; maxProviderCalls?: number;
      requireCurrentHours?: boolean; signal?: AbortSignal } = {},
  ): Promise<VerifyOpenResult> {
    const nowMs = this.resolveNow(opts.nowMs);
    const refMs = opts.startMs ?? nowMs;
    const city = venue.city.trim().toLowerCase();
    const isWeekendOrHoliday = opts.isWeekendOrHoliday
      ?? venueShortFreshnessDay(localParts(refMs, timeZoneOf(city)), isCity(city));
    const ageHours = Math.floor((nowMs - venue.lastVerifiedAt) / (60 * MINUTE));

    if (!opts.requireCurrentHours && !needsPreRecommendOpenCheck(ageHours, isWeekendOrHoliday)) {
      return { ok: true, venue, verifiedViaProvider: false, providerCallsMade: 0 };
    }

    const maxProviderCalls = opts.maxProviderCalls ?? Number.POSITIVE_INFINITY;
    if (maxProviderCalls <= 0) {
      return { ok: true, venue, verifiedViaProvider: false, providerCallsMade: 0 };
    }

    const activeProviders = this.configuredProviders();
    if (activeProviders.length === 0) {
      return { ok: true, venue, verifiedViaProvider: false, providerCallsMade: 0 };
    }

    let providerCallsMade = 0;

    for (const provider of activeProviders) {
      if (providerCallsMade >= maxProviderCalls) break;
      if (!provider.canVerifyVenue(venue)) continue;
      const cooldownKey = `${provider.name}:${venue.id}`;
      const cooldownUntil = this.unknownCooldownUntil.get(cooldownKey) ?? 0;
      if (cooldownUntil > nowMs) continue;

      opts.signal?.throwIfAborted();
      providerCallsMade += 1;
      const check = await provider.verifyVenueOpen(venue, nowMs, opts.signal);
      const hoursWindow = check.hoursValidDuring;
      if (check.status === "operational" && hoursWindow && (refMs < hoursWindow.from || refMs >= hoursWindow.to)) continue;
      if (check.status === "unknown" || (check.status === "operational" && !check.hours?.length && (opts.requireCurrentHours || venue.hours.length === 0))) {
        this.unknownCooldownUntil.set(cooldownKey, nowMs + this.unknownCooldownMs);
        continue;
      }

      this.unknownCooldownUntil.delete(cooldownKey);
      const recorded = await recordVenueProviderObservation(this.pool, venue, { status: check.status }, opts.appId ?? "ntwrk", nowMs);
      const current = recorded?.venue ?? venue;
      return {
        ok: recorded?.venue.status === "active",
        venue: recorded?.recorded && check.hours?.length ? { ...current, hours: check.hours } : current,
        verifiedViaProvider: recorded?.recorded === true,
        providerCallsMade,
        ...(recorded?.recorded && check.status !== "operational" ? { reason: check.status } : {}),
      };
    }

    return { ok: true, venue, verifiedViaProvider: false, providerCallsMade };
  }

  async pickVerifiedPrimaryAndBackup(
    request: VenueRankRequest,
    opts: { appId?: AppId; nowMs?: number; maxVerifyCalls?: number; fallbackVenues?: readonly VenueRecord[];
      requireFresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<VerifiedRecommendationResult> {
    const nowMs = this.resolveNow(opts.nowMs);
    const verifyCap = Math.max(0, opts.maxVerifyCalls ?? this.maxVerifyCalls);
    const discovery = await this.findAndRankVenues(request, nowMs, { ...opts, allowExternalSearch: !opts.requireFresh });
    const candidates = opts.requireFresh ? discovery.candidates.filter(candidate => hasFirstPartyVenueMetadata(candidate.venue)) : discovery.candidates;
    const city = request.city.trim().toLowerCase();
    const isWeekendOrHoliday = request.isWeekendOrHoliday
      ?? venueShortFreshnessDay(localParts(request.startMs, timeZoneOf(city)), isCity(city));

    let externalVerifyCalls = 0;
    const quarantinedIds: string[] = [];
    const verifiedCandidates: VenueCandidateResult[] = [];

    let primary: VenueCandidateResult | undefined;
    const remaining: VenueCandidateResult[] = [];
    const previousChecks = opts.requireFresh ? await readVenueOpenChecks(this.pool, candidates.map(candidate => candidate.venue), request, nowMs) : new Set<string>();
    const checkCandidate = async (venue: VenueRecord): Promise<VenueCandidateResult | undefined> => {
      const ids = venueProviderIds(venue);
      const providerLinked = !!(ids.googlePlaceId || ids.yelpId);
      if (opts.requireFresh && providerLinked && previousChecks.has(venue.id)) return rankVenuesForMatch([venue], request, nowMs, previousChecks)[0];
      const checked = await this.verifyVenueOpenBeforeRecommend(venue, {
        appId: opts.appId, nowMs, isWeekendOrHoliday, startMs: request.startMs,
        maxProviderCalls: verifyCap - externalVerifyCalls, requireCurrentHours: opts.requireFresh && providerLinked, signal: opts.signal,
      });
      externalVerifyCalls += checked.providerCallsMade;
      if (!checked.ok) {
        if (checked.reason) quarantinedIds.push(venue.id);
        return undefined;
      }
      const refreshed = rankVenuesForMatch([checked.venue], request, nowMs)[0];
      if (!refreshed) return undefined;
      if (opts.requireFresh && providerLinked) {
        if (!checked.verifiedViaProvider) return undefined;
        await recordVenueOpenCheck(this.pool, checked.venue, request, nowMs, nowMs + venueOpenCheckFreshHours(isWeekendOrHoliday) * HOUR);
      }
      return refreshed;
    };

    for (const cand of candidates) {
      if (!primary) {
        primary = await checkCandidate(cand.venue);
        if (primary) verifiedCandidates.push(primary);
      } else {
        remaining.push(cand);
      }
    }

    let backup: VenueCandidateResult | undefined;
    if (primary) {
      const location = primary.venue;
      const isNearby = (candidate: VenueCandidateResult) => km(location, candidate.venue) <= 0.8 || candidate.venue.neighborhood === location.neighborhood;
      const orderedBackups = [...remaining.filter(isNearby), ...remaining.filter(candidate => !isNearby(candidate))];
      for (const cand of orderedBackups) {
        if (!backup) {
          backup = await checkCandidate(cand.venue);
          if (backup) verifiedCandidates.push(backup);
        } else {
          verifiedCandidates.push(cand);
        }
      }
    }
    if ((!primary || !backup) && externalVerifyCalls < verifyCap && this.configuredProviders().length > 0) {
      const active = await listVenues(this.pool, { city: request.city, status: "active" });
      for (const venue of active) {
        if (externalVerifyCalls >= verifyCap || (primary && backup)) break;
        if (venue.hours.length > 0 || (venue.geoExpiresAt !== undefined && venue.geoExpiresAt <= nowMs)
          || (opts.requireFresh && !hasFirstPartyVenueMetadata(venue)) || !this.canVerifyVenue(venue)) continue;
        const checked = await checkCandidate(venue);
        if (!checked) continue;
        if (primary) backup = checked;
        else primary = checked;
        verifiedCandidates.push(checked);
      }
    }

    return {
      primary,
      backup,
      candidates: verifiedCandidates,
      cacheHit: discovery.cacheHit,
      externalSearchCalls: discovery.externalSearchCalls,
      externalVerifyCalls,
      quarantinedIds,
    };
  }
}

// ============================================================================
// Pareto Wave 2B: Google Places API (New), Optional Yelp MCP & Reservation Deep-Links
// ============================================================================

const DEFAULT_MAX_PROVIDER_RESPONSE_BYTES = 256 * 1024;
const YELP_MCP_MAX_CACHE_TTL_MS = 24 * HOUR;

/** Strict Google Places API (New) Details X-Goog-FieldMask (ephemeral check-on-demand only). */
export const GOOGLE_PLACES_NEW_FIELD_MASK = [
  "id",
  "displayName",
  "businessStatus",
  "currentOpeningHours",
  "accessibilityOptions",
  "goodForChildren",
  "goodForGroups",
  "servesVegetarianFood",
  "servesBeer",
  "servesWine",
  "servesCocktails",
  "reservable",
].join(",");

/** Strict Google Places API (New) Search Nearby X-Goog-FieldMask. */
export const GOOGLE_PLACES_NEW_SEARCH_FIELD_MASK = [
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.location",
  "places.priceLevel",
  "places.businessStatus",
  "places.currentOpeningHours",
  "places.types",
  "places.rating",
  "places.accessibilityOptions",
  "places.goodForChildren",
  "places.goodForGroups",
  "places.servesVegetarianFood",
  "places.servesBeer",
  "places.servesWine",
  "places.servesCocktails",
  "places.reservable",
].join(",");

async function readJsonCapped<T>(res: Response, maxBytes: number): Promise<T | undefined> {
  const raw = await readCappedText(res, maxBytes);
  if (raw === "too_large" || !raw.trim()) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function normalizePlacesRootUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed;
}

/** Permanent Google Places ToS reference: stores ONLY place_id, never cached Google copy/attributes. */
export interface PermanentPlaceIdRef {
  venueId: string;
  googlePlaceId: string;
}

export function toPermanentPlaceIdRef(venue: Pick<VenueRecord, "id" | "googlePlaceId" | "externalPlaceId" | "source">): PermanentPlaceIdRef | undefined {
  const placeId = venue.googlePlaceId?.trim() || (venue.source === "google_places" ? venue.externalPlaceId?.trim() : undefined);
  if (!placeId) return undefined;
  return { venueId: venue.id, googlePlaceId: placeId };
}

export interface GooglePlacesEphemeralAttributes {
  displayName?: string;
  wheelchairAccessible?: boolean;
  goodForChildren?: boolean;
  goodForGroups?: boolean;
  servesVegetarianFood?: boolean;
  servesBeer?: boolean;
  servesWine?: boolean;
  servesCocktails?: boolean;
  reservable?: boolean;
  minorSafe: boolean;
}

export interface GooglePlacesLiveStatusResult extends VenueOpenStatusResult {
  checked: boolean;
  skippedFresh: boolean;
  shouldQuarantine: boolean;
  shouldPivotBackup: boolean;
  quarantinedInDb?: boolean;
  attributes?: GooglePlacesEphemeralAttributes;
}

export interface GooglePlacesNewVenueProviderOptions {
  apiKey?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  clock?: Clock;
  maxResponseBytes?: number;
}

export interface CheckVenueLiveOpenStatusOptions {
  nowMs?: number;
  startMs?: number;
  isWeekendOrHoliday?: boolean;
  forceCheck?: boolean;
  signal?: AbortSignal;
  pool?: SQL;
  appId?: AppId;
}

interface GooglePlaceNewPayload {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  location?: { latitude?: number; longitude?: number };
  priceLevel?: string;
  businessStatus?: string;
  currentOpeningHours?: {
    openNow?: boolean;
    periods?: Array<{ open?: { day: number; hour: number; minute: number }; close?: { day: number; hour: number; minute: number } }>;
  };
  types?: string[];
  rating?: number;
  accessibilityOptions?: {
    wheelchairAccessibleEntrance?: boolean;
    wheelchairAccessibleSeating?: boolean;
    wheelchairAccessibleRestroom?: boolean;
  };
  goodForChildren?: boolean;
  goodForGroups?: boolean;
  servesVegetarianFood?: boolean;
  servesBeer?: boolean;
  servesWine?: boolean;
  servesCocktails?: boolean;
  reservable?: boolean;
}

function isGooglePlaceMinorSafe(place: GooglePlaceNewPayload, cat?: ReturnType<typeof mapGoogleTypes>): boolean {
  if (cat && (cat.isBarOnly || cat.isAlcoholCentric || cat.ageMin >= 18)) return false;
  if (place.goodForChildren === false) return false;
  if (place.servesCocktails === true) return false;
  const servesAlcohol = place.servesBeer === true || place.servesWine === true;
  if (servesAlcohol && place.goodForChildren !== true) return false;
  const types = new Set((place.types ?? []).map(t => t.toLowerCase()));
  if (types.has("bar") || types.has("night_club") || types.has("pub") || types.has("wine_bar") || types.has("brewery") || types.has("liquor_store")) {
    return false;
  }
  return true;
}

function extractGoogleAttributes(place: GooglePlaceNewPayload, cat?: ReturnType<typeof mapGoogleTypes>): GooglePlacesEphemeralAttributes {
  const access = place.accessibilityOptions;
  const wheelchairAccessible =
    access?.wheelchairAccessibleEntrance === true || access?.wheelchairAccessibleSeating === true
      ? true
      : access?.wheelchairAccessibleEntrance === false
        ? false
        : undefined;
  return {
    ...(place.displayName?.text ? { displayName: String(place.displayName.text) } : {}),
    ...(wheelchairAccessible !== undefined ? { wheelchairAccessible } : {}),
    ...(typeof place.goodForChildren === "boolean" ? { goodForChildren: place.goodForChildren } : {}),
    ...(typeof place.goodForGroups === "boolean" ? { goodForGroups: place.goodForGroups } : {}),
    ...(typeof place.servesVegetarianFood === "boolean" ? { servesVegetarianFood: place.servesVegetarianFood } : {}),
    ...(typeof place.servesBeer === "boolean" ? { servesBeer: place.servesBeer } : {}),
    ...(typeof place.servesWine === "boolean" ? { servesWine: place.servesWine } : {}),
    ...(typeof place.servesCocktails === "boolean" ? { servesCocktails: place.servesCocktails } : {}),
    ...(typeof place.reservable === "boolean" ? { reservable: place.reservable } : {}),
    minorSafe: isGooglePlaceMinorSafe(place, cat),
  };
}

/**
 * Google Places API (New) provider with strict X-Goog-FieldMask, configurable mock/twin base URL,
 * ToS-compliant ephemeral open/closure verification, streaming response caps, and redirect refusal.
 */
export class GooglePlacesNewVenueProvider implements VenueExternalProvider {
  readonly name = "google_places_new";
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly rootUrl: string;
  private readonly isMockTarget: boolean;
  private readonly clock?: Clock;
  private readonly maxResponseBytes: number;

  constructor(opts: GooglePlacesNewVenueProviderOptions = {}) {
    const env = opts.env ?? process.env;
    const explicitKey = opts.apiKey !== undefined ? opts.apiKey.trim() : undefined;
    const envKey = env.GOOGLE_PLACES_API_KEY?.trim() || undefined;
    const explicitBase = opts.baseUrl?.trim() || undefined;
    const mockBase = devLoopbackUrl(env.MOCK_SERVICES_URL, env);
    const defaultRoot = mockBase ? `${mockBase}/google/places` : "https://places.googleapis.com";
    const resolvedEnvRoot = resolveDevLoopbackUrl(env.GOOGLE_PLACES_BASE_URL, defaultRoot, env);
    this.rootUrl = normalizePlacesRootUrl(explicitBase ?? resolvedEnvRoot);
    this.isMockTarget = !/^https:\/\/places\.googleapis\.com(?:\/|$)/i.test(this.rootUrl);
    this.apiKey = explicitKey !== undefined
      ? (explicitKey || undefined)
      : (envKey ?? (this.isMockTarget ? "mock-twin-google-places-key" : undefined));
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.clock = opts.clock;
    this.maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_PROVIDER_RESPONSE_BYTES;
  }

  get baseUrl(): string {
    return `${this.rootUrl}/v1`;
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  canVerifyVenue(venue: VenueRecord): boolean {
    return !!venueProviderIds(venue).googlePlaceId;
  }

  private resolveNow(nowMs?: number): number {
    if (nowMs !== undefined) return nowMs;
    if (this.clock) return this.clock.now();
    throw new Error("GooglePlacesNewVenueProvider requires explicit nowMs or a Clock");
  }

  async searchVenues(query: VenueSearchQuery, nowMs: number, signal?: AbortSignal): Promise<VenueRecord[]> {
    if (!this.apiKey) return [];
    const res = await this.fetchImpl(`${this.rootUrl}/v1/places:searchNearby`, {
      signal,
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": this.apiKey,
        "x-goog-fieldmask": GOOGLE_PLACES_NEW_SEARCH_FIELD_MASK,
      },
      body: JSON.stringify({
        includedTypes: ["cafe", "coffee_shop", "bakery", "park", "restaurant", "book_store"],
        maxResultCount: Math.min(20, Math.max(1, query.limit ?? 15)),
        locationRestriction: {
          circle: {
            center: { latitude: query.lat, longitude: query.lng },
            radius: Math.min(50_000, Math.max(500, query.radiusMeters ?? 4000)),
          },
        },
      }),
    });
    if (!res.ok) return [];
    const data = await readJsonCapped<{ places?: GooglePlaceNewPayload[] }>(res, this.maxResponseBytes);
    if (!data?.places) return [];
    const geoExpiresAt = nowMs + 30 * DAY;
    const out: VenueRecord[] = [];
    for (const p of data.places) {
      const placeId = String(p?.id ?? "").trim();
      const name = String(p?.displayName?.text ?? "").trim();
      if (!placeId || !name) continue;
      if (p.businessStatus && p.businessStatus !== "OPERATIONAL") continue;
      const cat = mapGoogleTypes(p.types);
      const point = reportedVenueLocation(query.city, p.location?.latitude, p.location?.longitude);
      if (!point) continue;
      const hours = parseGoogleHours(p.currentOpeningHours);
      const rating = typeof p.rating === "number" ? p.rating : 4.3;
      const alpha = Math.max(2, Math.round(rating * 2));
      const beta = Math.max(1, Math.round((5 - rating) * 2) + 1);
      const minorSafe = isGooglePlaceMinorSafe(p, cat);
      const servesAlcohol = p.servesBeer === true || p.servesWine === true || p.servesCocktails === true;
      const isAlcoholCentric = cat.isAlcoholCentric || p.servesCocktails === true || (servesAlcohol && p.goodForChildren === false);
      const ageMin = !minorSafe || cat.isBarOnly || isAlcoholCentric ? Math.max(21, cat.ageMin) : cat.ageMin;
      const allAges = minorSafe && p.goodForChildren === true && !servesAlcohol && !cat.isBarOnly && !isAlcoholCentric && ageMin === 0;
      out.push({
        id: `gplaces-${placeId}`,
        name,
        city: query.city,
        ...point,
        address: String(p.formattedAddress ?? ""),
        category: cat.category,
        public: true,
        status: "active",
        priceTier: mapGooglePrice(p.priceLevel),
        ageMin,
        allAges,
        isBarOnly: cat.isBarOnly,
        isAlcoholCentric,
        alcoholOptional: cat.alcoholOptional && !cat.isBarOnly,
        servesVegetarian: p.servesVegetarianFood === true,
        servesVegan: false,
        halalFriendly: false,
        kosherFriendly: false,
        glutenFreeFriendly: false,
        severeAllergenSafe: false,
        wheelchairAccessible: p.accessibilityOptions?.wheelchairAccessibleEntrance === true,
        isSmokeFree: false,
        separateChecks: true,
        walkInGroupCapacity: p.goodForGroups === true ? 10 : cat.category === "park" ? 12 : 6,
        reservationRequired: p.reservable === true && cat.category === "diner" && mapGooglePrice(p.priceLevel) >= 3,
        openEventEligible: false,
        noiseLevel: "conversational",
        liveMusicAtNight: false,
        indoor: cat.category !== "park",
        outdoor: cat.category === "park",
        weatherSensitive: cat.category === "park",
        arrivalLandmark: `At the main entrance of ${name}`,
        hours,
        hobbies: [],
        cuisineTags: [],
        yelpRating: rating,
        externalPlaceId: placeId,
        googlePlaceId: placeId,
        source: "google_places",
        lastVerifiedAt: p.businessStatus === "OPERATIONAL" && hours.length > 0 ? nowMs : 0,
        geoExpiresAt,
        closureReports: 0,
        safetyScore: 8,
        transitScore: 4,
        personaPriors: { default: { alpha, beta } },
      });
    }
    return out;
  }

  async verifyVenueOpen(venue: VenueRecord, nowMs: number, signal?: AbortSignal): Promise<VenueOpenStatusResult> {
    const live = await this.checkVenueLiveOpenStatus(venue, { nowMs, forceCheck: true, signal });
    return {
      venueId: live.venueId,
      externalPlaceId: live.externalPlaceId,
      status: live.status,
      isOpenNow: live.isOpenNow,
      hours: live.hours,
      hoursValidDuring: live.hoursValidDuring,
      checkedAt: live.checkedAt,
    };
  }

  /**
   * Ephemeral on-demand open/closure check integrated with Vibespec `needsPreRecommendOpenCheck`.
   * Never caches Google venue text/attributes permanently; optionally quarantines closed venues in Postgres.
   */
  async checkVenueLiveOpenStatus(
    venue: VenueRecord,
    opts: CheckVenueLiveOpenStatusOptions = {},
  ): Promise<GooglePlacesLiveStatusResult> {
    const nowMs = this.resolveNow(opts.nowMs);
    const { googlePlaceId } = venueProviderIds(venue);
    const refMs = opts.startMs ?? nowMs;
    const city = venue.city.trim().toLowerCase();
    const isWeekendOrHoliday = opts.isWeekendOrHoliday
      ?? venueShortFreshnessDay(localParts(refMs, timeZoneOf(city)), isCity(city));
    const ageHours = Math.floor((nowMs - venue.lastVerifiedAt) / HOUR);

    if (!opts.forceCheck && !needsPreRecommendOpenCheck(ageHours, isWeekendOrHoliday)) {
      return {
        venueId: venue.id,
        externalPlaceId: googlePlaceId,
        status: venue.status === "closed_permanent" ? "closed_permanent" : venue.status === "closed_temporary" ? "closed_temporary" : "operational",
        checkedAt: nowMs,
        checked: false,
        skippedFresh: true,
        shouldQuarantine: false,
        shouldPivotBackup: false,
      };
    }

    if (!this.apiKey || !googlePlaceId) {
      return {
        venueId: venue.id,
        externalPlaceId: googlePlaceId,
        status: "unknown",
        checkedAt: nowMs,
        checked: false,
        skippedFresh: false,
        shouldQuarantine: false,
        shouldPivotBackup: false,
      };
    }

    const res = await this.fetchImpl(`${this.rootUrl}/v1/places/${encodeURIComponent(googlePlaceId)}`, {
      signal: opts.signal,
      method: "GET",
      redirect: "error",
      headers: {
        "x-goog-api-key": this.apiKey,
        "x-goog-fieldmask": GOOGLE_PLACES_NEW_FIELD_MASK,
      },
    });
    if (!res.ok) {
      return {
        venueId: venue.id,
        externalPlaceId: googlePlaceId,
        status: "unknown",
        checkedAt: nowMs,
        checked: true,
        skippedFresh: false,
        shouldQuarantine: false,
        shouldPivotBackup: false,
      };
    }

    const payload = await readJsonCapped<GooglePlaceNewPayload>(res, this.maxResponseBytes);
    if (!payload) {
      return {
        venueId: venue.id,
        externalPlaceId: googlePlaceId,
        status: "unknown",
        checkedAt: nowMs,
        checked: true,
        skippedFresh: false,
        shouldQuarantine: false,
        shouldPivotBackup: false,
      };
    }

    const status = mapGoogleStatus(payload.businessStatus);
    const isOpenNow = typeof payload.currentOpeningHours?.openNow === "boolean"
      ? payload.currentOpeningHours.openNow
      : status === "operational";
    const parsedHours = payload.currentOpeningHours ? parseGoogleHours(payload.currentOpeningHours) : undefined;
    const tz = timeZoneOf(venue.city);
    const { year, month, day } = localParts(nowMs, tz);
    const shouldQuarantine = status === "closed_temporary" || status === "closed_permanent";
    const isFutureCheck = opts.startMs !== undefined && opts.startMs - nowMs > 2 * HOUR;
    const openForTarget = isFutureCheck
      ? (parsedHours && parsedHours.length > 0
          ? isVenueOpenAt({ ...venue, hours: parsedHours }, tz, opts.startMs!, 30).open
          : status === "operational")
      : isOpenNow;
    const shouldPivotBackup = shouldQuarantine || openForTarget === false;
    const attributes = extractGoogleAttributes(payload);

    let quarantinedInDb: boolean | undefined;
    if (opts.pool && status !== "unknown") {
      const recorded = await recordVenueProviderObservation(opts.pool, venue, { status }, opts.appId ?? "ntwrk", nowMs);
      quarantinedInDb = recorded?.recorded === true && shouldQuarantine;
    }

    return {
      venueId: venue.id,
      externalPlaceId: googlePlaceId,
      status,
      isOpenNow,
      hours: parsedHours,
      hoursValidDuring: payload.currentOpeningHours
        ? { from: fromLocal(year, month, day, 0, tz), to: fromLocal(year, month, day + 7, 0, tz) }
        : undefined,
      checkedAt: nowMs,
      checked: true,
      skippedFresh: false,
      shouldQuarantine,
      shouldPivotBackup,
      ...(quarantinedInDb !== undefined ? { quarantinedInDb } : {}),
      attributes,
    };
  }
}

/** Convenience entry point for ephemeral Google Places (New) live open/closure checks. */
export async function checkVenueLiveOpenStatus(
  provider: GooglePlacesNewVenueProvider,
  venue: VenueRecord,
  opts: CheckVenueLiveOpenStatusOptions = {},
): Promise<GooglePlacesLiveStatusResult> {
  return provider.checkVenueLiveOpenStatus(venue, opts);
}

// ---- Optional Env-Gated Yelp MCP Tiebreaker (<= 24h Clock Cache) ----

export interface YelpMcpVenueProviderOptions {
  url?: string;
  apiKey?: string;
  toolName?: "yelp_venue_tiebreak" | "yelp_agent";
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  clock?: Clock;
  /** Strictly clamped to <= 24 hours per Yelp caching terms. */
  cacheTtlMs?: number;
  maxResponseBytes?: number;
}

export interface YelpTiebreakSignals {
  venueId: string;
  noiseLevel?: VenueNoiseLevel;
  servesVegetarian?: boolean;
  servesVegan?: boolean;
  halalFriendly?: boolean;
  glutenFreeFriendly?: boolean;
  alcoholCentric?: boolean;
  goodForGroups?: boolean;
  rating?: number;
  reviewCount?: number;
  fetchedAt: number;
  expiresAt: number;
  cacheHit: boolean;
}

interface YelpMcpRawPayload {
  noiseLevel?: string;
  noise_level?: string;
  servesVegetarian?: boolean;
  servesVegan?: boolean;
  halalFriendly?: boolean;
  glutenFreeFriendly?: boolean;
  alcoholCentric?: boolean;
  goodForGroups?: boolean;
  rating?: number;
  reviewCount?: number;
  review_count?: number;
}

function parseNoiseLevel(raw: unknown): VenueNoiseLevel | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "quiet" || v === "low") return "quiet";
  if (v === "conversational" || v === "average" || v === "moderate") return "conversational";
  if (v === "lively") return "lively";
  if (v === "loud" || v === "very_loud") return "loud";
  return undefined;
}

async function readMcpRpcPayload(res: Response, maxBytes: number): Promise<unknown> {
  const raw = await readCappedText(res, maxBytes);
  if (raw === "too_large" || !raw.trim()) return undefined;
  const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
  const trimmed = raw.trim();
  if (contentType.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    let lastParsed: unknown;
    let dataLines: string[] = [];
    const flush = () => {
      if (dataLines.length === 0) return;
      const joined = dataLines.join("\n").trim();
      dataLines = [];
      if (!joined || joined === "[DONE]") return;
      try {
        lastParsed = JSON.parse(joined);
      } catch {
        // ignore non-JSON SSE event
      }
    };
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) {
        flush();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    flush();
    return lastParsed;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function extractYelpAgentTextSignals(text: string): YelpMcpRawPayload | undefined {
  const lower = text.toLowerCase();
  const out: YelpMcpRawPayload = {};
  let found = false;
  if (/\b(?:quiet|low noise|calm|peaceful)\b/.test(lower)) {
    out.noiseLevel = "quiet";
    found = true;
  } else if (/\b(?:very loud|loud music|noisy|ear-splitting)\b/.test(lower)) {
    out.noiseLevel = "loud";
    found = true;
  } else if (/\b(?:lively|bustling|energetic)\b/.test(lower)) {
    out.noiseLevel = "lively";
    found = true;
  } else if (/\b(?:conversational|moderate noise|average noise)\b/.test(lower)) {
    out.noiseLevel = "conversational";
    found = true;
  }
  if (/\b(?:vegetarian(?:\s+options?|\s+friendly|\s+menu)?|serves\s+vegetarian)\b/.test(lower) && !/\bno\s+vegetarian\b/.test(lower)) {
    out.servesVegetarian = true;
    found = true;
  }
  if (/\b(?:vegan(?:\s+options?|\s+friendly|\s+menu)?|serves\s+vegan)\b/.test(lower) && !/\bno\s+vegan\b/.test(lower)) {
    out.servesVegan = true;
    found = true;
  }
  if (/\bhalal\b/.test(lower) && !/\b(?:not|no)\s+halal\b/.test(lower)) {
    out.halalFriendly = true;
    found = true;
  }
  if (/\bgluten[- ]free\b/.test(lower) && !/\bno\s+gluten[- ]free\b/.test(lower)) {
    out.glutenFreeFriendly = true;
    found = true;
  }
  if (/\b(?:cocktail\s+bar|nightclub|bar\s+only|alcohol[- ]centric|21\+\s+bar)\b/.test(lower)) {
    out.alcoholCentric = true;
    found = true;
  }
  return found ? out : undefined;
}

function isMcpToolNotFoundOrError(rpc: unknown): boolean {
  if (!rpc || typeof rpc !== "object") return false;
  const obj = rpc as { error?: { code?: unknown; message?: unknown }; result?: { isError?: unknown } };
  if (obj.error && typeof obj.error === "object") return true;
  if (obj.result && typeof obj.result === "object" && obj.result.isError === true) return true;
  return false;
}

function parseYelpMcpToolPayload(rpc: unknown): YelpMcpRawPayload | undefined {
  if (!rpc || typeof rpc !== "object") return undefined;
  if (isMcpToolNotFoundOrError(rpc)) return undefined;
  const result = (rpc as { result?: unknown }).result;
  if (!result || typeof result !== "object") return undefined;
  const structured = (result as { structuredContent?: unknown }).structuredContent;
  if (structured && typeof structured === "object") return structured as YelpMcpRawPayload;
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part?.type === "text" && typeof part.text === "string") {
        try {
          const parsed = JSON.parse(part.text) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as YelpMcpRawPayload;
        } catch {
          const inferred = extractYelpAgentTextSignals(part.text);
          if (inferred) return inferred;
        }
      }
    }
  }
  const top = result as Record<string, unknown>;
  if (
    "noiseLevel" in top ||
    "noise_level" in top ||
    "servesVegetarian" in top ||
    "servesVegan" in top ||
    "halalFriendly" in top ||
    "glutenFreeFriendly" in top ||
    "alcoholCentric" in top ||
    "goodForGroups" in top ||
    "rating" in top ||
    "reviewCount" in top ||
    "review_count" in top
  ) {
    return top as YelpMcpRawPayload;
  }
  return undefined;
}

/**
 * Optional env-gated Yelp MCP tiebreaker provider for noise & dietary cues.
 * Disabled by default when YELP_MCP_URL is unset. Strictly enforces <= 24h Clock-based cache TTL.
 */
export class YelpMcpVenueProvider {
  readonly name = "yelp_mcp";
  private readonly url: string | undefined;
  private readonly apiKey: string | undefined;
  private readonly preferredToolName: "yelp_venue_tiebreak" | "yelp_agent";
  private readonly fetchImpl: typeof fetch;
  private readonly clock?: Clock;
  private readonly cacheTtlMs: number;
  private readonly maxResponseBytes: number;
  private readonly cache = new Map<string, YelpTiebreakSignals>();
  private rpcSeq = 0;
  private initialized = false;
  private sessionId: string | undefined;

  constructor(opts: YelpMcpVenueProviderOptions = {}) {
    const env = opts.env ?? process.env;
    const explicitUrl = opts.url !== undefined ? opts.url.trim() : undefined;
    const mockBase = devLoopbackUrl(env.MOCK_SERVICES_URL, env);
    const defaultMockUrl = env.YELP_MCP_USE_MOCK === "1" && mockBase ? `${mockBase}/mcp/yelp` : "";
    const resolvedEnvUrl =
      resolvePublicHttpsUrl(env.YELP_MCP_URL, { allowDevLoopback: true, env })?.replace(/\/+$/, "") ||
      defaultMockUrl;
    const resolved = explicitUrl !== undefined ? explicitUrl.replace(/\/+$/, "") : resolvedEnvUrl;
    this.url = resolved || undefined;
    this.apiKey = (opts.apiKey ?? env.YELP_MCP_API_KEY ?? env.YELP_API_KEY)?.trim() || undefined;
    this.preferredToolName =
      opts.toolName ??
      (env.YELP_MCP_TOOL_NAME === "yelp_agent" ? "yelp_agent" : "yelp_venue_tiebreak");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.clock = opts.clock;
    const requestedTtl = opts.cacheTtlMs ?? YELP_MCP_MAX_CACHE_TTL_MS;
    this.cacheTtlMs = Math.max(1, Math.min(requestedTtl, YELP_MCP_MAX_CACHE_TTL_MS));
    this.maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_PROVIDER_RESPONSE_BYTES;
  }

  isConfigured(): boolean {
    return Boolean(this.url);
  }

  get effectiveCacheTtlMs(): number {
    return this.cacheTtlMs;
  }

  private resolveNow(nowMs?: number): number {
    if (nowMs !== undefined) return nowMs;
    if (this.clock) return this.clock.now();
    throw new Error("YelpMcpVenueProvider requires explicit nowMs or a Clock");
  }

  pruneExpired(nowMs?: number): number {
    const now = this.resolveNow(nowMs);
    let removed = 0;
    for (const [key, entry] of this.cache.entries()) {
      if (entry.expiresAt <= now) {
        this.cache.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    return headers;
  }

  private async ensureInitialized(signal?: AbortSignal): Promise<void> {
    if (this.initialized || !this.url) return;
    this.initialized = true;
    this.rpcSeq += 1;
    try {
      const res = await this.fetchImpl(this.url, {
        method: "POST",
        redirect: "error",
        signal,
        headers: this.buildHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: this.rpcSeq,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "thenetwork", version: "1.0.0" },
          },
        }),
      });
      const sid = res.headers.get("mcp-session-id")?.trim();
      if (sid) this.sessionId = sid;
      await res.body?.cancel().catch(() => {});
      if (res.ok && this.sessionId) {
        await this.fetchImpl(this.url, {
          method: "POST",
          redirect: "error",
          signal,
          headers: this.buildHeaders(),
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          }),
        })
          .then(r => r.body?.cancel().catch(() => {}))
          .catch(() => {});
      }
    } catch {
      // Fall through so stateless/legacy servers still attempt tools/call.
    }
  }

  private async callTool(
    toolName: "yelp_venue_tiebreak" | "yelp_agent",
    venue: Pick<VenueRecord, "id" | "name" | "city" | "neighborhood" | "yelpId">,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.url) return undefined;
    this.rpcSeq += 1;
    const args =
      toolName === "yelp_agent"
        ? {
            natural_language_query: `Provide noise level, vegetarian/vegan/halal/gluten-free options, and whether ${venue.name} in ${venue.neighborhood ? `${venue.neighborhood}, ` : ""}${venue.city} is a bar or alcohol-centric.`,
          }
        : {
            venueId: venue.id,
            yelpId: venue.yelpId,
            name: venue.name,
            city: venue.city,
            neighborhood: venue.neighborhood,
          };
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: this.buildHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.rpcSeq,
        method: "tools/call",
        params: {
          name: toolName,
          arguments: args,
        },
      }),
    });
    const sid = res.headers.get("mcp-session-id")?.trim();
    if (sid) this.sessionId = sid;
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return undefined;
    }
    return readMcpRpcPayload(res, this.maxResponseBytes);
  }

  async getVenueTiebreakSignals(
    venue: Pick<VenueRecord, "id" | "name" | "city" | "neighborhood" | "yelpId">,
    opts: { nowMs?: number; signal?: AbortSignal } = {},
  ): Promise<YelpTiebreakSignals | null> {
    if (!this.url) return null;
    const nowMs = this.resolveNow(opts.nowMs);
    const cacheKey = `${venue.city}:${venue.yelpId ?? venue.id}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > nowMs) {
        return { ...cached, cacheHit: true };
      }
      this.cache.delete(cacheKey);
    }

    await this.ensureInitialized(opts.signal);
    let rpc = await this.callTool(this.preferredToolName, venue, opts.signal);
    if (
      this.preferredToolName === "yelp_venue_tiebreak" &&
      (!rpc || isMcpToolNotFoundOrError(rpc))
    ) {
      rpc = await this.callTool("yelp_agent", venue, opts.signal);
    }
    const parsed = parseYelpMcpToolPayload(rpc);
    if (!parsed) return null;

    const noiseLevel = parseNoiseLevel(parsed.noiseLevel ?? parsed.noise_level);
    const entry: YelpTiebreakSignals = {
      venueId: venue.id,
      ...(noiseLevel ? { noiseLevel } : {}),
      ...(typeof parsed.servesVegetarian === "boolean" ? { servesVegetarian: parsed.servesVegetarian } : {}),
      ...(typeof parsed.servesVegan === "boolean" ? { servesVegan: parsed.servesVegan } : {}),
      ...(typeof parsed.halalFriendly === "boolean" ? { halalFriendly: parsed.halalFriendly } : {}),
      ...(typeof parsed.glutenFreeFriendly === "boolean" ? { glutenFreeFriendly: parsed.glutenFreeFriendly } : {}),
      ...(typeof parsed.alcoholCentric === "boolean" ? { alcoholCentric: parsed.alcoholCentric } : {}),
      ...(typeof parsed.goodForGroups === "boolean" ? { goodForGroups: parsed.goodForGroups } : {}),
      ...(typeof parsed.rating === "number" && Number.isFinite(parsed.rating) ? { rating: parsed.rating } : {}),
      ...(typeof (parsed.reviewCount ?? parsed.review_count) === "number"
        ? { reviewCount: Number(parsed.reviewCount ?? parsed.review_count) }
        : {}),
      fetchedAt: nowMs,
      expiresAt: nowMs + this.cacheTtlMs,
      cacheHit: false,
    };
    this.cache.set(cacheKey, entry);
    return { ...entry };
  }
}

/**
 * Apply ephemeral Yelp MCP noise/dietary tiebreak cues onto a venue copy.
 * Strictly monotonic on safety: can tighten alcohol/21+ constraints, never weakens them for minors.
 */
export function applyYelpTiebreakSignals(venue: VenueRecord, signals: YelpTiebreakSignals): VenueRecord {
  const alcoholTightened = signals.alcoholCentric === true;
  return {
    ...venue,
    ...(signals.noiseLevel ? { noiseLevel: signals.noiseLevel } : {}),
    ...(signals.servesVegetarian !== undefined ? { servesVegetarian: signals.servesVegetarian } : {}),
    ...(signals.servesVegan !== undefined ? { servesVegan: signals.servesVegan } : {}),
    ...(signals.halalFriendly !== undefined ? { halalFriendly: signals.halalFriendly } : {}),
    ...(signals.glutenFreeFriendly !== undefined ? { glutenFreeFriendly: signals.glutenFreeFriendly } : {}),
    ...(alcoholTightened ? { isAlcoholCentric: true, allAges: false, ageMin: Math.max(venue.ageMin ?? 0, 21) } : {}),
  };
}

// ---- Resy / OpenTable Booking Deep-Link Builder ONLY (Zero Scraping) ----

export type ReservationDeepLinkProvider = "resy" | "opentable";

export interface BuildVenueReservationDeepLinkInput {
  provider?: ReservationDeepLinkProvider;
  venue?: Pick<VenueRecord, "city" | "resySlug" | "openTableSlug">;
  city?: CityId;
  slug?: string;
  startMs?: number;
  partySize?: number;
}

export interface VenueReservationDeepLink {
  provider: ReservationDeepLinkProvider;
  url: string;
}

const RESY_CITY_SLUG_MAP: Readonly<Record<string, string>> = {
  nyc: "ny",
  ny: "ny",
  "new-york": "ny",
  sf: "sf",
  "san-francisco": "sf",
  la: "la",
  "los-angeles": "la",
  chicago: "chi",
  chi: "chi",
  miami: "mia",
  mia: "mia",
};

const VALID_RESERVATION_SLUG_SEGMENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isValidSlugSegment(segment: string): boolean {
  return segment.length >= 1 && segment.length <= 120 && VALID_RESERVATION_SLUG_SEGMENT.test(segment);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Pure, validated booking deep-link builder for Resy and OpenTable (zero scraping, zero network calls).
 * Rejects malformed slugs, path traversal, query injection, and non-allowlisted hosts.
 */
export function buildVenueReservationDeepLink(
  input: BuildVenueReservationDeepLinkInput,
): VenueReservationDeepLink | undefined {
  const venue = input.venue;
  const provider: ReservationDeepLinkProvider | undefined =
    input.provider ?? (venue?.resySlug ? "resy" : venue?.openTableSlug ? "opentable" : undefined);
  if (!provider) return undefined;

  const rawSlug = (input.slug ?? (provider === "resy" ? venue?.resySlug : venue?.openTableSlug))?.trim();
  if (!rawSlug || rawSlug.includes("..") || rawSlug.includes("?") || rawSlug.includes("#") || rawSlug.includes("@") || rawSlug.includes("://") || /\s/.test(rawSlug)) {
    return undefined;
  }

  const city = (input.city ?? venue?.city)?.trim().toLowerCase();
  const seats = input.partySize !== undefined && Number.isFinite(input.partySize)
    ? Math.max(1, Math.min(12, Math.trunc(input.partySize)))
    : undefined;

  let builtUrl: URL;
  if (provider === "resy") {
    const parts = rawSlug.split("/");
    let resyCity: string | undefined;
    let venueSlug: string;
    if (parts.length === 2) {
      resyCity = RESY_CITY_SLUG_MAP[parts[0]!.toLowerCase()];
      venueSlug = parts[1]!.toLowerCase();
    } else if (parts.length === 1 && city) {
      resyCity = RESY_CITY_SLUG_MAP[city];
      venueSlug = parts[0]!.toLowerCase();
    } else {
      return undefined;
    }
    if (!resyCity || !isValidSlugSegment(venueSlug)) return undefined;
    builtUrl = new URL(`https://resy.com/cities/${resyCity}/${venueSlug}`);
    if (input.startMs !== undefined && Number.isFinite(input.startMs)) {
      const tz = city ? timeZoneOf(city) : "America/New_York";
      const p = localParts(input.startMs, tz);
      builtUrl.searchParams.set("date", `${p.year}-${pad2(p.month)}-${pad2(p.day)}`);
    }
    if (seats !== undefined) {
      builtUrl.searchParams.set("seats", String(seats));
    }
    if (builtUrl.protocol !== "https:" || builtUrl.hostname !== "resy.com" || !builtUrl.pathname.startsWith("/cities/")) {
      return undefined;
    }
  } else {
    if (rawSlug.includes("/")) return undefined;
    const venueSlug = rawSlug.toLowerCase();
    if (!isValidSlugSegment(venueSlug)) return undefined;
    builtUrl = new URL(`https://www.opentable.com/r/${venueSlug}`);
    if (seats !== undefined) {
      builtUrl.searchParams.set("covers", String(seats));
    }
    if (input.startMs !== undefined && Number.isFinite(input.startMs)) {
      const tz = city ? timeZoneOf(city) : "America/New_York";
      const p = localParts(input.startMs, tz);
      builtUrl.searchParams.set("dateTime", `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}`);
    }
    if (builtUrl.protocol !== "https:" || builtUrl.hostname !== "www.opentable.com" || !builtUrl.pathname.startsWith("/r/")) {
      return undefined;
    }
  }

  return { provider, url: builtUrl.toString() };
}
