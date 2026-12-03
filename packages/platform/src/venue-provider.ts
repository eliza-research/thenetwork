import type { SQL } from "../../core/src/runtime/postgres.ts";
import { km } from "../../core/src/geo.ts";
import {
  DAY,
  HOUR,
  MINUTE,
  defaultLocalSufficiencyThreshold,
  findNeighborhood,
  fromLocal,
  getCity,
  isCity,
  localParts,
  needsPreRecommendOpenCheck,
  rankVenuesForMatch,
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
  type VenuePriceTier,
  type VenueRankRequest,
  type VenueRecord,
} from "../../core/src/index.ts";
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

function mapYelpCategory(categories: Array<{ alias?: string; title?: string }> = []): {
  category: VenueCategory;
  isBarOnly: boolean;
  isAlcoholCentric: boolean;
  alcoholOptional: boolean;
  ageMin: number;
} {
  const aliases = categories.map(c => (c.alias ?? "").toLowerCase());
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
  if (aliases.some(a => a.includes("brewer"))) {
    return { category: "brewery", isBarOnly: false, isAlcoholCentric: true, alcoholOptional: true, ageMin: 21 };
  }
  if (aliases.some(a => a.includes("wine_bar"))) {
    return { category: "wine_bar", isBarOnly: false, isAlcoholCentric: true, alcoholOptional: true, ageMin: 21 };
  }
  if (aliases.some(a => a.includes("cocktail") || a === "bars" || a === "divebars")) {
    return { category: "cocktail_bar", isBarOnly: true, isAlcoholCentric: true, alcoholOptional: false, ageMin: 21 };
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
    this.apiKey = (opts.apiKey ?? (opts.env ?? process.env).YELP_API_KEY)?.trim() || undefined;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.baseUrl = (opts.baseUrl ?? "https://api.yelp.com/v3").replace(/\/$/, "");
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
    const res = await this.fetchImpl(`${this.baseUrl}/businesses/search?${params.toString()}`, {
      signal,
      headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json" },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { businesses?: any[] };
    const out: VenueRecord[] = [];
    for (const b of data.businesses ?? []) {
      if (!b?.id || !b?.name || b.is_closed) continue;
      const cat = mapYelpCategory(b.categories);
      const point = reportedVenueLocation(query.city, b.coordinates?.latitude, b.coordinates?.longitude);
      if (!point) continue;
      const hours = parseYelpHours(b.hours);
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
    const res = await this.fetchImpl(`${this.baseUrl}/businesses/${encodeURIComponent(yelpId)}`, {
      signal,
      headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json" },
    });
    if (!res.ok) {
      return { venueId: venue.id, externalPlaceId: yelpId, status: "unknown", checkedAt: nowMs };
    }
    const b = (await res.json()) as any;
    const status = b.is_closed === true ? "closed_permanent" : b.is_closed === false ? "operational" : "unknown";
    return {
      venueId: venue.id,
      externalPlaceId: yelpId,
      status,
      isOpenNow: typeof b.hours?.[0]?.is_open_now === "boolean" ? b.hours[0].is_open_now : status === "operational",
      hours: b.hours ? parseYelpHours(b.hours) : undefined,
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
  if (set.has("coffee_shop") || set.has("cafe")) return { category: "coffee_shop", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
  if (set.has("bakery")) return { category: "bakery_cafe", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
  if (set.has("book_store")) return { category: "bookstore_cafe", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
  if (set.has("park")) return { category: "park", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
  if (set.has("brewery")) return { category: "brewery", isBarOnly: false, isAlcoholCentric: true, alcoholOptional: true, ageMin: 21 };
  if (set.has("wine_bar")) return { category: "wine_bar", isBarOnly: false, isAlcoholCentric: true, alcoholOptional: true, ageMin: 21 };
  if (set.has("bar") && !set.has("restaurant")) return { category: "cocktail_bar", isBarOnly: true, isAlcoholCentric: true, alcoholOptional: false, ageMin: 21 };
  return { category: "diner", isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, ageMin: 0 };
}

function parseGoogleHours(opening?: { periods?: Array<{ open?: { day: number; hour: number; minute: number }; close?: { day: number; hour: number; minute: number } }> }): VenueHoursSlot[] {
  const periods = opening?.periods;
  if (!periods || periods.length === 0) return [];
  const out: VenueHoursSlot[] = [];
  for (const p of periods) {
    if (!p.open) continue;
    const day = p.open.day ?? 0;
    const weekday = (day + 6) % 7;
    const openMin = (p.open.hour ?? 0) * 60 + (p.open.minute ?? 0);
    let closeMin = p.close ? (p.close.hour ?? 0) * 60 + (p.close.minute ?? 0) : 23 * 60 + 59;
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
    this.apiKey = (opts.apiKey ?? (opts.env ?? process.env).GOOGLE_PLACES_API_KEY)?.trim() || undefined;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.baseUrl = (opts.baseUrl ?? "https://places.googleapis.com/v1").replace(/\/$/, "");
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  async searchVenues(query: VenueSearchQuery, nowMs: number, signal?: AbortSignal): Promise<VenueRecord[]> {
    if (!this.apiKey) return [];
    const res = await this.fetchImpl(`${this.baseUrl}/places:searchNearby`, {
      signal,
      method: "POST",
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
    const data = (await res.json()) as { places?: any[] };
    const geoExpiresAt = nowMs + 30 * DAY;
    const out: VenueRecord[] = [];
    for (const p of data.places ?? []) {
      const placeId = String(p?.id ?? "");
      const name = String(p?.displayName?.text ?? "");
      if (!placeId || !name) continue;
      if (p.businessStatus && p.businessStatus !== "OPERATIONAL") continue;
      const cat = mapGoogleTypes(p.types);
      const point = reportedVenueLocation(query.city, p.location?.latitude, p.location?.longitude);
      if (!point) continue;
      const hours = parseGoogleHours(p.currentOpeningHours);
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
    const res = await this.fetchImpl(`${this.baseUrl}/places/${encodeURIComponent(googlePlaceId)}`, {
      signal,
      method: "GET",
      headers: {
        "x-goog-api-key": this.apiKey,
        "x-goog-fieldmask": GOOGLE_DETAILS_FIELD_MASK,
      },
    });
    if (!res.ok) {
      return { venueId: venue.id, externalPlaceId: googlePlaceId, status: "unknown", checkedAt: nowMs };
    }
    const p = (await res.json()) as any;
    const status = mapGoogleStatus(p.businessStatus);
    const tz = timeZoneOf(venue.city);
    const { year, month, day } = localParts(nowMs, tz);
    return {
      venueId: venue.id,
      externalPlaceId: googlePlaceId,
      status,
      isOpenNow: typeof p.currentOpeningHours?.openNow === "boolean" ? p.currentOpeningHours.openNow : status === "operational",
      hours: p.currentOpeningHours ? parseGoogleHours(p.currentOpeningHours) : undefined,
      hoursValidDuring: p.currentOpeningHours ? {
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

    const citySpec = getCity(request.city);
    const area = request.memberAreas[0];
    const neighborhood = area ? findNeighborhood(request.city, area) : undefined;
    const center = neighborhood ?? citySpec?.center ?? { lat: 40.7359, lng: -73.9911 };
    const maxBudgetTier = (
      request.members.length > 0 ? Math.min(...request.members.map(m => m.maxBudgetTier)) : 2
    ) as VenuePriceTier;
    const query: VenueSearchQuery = {
      city: request.city,
      neighborhood: request.memberAreas[0],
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
