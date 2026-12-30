import { randomUUID } from "node:crypto";
import { SQL } from "@thenetwork/core/runtime/postgres";
import {
  ALL_SEED_VENUES,
  applyVenueFeedback,
  groupVenueRubricScore,
  HOUR,
  isCity,
  localParts,
  MINUTE,
  timeZoneOf,
  venueOpenCheckFreshHours,
  venueShortFreshnessDay,
  type AppId,
  type ArrivalState,
  type City,
  type CityId,
  type Clock,
  type NoiseLevel,
  type VenueCategory,
  type VenueFeedbackReport,
  type VenueHoursSlot,
  type VenuePersonaPrior,
  type VenuePriceTier,
  type VenueRankRequest,
  type VenueRecord,
  type VenueStatus,
  type WorkIntroChannel,
} from "../../core/src/index.ts";

type Row = Record<string, any>;

const ms = (v: unknown): number | null => (v === null || v === undefined ? null : new Date(v as string | Date).getTime());
const ts = (v: number | null | undefined): Date | null => {
  if (v === null || v === undefined) return null;
  if (!Number.isFinite(v)) throw new RangeError(`Invalid timestamp: ${v}`);
  return new Date(Math.trunc(v));
};
const json = <T>(v: unknown, fallback: T): T => {
  if (v === null || v === undefined) return fallback;
  return (typeof v === "string" ? JSON.parse(v) : v) as T;
};

const STATUS_TO_DB: Record<VenueStatus, string> = {
  active: "active",
  suspect_closed: "suspect_closed",
  closed_temporary: "closed_temporary",
  closed_permanent: "closed_permanent",
};

const STATUS_FROM_DB: Record<string, VenueStatus> = {
  active: "active",
  suspect_closed: "suspect_closed",
  closed_temporary: "closed_temporary",
  closed_permanent: "closed_permanent",
};

const NOISE_TO_DB: Record<NoiseLevel, string> = {
  quiet: "quiet",
  conversational: "conversational",
  lively: "lively",
  loud: "loud",
};

const NOISE_FROM_DB: Record<string, NoiseLevel> = {
  quiet: "quiet",
  conversational: "conversational",
  lively: "lively",
  loud: "loud",
};

export type PersistedWorkIntroChannel = "warm_email" | "scheduled_video" | "relay_share";
export type WorkIntroChannelValue = PersistedWorkIntroChannel | Exclude<WorkIntroChannel, "NoChannel">;

const WORK_CHANNEL_TO_DB: Record<WorkIntroChannelValue, PersistedWorkIntroChannel> = {
  warm_email: "warm_email",
  scheduled_video: "scheduled_video",
  relay_share: "relay_share",
  WarmEmail: "warm_email",
  ScheduledVideo: "scheduled_video",
  RelayShare: "relay_share",
};

export function venueStatusToDb(status: VenueStatus): string {
  return typeof status === "string" && Object.hasOwn(STATUS_TO_DB, status) ? STATUS_TO_DB[status]! : "active";
}

export function venueStatusFromDb(raw: unknown): VenueStatus {
  const key = String(raw ?? "active");
  return Object.hasOwn(STATUS_FROM_DB, key) ? STATUS_FROM_DB[key]! : "active";
}

export function noiseLevelToDb(noise: NoiseLevel): string {
  return typeof noise === "string" && Object.hasOwn(NOISE_TO_DB, noise) ? NOISE_TO_DB[noise]! : "conversational";
}

export function noiseLevelFromDb(raw: unknown): NoiseLevel {
  const key = String(raw ?? "conversational");
  return Object.hasOwn(NOISE_FROM_DB, key) ? NOISE_FROM_DB[key]! : "conversational";
}

export function workIntroChannelToDb(channel: WorkIntroChannelValue): PersistedWorkIntroChannel {
  if (typeof channel === "string" && Object.hasOwn(WORK_CHANNEL_TO_DB, channel)) {
    return WORK_CHANNEL_TO_DB[channel]!;
  }
  throw new RangeError(`Unsupported work intro channel: ${String(channel)}`);
}

async function withApp<T>(pool: SQL, appId: AppId, fn: (tx: SQL) => Promise<T>): Promise<T> {
  if (typeof (pool as any).begin === "function") {
    return pool.begin(async tx => {
      await tx`select set_config('app.app_id', ${appId}, true)`;
      return fn(tx);
    });
  }
  await pool`select set_config('app.app_id', ${appId}, true)`;
  return fn(pool);
}

async function withTx<T>(pool: SQL, fn: (tx: SQL) => Promise<T>): Promise<T> {
  if (typeof (pool as any).begin === "function") {
    return pool.begin(async tx => fn(tx));
  }
  return fn(pool);
}

export interface VenueListFilter {
  city?: CityId;
  neighborhood?: string;
  status?: VenueStatus | VenueStatus[];
  maxPriceTier?: VenuePriceTier;
  category?: VenueCategory;
  limit?: number;
}

export interface VenueExtraMeta {
  yelpId?: string | null;
  yelpReviewCount?: number | null;
  googlePlaceId?: string | null;
  groupScore?: number;
  loveScore?: number;
  personaStats?: Record<string, VenuePersonaPrior>;
  overallLikes?: number;
  overallDislikes?: number;
  visitCount?: number;
}

export interface VenueCacheEntry {
  cacheKey: string;
  provider: string;
  city: CityId;
  payload: unknown;
  resultCount: number;
  fetchedAt: number;
  expiresAt: number;
}

export interface VenueVisitInput {
  id?: string;
  memberId: string;
  venueId: string;
  opportunityId?: string | null;
  visitedAt: number;
  sentiment?: string | null;
  issues?: string[];
  closedReport?: boolean;
}

export interface VenueVisitRecord {
  id: string;
  appId: AppId;
  memberId: string;
  venueId: string;
  opportunityId: string | null;
  visitedAt: number;
  sentiment: string | null;
  issues: string[];
  closedReport: boolean;
}

export interface VenueRejectionInput {
  memberId: string;
  venueId: string;
  reason?: string;
  rejectedAt: number;
}

export interface MeetupArrivalInput {
  id?: string;
  opportunityId: string;
  memberId: string;
  state: ArrivalState;
  etaMins?: number | null;
  safeCue?: string;
  backupVenueId?: string | null;
  updatedAt: number;
}

export interface MeetupArrivalRecord {
  id: string;
  appId: AppId;
  opportunityId: string;
  memberId: string;
  state: ArrivalState;
  etaMins: number | null;
  safeCue: string;
  backupVenueId: string | null;
  updatedAt: number;
}

export interface WorkIntroRecordInput {
  opportunityId: string;
  channel: WorkIntroChannelValue;
  introSentAt?: number | null;
  slotConfirmedAt?: number | null;
  meetUrl?: string | null;
  followupDueAt?: number | null;
  followupSentAt?: number | null;
  stage?: string;
  updatedAt: number;
}

export interface WorkIntroRecord {
  opportunityId: string;
  appId: AppId;
  channel: PersistedWorkIntroChannel;
  introSentAt: number | null;
  slotConfirmedAt: number | null;
  meetUrl: string | null;
  followupDueAt: number | null;
  followupSentAt: number | null;
  stage: string;
  updatedAt: number;
}

const VENUE_BATCH_SIZE = 200;

function computeDefaultGroupScore(v: VenueRecord): number {
  return groupVenueRubricScore({
    separateChecks: v.separateChecks,
    walkInCapacity: v.walkInGroupCapacity,
    noiseLevel: v.noiseLevel,
    liveMusicAtNight: v.liveMusicAtNight,
    alcoholOptional: v.alcoholOptional,
    servesVegetarian: v.servesVegetarian,
    servesVegan: v.servesVegan,
    safetyScore: v.safetyScore ?? 8,
    indoor: v.indoor,
    weatherSensitive: v.weatherSensitive,
    hasArrivalLandmark: v.arrivalLandmark.trim().length > 0,
    transitScore: v.transitScore ?? 4,
  });
}

export function venueProviderIds(venue: VenueRecord): Pick<VenueRecord, "googlePlaceId" | "yelpId"> {
  const legacyId = venue.googlePlaceId || venue.yelpId ? undefined : venue.externalPlaceId;
  return {
    googlePlaceId: venue.googlePlaceId ?? (venue.source === "google_places" || venue.source === "places_api" ? legacyId : undefined),
    yelpId: venue.yelpId ?? (venue.source === "listing" ? legacyId : undefined),
  };
}

export function hasFirstPartyVenueMetadata(venue: VenueRecord): boolean {
  return venue.source !== "google_places" && venue.source !== "places_api"
    && !(venue.source === "listing" && venue.id.startsWith("yelp-"));
}

function dedupeVenuesById(venues: readonly VenueRecord[]): VenueRecord[] {
  const seen = new Set<string>();
  return venues.filter(venue => {
    if (seen.has(venue.id)) return false;
    seen.add(venue.id);
    return true;
  });
}

export function currentVenueCatalog(stored: readonly VenueRecord[], seeds: readonly VenueRecord[], nowMs: number): readonly VenueRecord[] {
  const active = dedupeVenuesById(
    stored.filter(venue => venue.status === "active" && (venue.geoExpiresAt === undefined || venue.geoExpiresAt > nowMs)),
  );
  return active.length > 0 ? active : remainingVenueSeeds(stored, seeds);
}

export function remainingVenueSeeds(stored: readonly VenueRecord[], seeds: readonly VenueRecord[]): readonly VenueRecord[] {
  if (!seeds.length) return seeds;
  const storedIds = new Set(stored.map(venue => venue.id));
  return dedupeVenuesById(seeds.filter(venue => !storedIds.has(venue.id)));
}

function venueToDbRow(tx: SQL, venue: VenueRecord, extra: VenueExtraMeta = {}): Record<string, unknown> {
  const isBarOnly = Boolean(venue.isBarOnly);
  const isAlcoholCentric = venue.isAlcoholCentric ?? isBarOnly;
  const ageMin = venue.ageMin ?? (isBarOnly || isAlcoholCentric ? 21 : 0);
  const allAges = venue.allAges ?? (!isBarOnly && !isAlcoholCentric && ageMin <= 13);
  const ids = venueProviderIds(venue);
  const googlePlaceId = extra.googlePlaceId ?? ids.googlePlaceId ?? null;
  const yelpId = extra.yelpId ?? ids.yelpId ?? null;
  const groupScore = extra.groupScore ?? computeDefaultGroupScore(venue);
  const loveScore = extra.loveScore ?? Math.min(100, Math.max(0, Math.round((venue.yelpRating ?? 4.3) * 20)));
  const priors = venue.personaPriors ?? {};
  const stats = extra.personaStats ?? priors;

  return {
    id: venue.id,
    city: venue.city,
    neighborhood: venue.neighborhood,
    name: venue.name,
    address: venue.address ?? "",
    lat: venue.lat,
    lon: venue.lng,
    is_public: true,
    all_ages: allAges,
    category: venue.category,
    price_tier: venue.priceTier,
    age_min: ageMin,
    is_bar_only: isBarOnly,
    is_alcohol_centric: isAlcoholCentric,
    alcohol_optional: Boolean(venue.alcoholOptional),
    serves_vegetarian: Boolean(venue.servesVegetarian),
    serves_vegan: Boolean(venue.servesVegan),
    halal_friendly: Boolean(venue.halalFriendly ?? false),
    kosher_friendly: Boolean(venue.kosherFriendly ?? false),
    gluten_free_friendly: Boolean(venue.glutenFreeFriendly ?? false),
    severe_allergen_safe: Boolean(venue.severeAllergenSafe ?? false),
    wheelchair_accessible: Boolean(venue.wheelchairAccessible),
    is_smoke_free: venue.isSmokeFree ?? true,
    separate_checks: Boolean(venue.separateChecks),
    walk_in_group_capacity: venue.walkInGroupCapacity,
    reservation_required: Boolean(venue.reservationRequired),
    open_event_eligible: Boolean(venue.openEventEligible ?? false),
    noise_level: noiseLevelToDb(venue.noiseLevel),
    live_music_at_night: Boolean(venue.liveMusicAtNight),
    indoor: Boolean(venue.indoor),
    outdoor: Boolean(venue.outdoor),
    weather_sensitive: Boolean(venue.weatherSensitive),
    safety_score: venue.safetyScore ?? 8,
    transit_score: venue.transitScore ?? 4,
    arrival_landmark: venue.arrivalLandmark ?? "",
    hours: tx.json(venue.hours ?? []),
    hobbies: tx.json(venue.hobbies ?? []),
    cuisine_tags: tx.json(venue.cuisineTags ?? []),
    group_score: groupScore,
    love_score: loveScore,
    source: venue.source,
    yelp_id: yelpId,
    yelp_rating: venue.yelpRating ?? null,
    yelp_review_count: extra.yelpReviewCount ?? null,
    google_place_id: googlePlaceId,
    status: venueStatusToDb(venue.status),
    closure_reports: venue.closureReports ?? 0,
    verified_open_at: ts(venue.lastVerifiedAt),
    geo_expires_at: ts(venue.geoExpiresAt),
    recheck_after: ts(venue.quarantinedUntil),
    persona_priors: tx.json(priors),
    persona_stats: tx.json(stats),
    overall_likes: extra.overallLikes ?? 0,
    overall_dislikes: extra.overallDislikes ?? 0,
    visit_count: extra.visitCount ?? 0,
  };
}

function rowToVenue(r: Row): VenueRecord {
  const ageMin = Number(r.age_min ?? 0);
  const isBarOnly = Boolean(r.is_bar_only);
  const isAlcoholCentric =
    r.is_alcohol_centric !== null && r.is_alcohol_centric !== undefined
      ? Boolean(r.is_alcohol_centric)
      : isBarOnly;
  const allAges =
    r.all_ages !== null && r.all_ages !== undefined
      ? Boolean(r.all_ages)
      : !isBarOnly && !isAlcoholCentric && ageMin <= 0;
  const googlePlaceId = typeof r.google_place_id === "string" ? r.google_place_id : undefined;
  const yelpId = typeof r.yelp_id === "string" ? r.yelp_id : undefined;
  const externalPlaceId = googlePlaceId ?? yelpId;
  const lastVerifiedAt = ms(r.verified_open_at) ?? ms(r.updated_at) ?? ms(r.created_at) ?? 0;
  const geoExpiresAt = ms(r.geo_expires_at) ?? undefined;
  const quarantinedUntil = ms(r.recheck_after) ?? undefined;
  return {
    id: String(r.id),
    name: String(r.name),
    city: r.city as City,
    neighborhood: String(r.neighborhood),
    address: String(r.address ?? ""),
    lat: Number(r.lat),
    lng: Number(r.lon),
    category: r.category as VenueCategory,
    public: true,
    status: venueStatusFromDb(r.status),
    priceTier: Number(r.price_tier) as VenuePriceTier,
    ageMin,
    allAges,
    isBarOnly,
    isAlcoholCentric,
    alcoholOptional: Boolean(r.alcohol_optional),
    servesVegetarian: Boolean(r.serves_vegetarian),
    servesVegan: Boolean(r.serves_vegan),
    halalFriendly: Boolean(r.halal_friendly ?? false),
    kosherFriendly: Boolean(r.kosher_friendly ?? false),
    glutenFreeFriendly: Boolean(r.gluten_free_friendly ?? false),
    severeAllergenSafe: Boolean(r.severe_allergen_safe ?? false),
    wheelchairAccessible: Boolean(r.wheelchair_accessible),
    isSmokeFree: r.is_smoke_free !== null && r.is_smoke_free !== undefined ? Boolean(r.is_smoke_free) : true,
    separateChecks: Boolean(r.separate_checks),
    walkInGroupCapacity: Number(r.walk_in_group_capacity),
    reservationRequired: Boolean(r.reservation_required),
    openEventEligible: Boolean(r.open_event_eligible ?? false),
    noiseLevel: noiseLevelFromDb(r.noise_level),
    liveMusicAtNight: Boolean(r.live_music_at_night),
    indoor: Boolean(r.indoor),
    outdoor: Boolean(r.outdoor),
    weatherSensitive: Boolean(r.weather_sensitive),
    arrivalLandmark: String(r.arrival_landmark ?? ""),
    hours: json<VenueHoursSlot[]>(r.hours, []),
    hobbies: json<string[]>(r.hobbies, []),
    cuisineTags: json<string[]>(r.cuisine_tags, []),
    ...(r.yelp_rating !== null && r.yelp_rating !== undefined ? { yelpRating: Number(r.yelp_rating) } : {}),
    ...(googlePlaceId ? { googlePlaceId } : {}),
    ...(yelpId ? { yelpId } : {}),
    ...(externalPlaceId ? { externalPlaceId } : {}),
    source: r.source as VenueRecord["source"],
    lastVerifiedAt,
    ...(geoExpiresAt !== undefined ? { geoExpiresAt } : {}),
    closureReports: Number(r.closure_reports ?? 0),
    ...(quarantinedUntil !== undefined ? { quarantinedUntil } : {}),
    safetyScore: r.safety_score !== null && r.safety_score !== undefined ? Number(r.safety_score) : 8,
    transitScore: r.transit_score !== null && r.transit_score !== undefined ? Number(r.transit_score) : 4,
    personaPriors: json<Record<string, VenuePersonaPrior>>(r.persona_priors, {}),
  };
}

function rowToCache(r: Row): VenueCacheEntry {
  return {
    cacheKey: String(r.cache_key),
    provider: String(r.provider),
    city: r.city as City,
    payload: json<unknown>(r.payload, null),
    resultCount: Number(r.result_count ?? 0),
    fetchedAt: ms(r.fetched_at)!,
    expiresAt: ms(r.expires_at)!,
  };
}

function rowToVisit(r: Row): VenueVisitRecord {
  return {
    id: String(r.id),
    appId: r.app_id as AppId,
    memberId: String(r.member_id),
    venueId: String(r.venue_id),
    opportunityId: r.opportunity_id ?? null,
    visitedAt: ms(r.visited_at)!,
    sentiment: r.sentiment ?? null,
    issues: json<string[]>(r.issues, []),
    closedReport: Boolean(r.closed_report),
  };
}

function rowToArrival(r: Row): MeetupArrivalRecord {
  return {
    id: String(r.id),
    appId: r.app_id as AppId,
    opportunityId: String(r.opportunity_id),
    memberId: String(r.member_id),
    state: r.state as ArrivalState,
    etaMins: r.eta_mins === null || r.eta_mins === undefined ? null : Number(r.eta_mins),
    safeCue: String(r.safe_cue ?? ""),
    backupVenueId: r.backup_venue_id ?? null,
    updatedAt: ms(r.updated_at)!,
  };
}

function rowToWorkIntro(r: Row): WorkIntroRecord {
  return {
    opportunityId: String(r.opportunity_id),
    appId: r.app_id as AppId,
    channel: r.channel as PersistedWorkIntroChannel,
    introSentAt: ms(r.intro_sent_at),
    slotConfirmedAt: ms(r.slot_confirmed_at),
    meetUrl: r.meet_url ?? null,
    followupDueAt: ms(r.followup_due_at),
    followupSentAt: ms(r.followup_sent_at),
    stage: String(r.stage),
    updatedAt: ms(r.updated_at)!,
  };
}

export async function seedCuratedVenues(pool: SQL): Promise<{ seeded: number }> {
  return withTx(pool, async tx => {
    const rows = ALL_SEED_VENUES.map(v => venueToDbRow(tx, v));
    for (let i = 0; i < rows.length; i += VENUE_BATCH_SIZE) {
      const batch = rows.slice(i, i + VENUE_BATCH_SIZE);
      await tx`
        insert into platform.venues ${tx(batch)}
        on conflict (id) do update set
          city = excluded.city,
          neighborhood = excluded.neighborhood,
          name = excluded.name,
          address = excluded.address,
          lat = excluded.lat,
          lon = excluded.lon,
          all_ages = excluded.all_ages,
          category = excluded.category,
          price_tier = excluded.price_tier,
          age_min = excluded.age_min,
          is_bar_only = excluded.is_bar_only,
          is_alcohol_centric = excluded.is_alcohol_centric,
          alcohol_optional = excluded.alcohol_optional,
          serves_vegetarian = excluded.serves_vegetarian,
          serves_vegan = excluded.serves_vegan,
          halal_friendly = excluded.halal_friendly,
          kosher_friendly = excluded.kosher_friendly,
          gluten_free_friendly = excluded.gluten_free_friendly,
          severe_allergen_safe = excluded.severe_allergen_safe,
          wheelchair_accessible = excluded.wheelchair_accessible,
          is_smoke_free = excluded.is_smoke_free,
          separate_checks = excluded.separate_checks,
          walk_in_group_capacity = excluded.walk_in_group_capacity,
          reservation_required = excluded.reservation_required,
          open_event_eligible = excluded.open_event_eligible,
          noise_level = excluded.noise_level,
          live_music_at_night = excluded.live_music_at_night,
          indoor = excluded.indoor,
          outdoor = excluded.outdoor,
          weather_sensitive = excluded.weather_sensitive,
          safety_score = excluded.safety_score,
          transit_score = excluded.transit_score,
          arrival_landmark = excluded.arrival_landmark,
          hours = excluded.hours,
          status = case when excluded.status = 'closed_permanent' then excluded.status else platform.venues.status end,
          hobbies = excluded.hobbies,
          cuisine_tags = excluded.cuisine_tags,
          group_score = excluded.group_score,
          love_score = excluded.love_score,
          yelp_rating = coalesce(platform.venues.yelp_rating, excluded.yelp_rating),
          updated_at = now()
      `;
    }
    return { seeded: ALL_SEED_VENUES.length };
  });
}

export async function getVenue(pool: SQL, id: string): Promise<VenueRecord | undefined> {
  const [r] = await pool`select * from platform.venues where id = ${id}`;
  return r ? rowToVenue(r) : undefined;
}

export async function listVenues(pool: SQL, filter: VenueListFilter = {}): Promise<VenueRecord[]> {
  const rawLimit = filter.limit ?? 1000;
  if (!Number.isFinite(rawLimit) || rawLimit < 0) {
    throw new RangeError(`Invalid venue list limit: ${rawLimit}`);
  }
  const limit = Math.floor(rawLimit);
  if (limit === 0) return [];
  const statuses = filter.status === undefined
    ? null
    : (Array.isArray(filter.status) ? filter.status : [filter.status]).map(venueStatusToDb);
  const rows = await pool`
    select * from platform.venues
    where (${filter.city ?? null}::text is null or city = ${filter.city ?? null})
      and (${filter.neighborhood ?? null}::text is null or neighborhood = ${filter.neighborhood ?? null})
      and (${statuses === null}::boolean or status = any(${pool.array(statuses ?? [], "TEXT")}))
      and (${filter.maxPriceTier ?? null}::smallint is null or price_tier <= ${filter.maxPriceTier ?? null})
      and (${filter.category ?? null}::text is null or category = ${filter.category ?? null})
    order by id
    limit ${limit}
  `;
  return (rows as Row[]).map(rowToVenue);
}

export async function upsertVenues(
  pool: SQL,
  venues: readonly VenueRecord[],
  extraById?: Readonly<Record<string, VenueExtraMeta>>,
  discovery = false,
): Promise<VenueRecord[]> {
  if (venues.length === 0) return [];
  const deduped = new Map<string, VenueRecord>();
  for (const venue of venues) {
    if (venue.public !== true) {
      throw new Error("Only public third-party venues may be stored in platform.venues");
    }
    deduped.set(venue.id, venue);
  }
  const uniqueVenues = [...deduped.values()];

  return withTx(pool, async tx => {
    const savedRows: Row[] = [];
    const dbRows = uniqueVenues.map(v => venueToDbRow(tx, v, extraById?.[v.id]));
    for (let i = 0; i < dbRows.length; i += VENUE_BATCH_SIZE) {
      const batch = dbRows.slice(i, i + VENUE_BATCH_SIZE);
      const returned = await tx`
        insert into platform.venues ${tx(batch)}
        ${discovery ? tx`on conflict do nothing` : tx`
        on conflict (id) do update set
          city = excluded.city,
          neighborhood = excluded.neighborhood,
          name = excluded.name,
          address = excluded.address,
          lat = excluded.lat,
          lon = excluded.lon,
          all_ages = excluded.all_ages,
          category = excluded.category,
          price_tier = excluded.price_tier,
          age_min = excluded.age_min,
          is_bar_only = excluded.is_bar_only,
          is_alcohol_centric = excluded.is_alcohol_centric,
          alcohol_optional = excluded.alcohol_optional,
          serves_vegetarian = excluded.serves_vegetarian,
          serves_vegan = excluded.serves_vegan,
          halal_friendly = excluded.halal_friendly,
          kosher_friendly = excluded.kosher_friendly,
          gluten_free_friendly = excluded.gluten_free_friendly,
          severe_allergen_safe = excluded.severe_allergen_safe,
          wheelchair_accessible = excluded.wheelchair_accessible,
          is_smoke_free = excluded.is_smoke_free,
          separate_checks = excluded.separate_checks,
          walk_in_group_capacity = excluded.walk_in_group_capacity,
          reservation_required = excluded.reservation_required,
          open_event_eligible = excluded.open_event_eligible,
          noise_level = excluded.noise_level,
          live_music_at_night = excluded.live_music_at_night,
          indoor = excluded.indoor,
          outdoor = excluded.outdoor,
          weather_sensitive = excluded.weather_sensitive,
          safety_score = excluded.safety_score,
          transit_score = excluded.transit_score,
          arrival_landmark = excluded.arrival_landmark,
          hours = excluded.hours,
          hobbies = excluded.hobbies,
          cuisine_tags = excluded.cuisine_tags,
          group_score = excluded.group_score,
          love_score = excluded.love_score,
          source = excluded.source,
          yelp_id = coalesce(excluded.yelp_id, platform.venues.yelp_id),
          yelp_rating = coalesce(excluded.yelp_rating, platform.venues.yelp_rating),
          yelp_review_count = coalesce(excluded.yelp_review_count, platform.venues.yelp_review_count),
          google_place_id = coalesce(excluded.google_place_id, platform.venues.google_place_id),
          status = excluded.status,
          closure_reports = excluded.closure_reports,
          verified_open_at = coalesce(excluded.verified_open_at, platform.venues.verified_open_at),
          geo_expires_at = coalesce(excluded.geo_expires_at, platform.venues.geo_expires_at),
          recheck_after = excluded.recheck_after,
          persona_priors = excluded.persona_priors,
          persona_stats = excluded.persona_stats,
          updated_at = now()
        `}
        returning *
      `;
      savedRows.push(...(returned as Row[]));
    }
    if (discovery) {
      const seen = uniqueVenues.map(venue => {
        const { googlePlaceId, yelpId } = venueProviderIds(venue);
        return { id: venue.id, city: venue.city, source: venue.source, geo_expires_at: ts(venue.geoExpiresAt),
          lat: venue.lat, lon: venue.lng, neighborhood: venue.neighborhood,
          google_place_id: googlePlaceId ?? null, yelp_id: yelpId ?? null };
      });
      const refreshed = await tx<Row[]>`update platform.venues v
        set geo_expires_at = s.geo_expires_at, lat = s.lat, lon = s.lon, neighborhood = s.neighborhood
        from jsonb_to_recordset(${JSON.stringify(seen)}::text::jsonb)
          as s(id text, city text, source text, geo_expires_at timestamptz, lat double precision, lon double precision,
               neighborhood text, google_place_id text, yelp_id text)
        where v.status = 'active' and v.city = s.city and v.source = s.source and s.geo_expires_at > coalesce(v.geo_expires_at, '-infinity')
          and (v.id = s.id or v.google_place_id = s.google_place_id or v.yelp_id = s.yelp_id)
        returning v.*`;
      savedRows.push(...refreshed);
    }
    const dedupedRows = new Map<string, Row>();
    for (const row of savedRows) {
      dedupedRows.set(String(row.id), row);
    }
    return [...dedupedRows.values()].map(rowToVenue);
  });
}

export async function upsertVenue(pool: SQL, venue: VenueRecord, extra: VenueExtraMeta = {}): Promise<VenueRecord> {
  const [saved] = await upsertVenues(pool, [venue], { [venue.id]: extra });
  return saved!;
}

export async function getCachedSearch(pool: SQL, cacheKey: string, nowMs: number): Promise<VenueCacheEntry | undefined> {
  const [r] = await pool`
    select * from platform.venue_api_cache
    where cache_key = ${cacheKey} and expires_at > ${ts(nowMs)}
  `;
  return r ? rowToCache(r) : undefined;
}

export async function putCachedSearch(pool: SQL, entry: VenueCacheEntry): Promise<void> {
  const payloadJson = JSON.stringify(entry.payload);
  await pool`
    insert into platform.venue_api_cache (cache_key, provider, city, payload, result_count, fetched_at, expires_at)
    values (${entry.cacheKey}, ${entry.provider}, ${entry.city}, ${payloadJson}::text::jsonb, ${entry.resultCount}, ${ts(entry.fetchedAt)}, ${ts(entry.expiresAt)})
    on conflict (cache_key) do update set
      provider = excluded.provider,
      city = excluded.city,
      payload = excluded.payload,
      result_count = excluded.result_count,
      fetched_at = excluded.fetched_at,
      expires_at = excluded.expires_at
  `;
}

function venueOpenCheckKey(venue: VenueRecord, request: VenueRankRequest): string {
  const ids = venueProviderIds(venue);
  const prefix = ids.googlePlaceId ? "venue-open:dated:" : "venue-open:";
  const verifiedMs = Number.isFinite(venue.lastVerifiedAt) ? Math.trunc(venue.lastVerifiedAt) : venue.lastVerifiedAt;
  return `${prefix}${JSON.stringify([venue.id, ids.googlePlaceId, ids.yelpId, verifiedMs,
    Math.floor(request.startMs / MINUTE), request.mode, request.members.length >= 3])}`;
}

export async function readVenueOpenChecks(pool: SQL, venues: readonly VenueRecord[], request: VenueRankRequest, nowMs: number): Promise<Set<string>> {
  if (!venues.length) return new Set();
  const city = request.city.trim().toLowerCase();
  const isWeekendOrHoliday = request.isWeekendOrHoliday
    ?? venueShortFreshnessDay(localParts(request.startMs, timeZoneOf(city)), isCity(city));
  const oldestAllowed = nowMs - venueOpenCheckFreshHours(isWeekendOrHoliday) * HOUR;
  const expected = venues.map(venue => {
    const { googlePlaceId, yelpId } = venueProviderIds(venue);
    return { id: venue.id, cache_key: venueOpenCheckKey(venue, request), verified_at: ts(venue.lastVerifiedAt),
      google_place_id: googlePlaceId, yelp_id: yelpId };
  });
  const rows = await pool<{ id: string }[]>`select venue.id from jsonb_to_recordset(${JSON.stringify(expected)}::text::jsonb)
    as expected(id text, cache_key text, verified_at timestamptz, google_place_id text, yelp_id text)
    join platform.venue_api_cache checks on checks.cache_key = expected.cache_key
    join platform.venues venue on venue.id = expected.id
    where checks.provider = 'venue_open_check' and checks.expires_at > ${ts(nowMs)}
      and checks.fetched_at > ${ts(oldestAllowed)} and checks.fetched_at <= ${ts(nowMs)}
      and venue.status = 'active' and (venue.geo_expires_at is null or venue.geo_expires_at > ${ts(nowMs)})
      and coalesce(venue.verified_open_at, venue.updated_at, venue.created_at) = expected.verified_at
      and venue.google_place_id is not distinct from expected.google_place_id
      and venue.yelp_id is not distinct from expected.yelp_id`;
  return new Set(rows.map(row => row.id));
}

export function recordVenueOpenCheck(pool: SQL, venue: VenueRecord, request: VenueRankRequest, observedAt: number, expiresAt: number) {
  return putCachedSearch(pool, { cacheKey: venueOpenCheckKey(venue, request), provider: "venue_open_check",
    city: request.city, payload: [], resultCount: 1, fetchedAt: observedAt, expiresAt });
}

export async function purgeExpiredVenueCache(pool: SQL, nowMs: number): Promise<number> {
  const rows = await pool`delete from platform.venue_api_cache where expires_at <= ${ts(nowMs)} returning cache_key`;
  return rows.length;
}

export async function recordVenueVisit(pool: SQL, appId: AppId, visit: VenueVisitInput): Promise<VenueVisitRecord> {
  const id = visit.id ?? `visit_${randomUUID()}`;
  const issuesJson = JSON.stringify(visit.issues ?? []);
  return withApp(pool, appId, async tx => {
    const [r] = await tx`
      insert into network.venue_visits (
        id, app_id, member_id, venue_id, opportunity_id, visited_at, sentiment, issues, closed_report
      ) values (
        ${id}, ${appId}, ${visit.memberId}, ${visit.venueId}, ${visit.opportunityId ?? null},
        ${ts(visit.visitedAt)}, ${visit.sentiment ?? null}, ${issuesJson}::jsonb, ${Boolean(visit.closedReport)}
      )
      returning *
    `;
    await tx`
      update platform.venues set visit_count = visit_count + 1, updated_at = now()
      where id = ${visit.venueId}
    `;
    return rowToVisit(r!);
  });
}

export async function listVisitedVenueIds(pool: SQL, appId: AppId, rawMemberIds: string[]): Promise<string[]> {
  const memberIds = [...new Set(rawMemberIds.map(id => id.trim()).filter(id => id.length > 0))];
  if (memberIds.length === 0) return [];
  return withApp(pool, appId, async tx => {
    const rows = await tx`
      select distinct venue_id from network.venue_visits
      where app_id = ${appId} and member_id = any(${tx.array(memberIds, "TEXT")})
      order by venue_id
    `;
    return (rows as Row[]).map(r => String(r.venue_id));
  });
}

export async function recordVenueRejection(pool: SQL, appId: AppId, rejection: VenueRejectionInput): Promise<void> {
  await withApp(pool, appId, async tx => {
    await tx`
      insert into network.venue_rejections (app_id, member_id, venue_id, reason, rejected_at)
      values (${appId}, ${rejection.memberId}, ${rejection.venueId}, ${rejection.reason ?? ""}, ${ts(rejection.rejectedAt)})
      on conflict (app_id, member_id, venue_id) do update set
        reason = excluded.reason,
        rejected_at = excluded.rejected_at
    `;
  });
}

export async function listRejectedVenueIds(pool: SQL, appId: AppId, rawMemberIds: string[]): Promise<string[]> {
  const memberIds = [...new Set(rawMemberIds.map(id => id.trim()).filter(id => id.length > 0))];
  if (memberIds.length === 0) return [];
  return withApp(pool, appId, async tx => {
    const rows = await tx`
      select distinct venue_id from network.venue_rejections
      where app_id = ${appId} and member_id = any(${tx.array(memberIds, "TEXT")})
      order by venue_id
    `;
    return (rows as Row[]).map(r => String(r.venue_id));
  });
}

export async function applyVenueFeedbackPg(
  pool: SQL,
  _appId: AppId,
  venueId: string,
  memberArchetypes: string[],
  feedback: VenueFeedbackReport,
  nowMs: number,
): Promise<VenueRecord | undefined> {
  return withTx(pool, async tx => {
    const [cur] = await tx`select * from platform.venues where id = ${venueId} for update`;
    if (!cur) return undefined;
    const current = rowToVenue(cur);
    const updated = applyVenueFeedback(current, memberArchetypes, feedback, nowMs);
    const likeDelta = feedback.outcome === "great" || feedback.outcome === "ok" ? 1 : 0;
    const dislikeDelta =
      feedback.outcome === "closed" ||
      feedback.outcome === "too_loud" ||
      feedback.outcome === "crowded" ||
      feedback.outcome === "bad_vibe" ||
      feedback.outcome === "too_expensive"
        ? 1
        : 0;
    const priorsJson = JSON.stringify(updated.personaPriors);
    const [saved] = await tx`
      update platform.venues set
        status = ${venueStatusToDb(updated.status)},
        closure_reports = ${updated.closureReports},
        recheck_after = ${ts(updated.quarantinedUntil)},
        verified_open_at = ${ts(updated.lastVerifiedAt)},
        persona_priors = ${priorsJson}::jsonb,
        persona_stats = ${priorsJson}::jsonb,
        overall_likes = overall_likes + ${likeDelta},
        overall_dislikes = overall_dislikes + ${dislikeDelta},
        updated_at = now()
      where id = ${venueId}
      returning *
    `;
    return saved ? rowToVenue(saved) : undefined;
  });
}

type VenueProviderObservation = {
  status: "operational" | "closed_temporary" | "closed_permanent";
};

export async function recordVenueProviderObservation(pool: SQL, observed: VenueRecord, observation: VenueProviderObservation, app: AppId, nowMs: number) {
  if (!Number.isFinite(nowMs)) throw new RangeError(`Invalid observation timestamp: ${nowMs}`);
  return withTx(pool, async tx => {
    const [row] = await tx`select * from platform.venues where id = ${observed.id} for update`;
    if (!row) return;
    const current = rowToVenue(row);
    const expectedIds = venueProviderIds(observed);
    const currentIds = venueProviderIds(current);
    if (current.status !== "active" || current.lastVerifiedAt > nowMs
      || (observation.status === "operational" && current.lastVerifiedAt !== observed.lastVerifiedAt)
      || expectedIds.googlePlaceId !== currentIds.googlePlaceId || expectedIds.yelpId !== currentIds.yelpId) {
      return { venue: current, recorded: false };
    }
    if (observation.status !== "operational") {
      const venue = await applyVenueFeedbackPg(tx, app, current.id, [], {
        venueId: current.id, memberId: "system:open_check", at: nowMs, outcome: "closed", reportedClosed: true,
        providerCode: observation.status === "closed_permanent" ? "ProviderPermanentClosed" : "ProviderTemporaryClosed",
      }, nowMs);
      return venue && { venue, recorded: true };
    }
    const [saved] = await tx`update platform.venues set
      verified_open_at = ${ts(nowMs)}, updated_at = now()
      where id = ${current.id} returning *`;
    return saved && { venue: rowToVenue(saved), recorded: true };
  });
}

export async function upsertMeetupArrival(
  pool: SQL,
  appId: AppId,
  arrival: MeetupArrivalInput,
): Promise<MeetupArrivalRecord> {
  const id = arrival.id ?? `${appId}:${arrival.opportunityId}:${arrival.memberId}`;
  return withApp(pool, appId, async tx => {
    const [r] = await tx`
      insert into network.meetup_arrivals (
        id, app_id, opportunity_id, member_id, state, eta_mins, safe_cue, backup_venue_id, updated_at
      ) values (
        ${id}, ${appId}, ${arrival.opportunityId}, ${arrival.memberId}, ${arrival.state},
        ${arrival.etaMins ?? null}, ${arrival.safeCue ?? ""}, ${arrival.backupVenueId ?? null},
        ${ts(arrival.updatedAt)}
      )
      on conflict (app_id, opportunity_id, member_id) do update set
        state = excluded.state,
        eta_mins = excluded.eta_mins,
        safe_cue = excluded.safe_cue,
        backup_venue_id = excluded.backup_venue_id,
        updated_at = excluded.updated_at
      returning *
    `;
    return rowToArrival(r!);
  });
}

export async function listMeetupArrivals(
  pool: SQL,
  appId: AppId,
  opportunityId: string,
): Promise<MeetupArrivalRecord[]> {
  return withApp(pool, appId, async tx => {
    const rows = await tx`
      select * from network.meetup_arrivals
      where app_id = ${appId} and opportunity_id = ${opportunityId}
      order by updated_at asc, id asc
    `;
    return (rows as Row[]).map(rowToArrival);
  });
}

export async function upsertWorkIntro(
  pool: SQL,
  appId: AppId,
  intro: WorkIntroRecordInput,
): Promise<WorkIntroRecord> {
  const channel = workIntroChannelToDb(intro.channel);
  return withApp(pool, appId, async tx => {
    const [r] = await tx`
      insert into network.work_intros (
        opportunity_id, app_id, channel, intro_sent_at, slot_confirmed_at,
        meet_url, followup_due_at, followup_sent_at, stage, updated_at
      ) values (
        ${intro.opportunityId}, ${appId}, ${channel}, ${ts(intro.introSentAt)},
        ${ts(intro.slotConfirmedAt)}, ${intro.meetUrl ?? null}, ${ts(intro.followupDueAt)},
        ${ts(intro.followupSentAt)}, ${intro.stage ?? "introduced"}, ${ts(intro.updatedAt)}
      )
      on conflict (opportunity_id) do update set
        channel = excluded.channel,
        intro_sent_at = coalesce(excluded.intro_sent_at, network.work_intros.intro_sent_at),
        slot_confirmed_at = coalesce(excluded.slot_confirmed_at, network.work_intros.slot_confirmed_at),
        meet_url = coalesce(excluded.meet_url, network.work_intros.meet_url),
        followup_due_at = coalesce(excluded.followup_due_at, network.work_intros.followup_due_at),
        followup_sent_at = coalesce(excluded.followup_sent_at, network.work_intros.followup_sent_at),
        stage = excluded.stage,
        updated_at = excluded.updated_at
      returning *
    `;
    return rowToWorkIntro(r!);
  });
}

export async function getWorkIntro(
  pool: SQL,
  appId: AppId,
  opportunityId: string,
): Promise<WorkIntroRecord | undefined> {
  return withApp(pool, appId, async tx => {
    const [r] = await tx`
      select * from network.work_intros
      where app_id = ${appId} and opportunity_id = ${opportunityId}
    `;
    return r ? rowToWorkIntro(r) : undefined;
  });
}

export class PgVenueStore {
  readonly sql: SQL;
  private readonly owned: boolean;
  private readonly clock?: Clock;

  constructor(db: string | SQL, clock?: Clock) {
    this.owned = typeof db === "string";
    this.sql = typeof db === "string" ? new SQL({ url: db, max: 4 }) : db;
    this.clock = clock;
  }

  private resolveNow(nowMs?: number): number {
    if (nowMs !== undefined) return nowMs;
    if (this.clock) return this.clock.now();
    throw new Error("PgVenueStore requires explicit nowMs or a Clock");
  }

  async close(): Promise<void> {
    if (this.owned) await this.sql.close();
  }

  seedCuratedVenues() { return seedCuratedVenues(this.sql); }
  getVenue(id: string) { return getVenue(this.sql, id); }
  listVenues(filter?: VenueListFilter) { return listVenues(this.sql, filter); }
  upsertVenue(venue: VenueRecord, extra?: VenueExtraMeta) { return upsertVenue(this.sql, venue, extra); }
  upsertVenues(venues: readonly VenueRecord[], extraById?: Readonly<Record<string, VenueExtraMeta>>) {
    return upsertVenues(this.sql, venues, extraById);
  }
  getCachedSearch(cacheKey: string, nowMs?: number) { return getCachedSearch(this.sql, cacheKey, this.resolveNow(nowMs)); }
  putCachedSearch(entry: VenueCacheEntry) { return putCachedSearch(this.sql, entry); }
  recordVenueVisit(appId: AppId, visit: VenueVisitInput) { return recordVenueVisit(this.sql, appId, visit); }
  listVisitedVenueIds(appId: AppId, memberIds: string[]) { return listVisitedVenueIds(this.sql, appId, memberIds); }
  recordVenueRejection(appId: AppId, rejection: VenueRejectionInput) { return recordVenueRejection(this.sql, appId, rejection); }
  listRejectedVenueIds(appId: AppId, memberIds: string[]) { return listRejectedVenueIds(this.sql, appId, memberIds); }
  applyVenueFeedback(appId: AppId, venueId: string, memberArchetypes: string[], feedback: VenueFeedbackReport, nowMs?: number) {
    return applyVenueFeedbackPg(this.sql, appId, venueId, memberArchetypes, feedback, this.resolveNow(nowMs));
  }
  upsertMeetupArrival(appId: AppId, arrival: MeetupArrivalInput) { return upsertMeetupArrival(this.sql, appId, arrival); }
  listMeetupArrivals(appId: AppId, opportunityId: string) { return listMeetupArrivals(this.sql, appId, opportunityId); }
  upsertWorkIntro(appId: AppId, intro: WorkIntroRecordInput) { return upsertWorkIntro(this.sql, appId, intro); }
  getWorkIntro(appId: AppId, opportunityId: string) { return getWorkIntro(this.sql, appId, opportunityId); }
}
