import { randomUUID } from "node:crypto";
import {
  ALCOHOL_CENTRIC_CATEGORIES,
  OFF_APP_PRESERVED_SOURCING_STATES,
  canBeMatched,
  consentStateToCoreCode,
  DAY,
  detectExternalPromptInjection,
  evaluateAnchorFailover,
  externalEventSourceCode,
  HOUR,
  isCareerDomain,
  isLoveDomain,
  isFriendshipDomain,
  isMinor,
  parseAdult18PlusAnswer,
  RealClock,
  sanitizeProspectFacets,
  type AppId,
  type CityLaunchStatus,
  type Clock,
  type ExternalEventSource,
  type ExternalProspectConsentState,
  type ExternalProspectPlatform,
  type ExternalRsvpStatus,
  type ExternalSourcingState,
  type MatchmakerPersona,
  type MemberGender,
  type PersonaGender,
  type PersonaHealthStatus,
  type VenueCategory,
  type VenueHoursSlot,
  type VenueNoiseLevel,
  type VenuePersonaPrior,
  type VenuePriceTier,
  type VenueRecord,
  type VenueSource,
  type VenueStatus,
} from "@thenetwork/core";
import {
  canPublishExternalEvent,
  computeApprovedExternalCap,
  evaluateExternalEventT24Quorum,
  externalEventMaxHeadcount,
  externalEventT24Hours,
  isSanctionedExternalEventSource,
} from "@thenetwork/core/rules/externalEventBridge";
import {
  canInviteExternalProspectToNetwork,
  canReadExternalProspectInApp,
  matchmakerAppFriendship,
  matchmakerAppNtwrk,
  matchmakerAppCareer,
  matchmakerAppLove,
  prospectCacheTtlDays,
  prospectExpirySuppressionDays,
  type InviteExternalProspectInput,
} from "@thenetwork/core/rules/externalMatchmaker";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import type { Accounts } from "@thenetwork/platform/accounts";
import { venueProviderIds } from "@thenetwork/platform/venue-store";
import { lumaContactEligible } from "./luma-rsvp-review.ts";

export type ExternalEventDbPlatform = "luma" | "meetup" | "partiful" | "internal";
export type ExternalEventStatus =
  | "draft"
  | "pending_review"
  | "published"
  | "active"
  | "completed"
  | "cancelled_no_anchor"
  | "cancelled_low_quorum"
  | "cancelled";

export type ExternalEventRsvpDbStatus =
  | "pending_approval"
  | "approved"
  | "waitlist"
  | "declined"
  | "attended"
  | "no_show"
  | "cancelled";

export type MeetupArrivalState =
  | "en_route"
  | "late"
  | "arrived"
  | "seated"
  | "met"
  | "venue_closed"
  | "venue_full"
  | "cannot_find"
  | "panic_exit"
  | "cancelled";

export type SuppressionReason =
  | "stopped"
  | "declined"
  | "blocked"
  | "deletion_requested"
  | "underage"
  | "red_flag"
  | "expired"
  | "no_show";

export interface MemberVenueHistory {
  visitedVenueIds: string[];
  rejectedVenueIds: string[];
}

export interface ReserveVenueConcurrentHoldInput {
  id?: string;
  venueId: string;
  appId: AppId;
  opportunityId: string;
  headcount: number;
  windowStart: number;
  windowEnd: number;
}

export interface ReserveVenueConcurrentHoldResult {
  ok: boolean;
  id?: string;
  reason?: "venue_unavailable" | "capacity_exceeded" | "invalid_window";
  currentHeadcount: number;
  capacity: number;
}

export interface UpsertExternalEventInput {
  id: string;
  city: string;
  appId?: AppId;
  source: ExternalEventSource;
  platform: ExternalEventDbPlatform;
  externalEventId?: string | null;
  externalUrl?: string | null;
  title: string;
  interest?: string;
  description?: string;
  venueId: string;
  backupVenueId?: string | null;
  isPublic?: boolean;
  startAt: number;
  endAt: number;
  anchorMemberId?: string | null;
  confirmedNetworkAnchors?: number;
  confirmedNetworkTotal?: number;
  approvedExternalCap?: number;
  hideGuestList?: boolean;
  approvalRequired?: boolean;
  externalCrowdDisclosed?: boolean;
  reviewApproved?: boolean;
  reviewItemId?: string | null;
  status?: ExternalEventStatus;
}

export interface StoredExternalEvent {
  id: string;
  city: string;
  appId: AppId;
  source: ExternalEventSource;
  platform: ExternalEventDbPlatform;
  externalEventId: string | null;
  externalUrl: string | null;
  title: string;
  interest: string;
  description: string;
  venueId: string;
  backupVenueId: string | null;
  isPublic: boolean;
  startAt: number;
  endAt: number;
  anchorMemberId: string | null;
  confirmedNetworkAnchors: number;
  confirmedNetworkTotal: number;
  approvedExternalCap: number;
  hideGuestList: boolean;
  approvalRequired: boolean;
  externalCrowdDisclosed: boolean;
  reviewApproved: boolean;
  reviewItemId: string | null;
  status: ExternalEventStatus;
  createdAt: number;
  updatedAt: number;
}

export interface RecordExternalEventRsvpInput {
  id?: string;
  eventId: string;
  externalEventId: string;
  platform: ExternalEventDbPlatform;
  guestExternalId: string;
  firstName?: string;
  statedAge?: number;
  confirmedAdult18Plus?: boolean;
  screeningAnswer?: string;
  providerStatus: ExternalRsvpStatus;
  nowMs?: number;
}

export interface RecordExternalEventRsvpResult {
  ok: boolean;
  approved: boolean;
  status: ExternalEventRsvpDbStatus;
  reason?: string;
}

export interface T24QuorumSweepResult {
  checked: number;
  cancelledNoAnchor: string[];
  cancelledLowQuorum: string[];
  kept: string[];
}

export interface UpsertExternalProspectInput {
  id?: string;
  city: string;
  sourcePlatform: ExternalProspectPlatform;
  assignedPersonaId: string;
  dedupeHash: string;
  phoneHash?: string | null;
  contactHash?: string | null;
  firstName?: string;
  statedAge: number;
  gender?: MemberGender;
  seeks?: MemberGender[];
  neighborhood?: string;
  facets?: Record<string, unknown>;
  consentState?: ExternalProspectConsentState;
  expiresAt: number;
  convertedMemberId?: string | null;
  held?: boolean;
  redFlagged?: boolean;
  recontactCount?: number;
  incrementRecontactCount?: boolean;
  nowMs?: number;
}

export interface StoredExternalSourcingTicket {
  id: string;
  city: string;
  appId: AppId;
  memberId: string;
  prospectId: string | null;
  prospectDedupeHash: string | null;
  assignedPersonaId: string;
  reviewItemId: string | null;
  bookedOpportunityId: string | null;
  state: ExternalSourcingState;
  offAppSmsOptedIn: boolean;
  venueId: string | null;
  closedReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AnonymizedSourcingDemandEntry {
  city: string;
  appId: AppId;
  desireLane: string;
  openTicketCount: number;
  topTags: string[];
}

export interface CompletedEventPostInviteCandidate {
  rsvpId: string;
  eventId: string;
  appId: AppId;
  city: string;
  eventTitle: string;
  venueName: string;
  anchorMemberId: string | null;
  guestExternalId: string;
  firstName: string;
  statedAge: number;
  networkVouched: boolean;
  safetyFlag: boolean;
  inviteAttempts: number;
}

export interface CareerReferralConversionResult {
  convertedReferralIds: string[];
  referrerMemberIds: string[];
}

export interface StoredExternalProspect {
  id: string;
  city: string;
  sourcePlatform: ExternalProspectPlatform;
  assignedPersonaId: string;
  dedupeHash: string;
  phoneHash: string | null;
  firstName: string;
  statedAge: number;
  gender: MemberGender;
  seeks: MemberGender[];
  neighborhood: string;
  facets: Record<string, unknown>;
  consentState: ExternalProspectConsentState;
  inviteAttempts: number;
  recontactCount: number;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface ExternalProspectConversionResult {
  convertedProspectIds: string[];
  closedTicketIds: string[];
  waitingMembers: Array<{
    memberId: string;
    appId: AppId;
    ticketId: string;
    prospectId: string | null;
    facets: Record<string, unknown>;
  }>;
  matchedEvents: Array<{
    eventId: string;
    appId: AppId;
    anchorMemberId: string | null;
    title: string;
  }>;
}

export interface AnchorDropOutcome {
  eventId: string;
  action: "promoted_co_anchor" | "cancelled_no_anchor";
  newAnchorMemberId?: string;
  participantIds: string[];
  title: string;
  startAt: number;
  platform: ExternalEventDbPlatform;
  externalEventId: string | null;
}

export type UpsertExternalProspectResult =
  | { ok: true; id: string }
  | { ok: false; reason: "forbidden_app" | "underage" | "suppressed" | "red_flagged" | "expired" | "persona_lock_conflict" };

export interface UpsertSourcingTicketInput {
  id: string;
  city: string;
  appId?: "love" | "friendship" | "ntwrk";
  memberId: string;
  prospectId?: string | null;
  prospectDedupeHash?: string | null;
  assignedPersonaId: string;
  reviewItemId?: string | null;
  bookedOpportunityId?: string | null;
  state: ExternalSourcingState;
  offAppSmsOptedIn?: boolean;
  venueId?: string | null;
  closedReason?: string | null;
  /** Required when transitioning to `warm_invite`; evaluated against `canInviteExternalProspectToNetwork`. */
  warmInviteGate?: InviteExternalProspectInput;
  nowMs?: number;
}

export interface CityReadinessEntry {
  city: string;
  name: string;
  tz: string;
  launchStatus: CityLaunchStatus;
  activeVenues: number;
  allAgesVenues: number;
  activeMatchmakers: number;
  suspendedMatchmakers: number;
  publishedExternalEvents: number;
  activeNetworks: string[];
}

export interface MeetupArrivalInput {
  id?: string;
  opportunityId: string;
  memberId: string;
  state: MeetupArrivalState;
  etaMins?: number | null;
  safeCue?: string;
  backupVenueId?: string | null;
  updatedAt: number;
}

const VALID_VENUE_STATUSES = new Set<VenueStatus>(["active", "suspect_closed", "closed_temporary", "closed_permanent"]);
const VALID_PERSONA_STATUSES = new Set<PersonaHealthStatus>(["active", "degraded", "suspended"]);

const ALLOWED_SOURCING_TRANSITIONS: Record<ExternalSourcingState, readonly ExternalSourcingState[]> = {
  member_sparse: ["brief_review", "closed"],
  brief_review: ["scouting", "closed"],
  scouting: ["prospect_qualifying", "closed"],
  prospect_qualifying: ["prospect_soft_yes", "closed"],
  prospect_soft_yes: ["pair_review_desk", "closed"],
  pair_review_desk: ["member_probed", "closed"],
  member_probed: ["member_yes", "closed"],
  member_yes: ["prospect_sms_optin", "closed"],
  prospect_sms_optin: ["venue_verified_booked", "closed"],
  venue_verified_booked: ["pre_brief", "closed"],
  pre_brief: ["active_arrival", "closed"],
  active_arrival: ["completed", "closed"],
  completed: ["member_followup", "closed"],
  member_followup: ["quality_gate", "closed"],
  quality_gate: ["warm_invite", "closed"],
  warm_invite: ["closed"],
  closed: [],
};

function appCodeOf(appId: AppId): number {
  if (isLoveDomain(appId)) return matchmakerAppLove;
  if (isCareerDomain(appId)) return matchmakerAppCareer;
  if (isFriendshipDomain(appId)) return matchmakerAppFriendship;
  return matchmakerAppNtwrk;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

function toMs(value: Date | string | number | null | undefined, fallback = 0): number {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "number") return value;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : fallback;
}

async function inTx<T>(sql: SQL, run: (tx: SQL) => Promise<T>): Promise<T> {
  if (typeof (sql as { begin?: unknown }).begin === "function") {
    return sql.begin(run);
  }
  return run(sql);
}

async function withAppScope<T>(sql: SQL, appId: AppId, run: (tx: SQL) => Promise<T>): Promise<T> {
  return inTx(sql, async tx => {
    await tx`select set_config('app.app_id', ${appId}, true), set_config('app.current_app', ${appId}, true)`;
    return run(tx);
  });
}

function mapVenueRow(row: Record<string, any>): VenueRecord {
  const googlePlaceId = typeof row.google_place_id === "string" ? row.google_place_id : undefined;
  const yelpId = typeof row.yelp_id === "string" ? row.yelp_id : undefined;
  const externalPlaceId = googlePlaceId ?? yelpId;
  const category = row.category as VenueCategory;
  const isAlcoholCentric = row.is_alcohol_centric === true || ALCOHOL_CENTRIC_CATEGORIES.has(category);
  return {
    id: String(row.id),
    name: String(row.name),
    city: String(row.city),
    neighborhood: String(row.neighborhood),
    address: String(row.address ?? ""),
    lat: Number(row.lat),
    lng: Number(row.lon),
    category,
    public: true,
    status: (VALID_VENUE_STATUSES.has(row.status) ? row.status : "active") as VenueStatus,
    priceTier: Number(row.price_tier) as VenuePriceTier,
    ageMin: Number(row.age_min),
    allAges: row.all_ages === true,
    isBarOnly: row.is_bar_only === true,
    isAlcoholCentric,
    alcoholOptional: row.alcohol_optional !== false,
    servesVegetarian: row.serves_vegetarian !== false,
    servesVegan: row.serves_vegan === true,
    halalFriendly: row.halal_friendly === true,
    kosherFriendly: row.kosher_friendly === true,
    glutenFreeFriendly: row.gluten_free_friendly === true,
    severeAllergenSafe: row.severe_allergen_safe === true,
    wheelchairAccessible: row.wheelchair_accessible !== false,
    isSmokeFree: row.is_smoke_free !== false,
    separateChecks: row.separate_checks !== false,
    walkInGroupCapacity: Number(row.walk_in_group_capacity),
    reservationRequired: row.reservation_required === true,
    openEventEligible: row.open_event_eligible === true,
    noiseLevel: (row.noise_level ?? "conversational") as VenueNoiseLevel,
    liveMusicAtNight: row.live_music_at_night === true,
    indoor: row.indoor !== false,
    outdoor: row.outdoor === true,
    weatherSensitive: row.weather_sensitive === true,
    safetyScore: Number(row.safety_score ?? 8),
    transitScore: Number(row.transit_score ?? 4),
    arrivalLandmark: String(row.arrival_landmark ?? ""),
    hours: parseJson<VenueHoursSlot[]>(row.hours, []),
    hobbies: parseJson<string[]>(row.hobbies, []),
    cuisineTags: parseJson<string[]>(row.cuisine_tags, []),
    source: (row.source ?? "curated") as VenueSource,
    ...(row.yelp_rating != null ? { yelpRating: Number(row.yelp_rating) } : {}),
    ...(googlePlaceId ? { googlePlaceId } : {}),
    ...(yelpId ? { yelpId } : {}),
    ...(externalPlaceId ? { externalPlaceId } : {}),
    lastVerifiedAt: toMs(row.verified_open_at ?? row.updated_at),
    ...(row.geo_expires_at ? { geoExpiresAt: toMs(row.geo_expires_at) } : {}),
    ...(row.recheck_after ? { quarantinedUntil: toMs(row.recheck_after) } : {}),
    closureReports: Number(row.closure_reports ?? 0),
    personaPriors: parseJson<Record<string, VenuePersonaPrior>>(row.persona_priors, {}),
  };
}

function mapExternalEventRow(row: Record<string, any>): StoredExternalEvent {
  return {
    id: String(row.id),
    city: String(row.city),
    appId: row.app_id as AppId,
    source: row.source as ExternalEventSource,
    platform: row.platform as ExternalEventDbPlatform,
    externalEventId: row.external_event_id ? String(row.external_event_id) : null,
    externalUrl: row.external_url ? String(row.external_url) : null,
    title: String(row.title),
    interest: String(row.interest ?? ""),
    description: String(row.description ?? ""),
    venueId: String(row.venue_id),
    backupVenueId: row.backup_venue_id ? String(row.backup_venue_id) : null,
    isPublic: row.is_public === true,
    startAt: toMs(row.start_at),
    endAt: toMs(row.end_at),
    anchorMemberId: row.anchor_member_id ? String(row.anchor_member_id) : null,
    confirmedNetworkAnchors: Number(row.confirmed_network_anchors ?? 0),
    confirmedNetworkTotal: Number(row.confirmed_network_total ?? 0),
    approvedExternalCap: Number(row.approved_external_cap ?? 0),
    hideGuestList: row.hide_guest_list !== false,
    approvalRequired: row.approval_required !== false,
    externalCrowdDisclosed: row.external_crowd_disclosed === true,
    reviewApproved: row.review_approved === true,
    reviewItemId: row.review_item_id ? String(row.review_item_id) : null,
    status: row.status as ExternalEventStatus,
    createdAt: toMs(row.created_at),
    updatedAt: toMs(row.updated_at),
  };
}

function mapMatchmakerPersonaRow(row: Record<string, any>): MatchmakerPersona {
  return {
    id: String(row.id),
    city: String(row.city),
    gender: row.gender as PersonaGender,
    firstName: String(row.first_name),
    tz: String(row.tz),
    hubs: parseJson<string[]>(row.hubs, []),
    verticals: parseJson<("love" | "friendship")[]>(row.verticals, ["love", "friendship"]),
    humanOperated: true,
    bioDisclosure: String(row.bio_disclosure),
    status: row.status as PersonaHealthStatus,
    dailyOutboundCap: Number(row.daily_outbound_cap ?? 10),
    dailyOutboundCount: Number(row.daily_outbound_count ?? 0),
    rollingChatsCount: Number(row.rolling_chats_count ?? 0),
    rollingUnmatchesCount: Number(row.rolling_unmatches_count ?? 0),
    ...(row.kill_switch_reason ? { suspendedReason: String(row.kill_switch_reason) } : {}),
  };
}

// ============================================================================ Venues

export async function listActiveVenues(sql: SQL, city: string): Promise<VenueRecord[]> {
  const normalized = city.trim().toLowerCase();
  const rows = await sql`
    select *
    from platform.venues
    where city = ${normalized} and status = 'active' and is_public = true
    order by id
  `;
  return rows.map(mapVenueRow);
}

export async function venueCatalogSnapshot(sql: SQL, city: string, bookedBackupIds: readonly string[]): Promise<ReadonlyMap<string, VenueRecord | null>> {
  const normalized = city.trim().toLowerCase();
  const rows = await sql<{ id: string; usable: Record<string, unknown> | null }[]>`
    select venue.id, case when venue.city = ${normalized} and venue.status = 'active' and venue.is_public
      then to_jsonb(venue) else null end as usable
    from platform.venues venue
    where venue.city = ${normalized} or venue.id = any(${sql.array([...bookedBackupIds], "TEXT")})
    order by venue.id
  `;
  return new Map(rows.map(row => [row.id, row.usable === null ? null : mapVenueRow(row.usable)]));
}

export async function listVenues(sql: SQL, city?: string, status?: VenueStatus): Promise<VenueRecord[]> {
  const normalizedCity = city?.trim().toLowerCase();
  const rows = await sql`
    select *
    from platform.venues
    where (${normalizedCity ?? null}::text is null or city = ${normalizedCity ?? null})
      and (${status ?? null}::text is null or status = ${status ?? null})
    order by city, id
  `;
  return rows.map(mapVenueRow);
}

export async function upsertVenue(sql: SQL, venue: VenueRecord): Promise<VenueRecord> {
  const { googlePlaceId, yelpId } = venueProviderIds(venue);
  const isAlcoholCentric = venue.isAlcoholCentric ?? ALCOHOL_CENTRIC_CATEGORIES.has(venue.category);
  const ageMin = venue.ageMin ?? (venue.allAges ? 0 : venue.isBarOnly || isAlcoholCentric ? 21 : 18);
  const allAges = venue.allAges === true && ageMin <= 13 && !venue.isBarOnly && !isAlcoholCentric && venue.alcoholOptional;
  const verifiedAt = venue.lastVerifiedAt > 0 ? new Date(venue.lastVerifiedAt) : null;
  const geoExpiresAt = venue.geoExpiresAt !== undefined ? new Date(venue.geoExpiresAt) : null;
  const recheckAfter = venue.quarantinedUntil !== undefined ? new Date(venue.quarantinedUntil) : null;
  const [row] = await sql`
    insert into platform.venues (
      id, city, neighborhood, name, address, lat, lon,
      is_public, all_ages, category, price_tier, age_min,
      is_bar_only, is_alcohol_centric, alcohol_optional,
      serves_vegetarian, serves_vegan, halal_friendly, kosher_friendly,
      gluten_free_friendly, severe_allergen_safe, wheelchair_accessible,
      is_smoke_free, separate_checks, walk_in_group_capacity,
      reservation_required, open_event_eligible, noise_level,
      live_music_at_night, indoor, outdoor, weather_sensitive,
      safety_score, transit_score, arrival_landmark,
      hours, hobbies, cuisine_tags, source, yelp_rating, google_place_id, yelp_id,
      status, closure_reports, verified_open_at, geo_expires_at, recheck_after,
      persona_priors, updated_at
    ) values (
      ${venue.id}, ${venue.city.trim().toLowerCase()}, ${venue.neighborhood}, ${venue.name}, ${venue.address},
      ${venue.lat}, ${venue.lng},
      true, ${allAges}, ${venue.category}, ${venue.priceTier}, ${ageMin},
      ${venue.isBarOnly}, ${isAlcoholCentric}, ${venue.alcoholOptional},
      ${venue.servesVegetarian}, ${venue.servesVegan}, ${venue.halalFriendly === true}, ${venue.kosherFriendly === true},
      ${venue.glutenFreeFriendly === true}, ${venue.severeAllergenSafe === true}, ${venue.wheelchairAccessible},
      ${venue.isSmokeFree !== false}, ${venue.separateChecks}, ${venue.walkInGroupCapacity},
      ${venue.reservationRequired}, ${venue.openEventEligible === true}, ${venue.noiseLevel},
      ${venue.liveMusicAtNight}, ${venue.indoor}, ${venue.outdoor}, ${venue.weatherSensitive},
      ${venue.safetyScore ?? 8}, ${venue.transitScore ?? 4}, ${venue.arrivalLandmark},
      ${JSON.stringify(venue.hours ?? [])}::jsonb,
      ${JSON.stringify(venue.hobbies ?? [])}::jsonb,
      ${JSON.stringify(venue.cuisineTags ?? [])}::jsonb,
      ${venue.source}, ${venue.yelpRating ?? null}, ${googlePlaceId ?? null}, ${yelpId ?? null},
      ${venue.status}, ${venue.closureReports ?? 0}, ${verifiedAt}, ${geoExpiresAt}, ${recheckAfter},
      ${JSON.stringify(venue.personaPriors ?? {})}::jsonb, now()
    )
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
      source = excluded.source,
      yelp_rating = excluded.yelp_rating,
      google_place_id = coalesce(excluded.google_place_id, platform.venues.google_place_id),
      yelp_id = coalesce(excluded.yelp_id, platform.venues.yelp_id),
      status = case
        when platform.venues.status = 'active' or excluded.status = 'closed_permanent' then excluded.status
        else platform.venues.status end,
      closure_reports = greatest(platform.venues.closure_reports, excluded.closure_reports),
      verified_open_at = case
        when platform.venues.status = 'active' then coalesce(excluded.verified_open_at, platform.venues.verified_open_at)
        else platform.venues.verified_open_at end,
      geo_expires_at = excluded.geo_expires_at,
      recheck_after = case when platform.venues.status = 'active' then excluded.recheck_after else platform.venues.recheck_after end,
      persona_priors = excluded.persona_priors,
      updated_at = now()
    returning *
  `;
  return mapVenueRow(row!);
}

export async function updateVenueStatus(
  sql: SQL,
  venueId: string,
  status: VenueStatus,
  reason?: string
): Promise<{ venue: VenueRecord; reason?: string } | null> {
  if (!VALID_VENUE_STATUSES.has(status)) {
    throw new Error(`Invalid venue status: ${status}`);
  }
  const bumpClosure = status === "suspect_closed" || status === "closed_temporary" || status === "closed_permanent";
  const [row] = await sql`
    update platform.venues
    set status = ${status},
        closure_reports = case when ${bumpClosure} then closure_reports + 1 else closure_reports end,
        recheck_after = case when ${status === "active"} then null else recheck_after end,
        updated_at = now()
    where id = ${venueId}
    returning *
  `;
  if (!row) return null;
  return { venue: mapVenueRow(row), ...(reason ? { reason } : {}) };
}

export async function recordVenueVisit(
  sql: SQL,
  appId: AppId,
  venueId: string,
  memberId: string,
  opportunityId: string | null,
  visitedAt: number,
  opts?: { id?: string; sentiment?: string; issues?: string[]; closedReport?: boolean }
): Promise<{ id: string }> {
  const id = opts?.id ?? `vv_${randomUUID()}`;
  await withAppScope(sql, appId, async tx => {
    await tx`
      insert into network.venue_visits
        (id, app_id, member_id, venue_id, opportunity_id, visited_at, sentiment, issues, closed_report)
      values (
        ${id}, ${appId}, ${memberId}, ${venueId}, ${opportunityId},
        ${new Date(visitedAt)}, ${opts?.sentiment ?? null},
        ${JSON.stringify(opts?.issues ?? [])}::jsonb, ${opts?.closedReport === true}
      )
      on conflict (id) do nothing
    `;
    await tx`
      update platform.venues
      set visit_count = visit_count + 1,
          closure_reports = case when ${opts?.closedReport === true} then closure_reports + 1 else closure_reports end,
          updated_at = now()
      where id = ${venueId}
    `;
  });
  return { id };
}

export async function recordVenueRejection(
  sql: SQL,
  appId: AppId,
  venueId: string,
  memberId: string,
  reason: string,
  rejectedAt: number
): Promise<void> {
  await withAppScope(sql, appId, async tx => {
    await tx`
      insert into network.venue_rejections (app_id, member_id, venue_id, reason, rejected_at)
      values (${appId}, ${memberId}, ${venueId}, ${reason}, ${new Date(rejectedAt)})
      on conflict (app_id, member_id, venue_id) do update set
        reason = excluded.reason,
        rejected_at = excluded.rejected_at
    `;
  });
}

export async function listMemberVenueHistory(
  sql: SQL,
  appId: AppId,
  memberIds: readonly string[]
): Promise<Map<string, MemberVenueHistory>> {
  const out = new Map<string, MemberVenueHistory>();
  for (const id of memberIds) out.set(id, { visitedVenueIds: [], rejectedVenueIds: [] });
  if (!memberIds.length) return out;
  const uniqueIds = [...new Set(memberIds)];
  await withAppScope(sql, appId, async tx => {
    const [visits, rejections] = await Promise.all([
      tx<{ member_id: string; venue_id: string }[]>`
        select distinct member_id, venue_id
        from network.venue_visits
        where app_id = ${appId} and member_id = any(${tx.array(uniqueIds, "TEXT")})
      `,
      tx<{ member_id: string; venue_id: string }[]>`
        select member_id, venue_id
        from network.venue_rejections
        where app_id = ${appId} and member_id = any(${tx.array(uniqueIds, "TEXT")})
      `,
    ]);
    for (const r of visits) {
      const entry = out.get(r.member_id);
      if (entry && !entry.visitedVenueIds.includes(r.venue_id)) entry.visitedVenueIds.push(r.venue_id);
    }
    for (const r of rejections) {
      const entry = out.get(r.member_id);
      if (entry && !entry.rejectedVenueIds.includes(r.venue_id)) entry.rejectedVenueIds.push(r.venue_id);
    }
  });
  return out;
}

export async function reserveVenueConcurrentHold(
  sql: SQL,
  input: ReserveVenueConcurrentHoldInput
): Promise<ReserveVenueConcurrentHoldResult> {
  if (!Number.isSafeInteger(input.headcount) || input.headcount <= 0 || input.windowEnd <= input.windowStart) {
    return { ok: false, reason: "invalid_window", currentHeadcount: 0, capacity: 0 };
  }
  const holdId = input.id ?? `hold:${input.appId}:${input.opportunityId}:${input.venueId}`;
  return inTx(sql, async tx => {
    await tx`select pg_advisory_xact_lock(hashtext(${`venue_hold:${input.venueId}`}))`;
    const [venue] = await tx<{ status: string; walk_in_group_capacity: number }[]>`
      select status, walk_in_group_capacity
      from platform.venues
      where id = ${input.venueId}
    `;
    if (!venue || venue.status !== "active") {
      return { ok: false, reason: "venue_unavailable", currentHeadcount: 0, capacity: 0 };
    }
    const capacity = Number(venue.walk_in_group_capacity);
    const [agg] = await tx<{ total: number }[]>`
      select coalesce(sum(headcount), 0)::int as total
      from platform.venue_concurrent_holds
      where venue_id = ${input.venueId}
        and status = 'active'
        and window_start < ${new Date(input.windowEnd)}
        and window_end > ${new Date(input.windowStart)}
        and id <> ${holdId}
    `;
    const existing = Number(agg?.total ?? 0);
    if (existing + input.headcount > capacity) {
      return { ok: false, reason: "capacity_exceeded", currentHeadcount: existing, capacity };
    }
    await tx`
      insert into platform.venue_concurrent_holds
        (id, app_id, venue_id, opportunity_id, window_start, window_end, headcount, status, updated_at)
      values (
        ${holdId}, ${input.appId}, ${input.venueId}, ${input.opportunityId},
        ${new Date(input.windowStart)}, ${new Date(input.windowEnd)}, ${input.headcount}, 'active', now()
      )
      on conflict (id) do update set
        window_start = excluded.window_start,
        window_end = excluded.window_end,
        headcount = excluded.headcount,
        status = 'active',
        updated_at = now()
    `;
    return { ok: true, id: holdId, currentHeadcount: existing + input.headcount, capacity };
  });
}

export async function releaseVenueConcurrentHold(sql: SQL, opportunityId: string): Promise<number> {
  const rows = await sql<{ id: string }[]>`
    update platform.venue_concurrent_holds
    set status = 'released', updated_at = now()
    where opportunity_id = ${opportunityId} and status = 'active'
    returning id
  `;
  return rows.length;
}

export async function releaseExpiredVenueHolds(sql: SQL, nowMs: number): Promise<number> {
  const rows = await sql<{ id: string }[]>`
    update platform.venue_concurrent_holds
    set status = 'completed', updated_at = ${new Date(nowMs)}
    where status = 'active' and window_end <= ${new Date(nowMs)}
    returning id
  `;
  return rows.length;
}

export async function activeVenueConcurrentHeadcount(
  sql: SQL,
  venueId: string,
  windowStart: number,
  windowEnd: number
): Promise<number> {
  const [row] = await sql<{ total: number }[]>`
    select coalesce(sum(headcount), 0)::int as total
    from platform.venue_concurrent_holds
    where venue_id = ${venueId}
      and status = 'active'
      and window_start < ${new Date(windowEnd)}
      and window_end > ${new Date(windowStart)}
  `;
  return Number(row?.total ?? 0);
}

export async function activeVenueConcurrentHeadcounts(
  sql: SQL,
  venueIds: readonly string[],
  windowStart: number,
  windowEnd: number
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  if (!venueIds.length) return out;
  const rows = await sql<{ venue_id: string; total: number }[]>`
    select venue_id, coalesce(sum(headcount), 0)::int as total
    from platform.venue_concurrent_holds
    where venue_id = any(${sql.array([...new Set(venueIds)], "TEXT")})
      and status = 'active'
      and window_start < ${new Date(windowEnd)}
      and window_end > ${new Date(windowStart)}
    group by venue_id
  `;
  for (const r of rows) out[r.venue_id] = Number(r.total);
  return out;
}

export async function upsertMeetupArrival(
  sql: SQL,
  appId: AppId,
  arrival: MeetupArrivalInput
): Promise<{ id: string }> {
  const id = arrival.id ?? `ma_${randomUUID()}`;
  const rowId = await withAppScope(sql, appId, async tx => {
    const [row] = await tx<{ id: string }[]>`
      insert into network.meetup_arrivals
        (id, app_id, opportunity_id, member_id, state, eta_mins, safe_cue, backup_venue_id, updated_at)
      values (
        ${id}, ${appId}, ${arrival.opportunityId}, ${arrival.memberId},
        ${arrival.state}, ${arrival.etaMins ?? null}, ${arrival.safeCue ?? ""},
        ${arrival.backupVenueId ?? null}, ${new Date(arrival.updatedAt)}
      )
      on conflict (app_id, opportunity_id, member_id) do update set
        state = excluded.state,
        eta_mins = excluded.eta_mins,
        safe_cue = excluded.safe_cue,
        backup_venue_id = excluded.backup_venue_id,
        updated_at = excluded.updated_at
      returning id
    `;
    return row!.id;
  });
  return { id: rowId };
}

// ============================================================================ External Events

export async function listExternalEvents(
  sql: SQL,
  appId: AppId,
  city?: string,
  status?: ExternalEventStatus
): Promise<StoredExternalEvent[]> {
  const normalizedCity = city?.trim().toLowerCase();
  const rows = await sql`
    select *
    from platform.external_events
    where app_id = ${appId}
      and (${normalizedCity ?? null}::text is null or city = ${normalizedCity ?? null})
      and (${status ?? null}::text is null or status = ${status ?? null})
    order by start_at asc, id asc
  `;
  return rows.map(mapExternalEventRow);
}

export async function findExternalEventByExternalId(
  sql: SQL,
  platform: ExternalEventDbPlatform,
  externalEventId: string
): Promise<StoredExternalEvent | null> {
  const [row, duplicate] = await sql`
    select *
    from platform.external_events
    where platform = ${platform} and external_event_id = ${externalEventId}
    limit 2
  `;
  return row && !duplicate ? mapExternalEventRow(row) : null;
}

export async function upsertExternalEvent(
  sql: SQL,
  event: UpsertExternalEventInput
): Promise<StoredExternalEvent> {
  if (!isSanctionedExternalEventSource(externalEventSourceCode(event.source))) {
    throw new Error(`Unsanctioned external event source: ${event.source}`);
  }
  if (detectExternalPromptInjection(event.title) || detectExternalPromptInjection(event.description ?? "")) {
    throw new Error("External event text failed prompt-injection check");
  }
  const status: ExternalEventStatus = event.status ?? "draft";
  const [row] = await sql`
    insert into platform.external_events (
      id, city, app_id, source, platform, external_event_id, external_url,
      title, interest, description, venue_id, backup_venue_id, is_public,
      start_at, end_at, anchor_member_id, confirmed_network_anchors,
      confirmed_network_total, approved_external_cap, hide_guest_list,
      approval_required, external_crowd_disclosed, review_approved,
      review_item_id, status, updated_at
    ) values (
      ${event.id}, ${event.city.trim().toLowerCase()}, ${event.appId ?? "friendship"}, ${event.source}, ${event.platform},
      ${event.externalEventId ?? null}, ${event.externalUrl ?? null},
      ${event.title}, ${event.interest ?? ""}, ${event.description ?? ""},
      ${event.venueId}, ${event.backupVenueId ?? null}, true,
      ${new Date(event.startAt)}, ${new Date(event.endAt)}, ${event.anchorMemberId ?? null},
      ${event.confirmedNetworkAnchors ?? 0}, ${event.confirmedNetworkTotal ?? 0},
      ${event.approvedExternalCap ?? 0}, true, true,
      ${event.externalCrowdDisclosed === true}, ${event.reviewApproved === true},
      ${event.reviewItemId ?? null}, ${status}, now()
    )
    on conflict (id) do update set
      city = excluded.city,
      app_id = excluded.app_id,
      source = excluded.source,
      platform = excluded.platform,
      external_event_id = coalesce(excluded.external_event_id, platform.external_events.external_event_id),
      external_url = coalesce(excluded.external_url, platform.external_events.external_url),
      title = excluded.title,
      interest = excluded.interest,
      description = excluded.description,
      venue_id = excluded.venue_id,
      backup_venue_id = excluded.backup_venue_id,
      start_at = excluded.start_at,
      end_at = excluded.end_at,
      anchor_member_id = excluded.anchor_member_id,
      confirmed_network_anchors = excluded.confirmed_network_anchors,
      confirmed_network_total = excluded.confirmed_network_total,
      approved_external_cap = excluded.approved_external_cap,
      external_crowd_disclosed = excluded.external_crowd_disclosed,
      review_approved = excluded.review_approved,
      review_item_id = coalesce(excluded.review_item_id, platform.external_events.review_item_id),
      status = excluded.status,
      updated_at = now()
    returning *
  `;
  return mapExternalEventRow(row!);
}

function externalEventAlreadyPublished(status: ExternalEventStatus): boolean {
  return status === "published" || status === "active";
}

function externalEventOpenForReview(status: ExternalEventStatus): boolean {
  return status === "draft" || status === "pending_review" || externalEventAlreadyPublished(status);
}

export async function reviewExternalEvent(
  sql: SQL,
  appId: AppId,
  eventId: string,
  approved: boolean,
  reviewer: string,
): Promise<{ ok: true; event: StoredExternalEvent; reviewer: string } | { ok: false; reason: "not_found" | "event_not_open" }> {
  return inTx(sql, async tx => {
    const [current] = await tx`
      select * from platform.external_events where app_id = ${appId} and id = ${eventId} for update
    `;
    if (!current) return { ok: false, reason: "not_found" };
    if (!externalEventOpenForReview(current.status)) return { ok: false, reason: "event_not_open" };
    if (externalEventAlreadyPublished(current.status) && current.review_approved === approved) {
      return { ok: true, event: mapExternalEventRow(current), reviewer };
    }
    const [row] = await tx`
      update platform.external_events
      set review_approved = ${approved},
          status = case
            when ${!approved} and status in ('draft', 'pending_review') then 'cancelled'
            else status
          end,
          updated_at = now()
      where app_id = ${appId} and id = ${eventId}
      returning *
    `;
    return { ok: true, event: mapExternalEventRow(row!), reviewer };
  });
}

export async function publishExternalEvent(
  sql: SQL,
  appId: AppId,
  eventId: string,
  clockMs: number,
): Promise<{ ok: true; event: StoredExternalEvent } | { ok: false; reason: string }> {
  return inTx(sql, async tx => {
    const [row] = await tx`
      select e.*, v.is_public as venue_is_public, v.walk_in_group_capacity as venue_cap, v.status as venue_status
      from platform.external_events e
      join platform.venues v on v.id = e.venue_id
      where e.app_id = ${appId} and e.id = ${eventId}
      for update of e
    `;
    if (!row) return { ok: false, reason: "not_found" };
    if (!externalEventOpenForReview(row.status)) return { ok: false, reason: "event_not_open" };
    const eventAppId = String(row.app_id) as AppId;
    await tx`select set_config('app.app_id', ${eventAppId}, true), set_config('app.current_app', ${eventAppId}, true), set_config('app.age_as_of', ${new Date(clockMs).toISOString()}, true)`;
    const sourceSanctioned = isSanctionedExternalEventSource(externalEventSourceCode(row.source as ExternalEventSource));
    const venueWalkInCapacity = Number(row.venue_cap);
    const confirmedNetworkAnchors = Number(row.confirmed_network_anchors);
    const confirmedNetworkTotal = Math.max(Number(row.confirmed_network_total), confirmedNetworkAnchors);
    const alreadyPublished = externalEventAlreadyPublished(row.status);
    let approvedExternalCap = Number(row.approved_external_cap);
    if (!alreadyPublished) {
      const targetRoomSize = Math.min(venueWalkInCapacity, externalEventMaxHeadcount);
      const computedCap = computeApprovedExternalCap(confirmedNetworkTotal, venueWalkInCapacity, targetRoomSize);
      approvedExternalCap = approvedExternalCap > 0 ? Math.min(approvedExternalCap, computedCap) : computedCap;
    }
    const plannedTotal = Math.max(confirmedNetworkTotal + approvedExternalCap, confirmedNetworkAnchors);
    let allParticipantsAdult = false;
    if (row.anchor_member_id) {
      const [anchorAge] = await tx<{
        age: number | null;
        minor_signal_at: Date | null;
        banned: boolean;
        staff_held: boolean;
        report_held: boolean;
      }[]>`
        select age, minor_signal_at, banned, staff_held, report_held
        from platform.matching_ages
        where app_id = ${eventAppId} and member_id = ${String(row.anchor_member_id)}
      `;
      const effectiveAge = anchorAge?.age != null ? Number(anchorAge.age) : undefined;
      allParticipantsAdult = !!anchorAge
        && effectiveAge !== undefined
        && canBeMatched(effectiveAge)
        && !isMinor(effectiveAge)
        && anchorAge.minor_signal_at === null
        && !anchorAge.banned
        && !anchorAge.staff_held
        && !anchorAge.report_held;
    }
    if (allParticipantsAdult) {
      const [badMember] = await tx<{ member_id: string }[]>`
        select ma.member_id
        from network.meetup_arrivals ma
        left join platform.matching_ages a
          on a.app_id = ma.app_id and a.member_id = ma.member_id
        where ma.app_id = ${eventAppId}
          and ma.opportunity_id = ${eventId}
          and (
            a.member_id is null
            or a.age is null
            or a.age < 18
            or a.minor_signal_at is not null
            or a.banned
            or a.staff_held
            or a.report_held
          )
        limit 1
      `;
      if (badMember) allParticipantsAdult = false;
    }
    if (allParticipantsAdult) {
      const [badRsvp] = await tx<{ id: string }[]>`
        select id
        from platform.external_event_rsvps
        where event_id = ${eventId}
          and status in ('pending_approval', 'approved', 'waitlist', 'attended')
          and (stated_age < 18 or stated_age > 120 or safety_flag = true)
        limit 1
      `;
      if (badRsvp) allParticipantsAdult = false;
    }
    const allowed = canPublishExternalEvent({
      confirmedNetworkAnchors,
      reviewApproved: row.review_approved === true,
      allParticipantsAdult,
      isPublicVenue: row.is_public === true && row.venue_is_public === true && row.venue_status === "active",
      sourceSanctioned,
      hideGuestList: row.hide_guest_list === true,
      approvalRequired: row.approval_required === true,
      externalCrowdDisclosed: row.external_crowd_disclosed === true,
      plannedTotal,
      venueWalkInCapacity,
    });
    if (!allowed) return { ok: false, reason: "publish_gate_rejected" };
    if (alreadyPublished) return { ok: true, event: mapExternalEventRow(row) };
    const startMs = toMs(row.start_at, clockMs);
    const endMs = Math.max(toMs(row.end_at, startMs + 2 * HOUR), startMs + 2 * HOUR);
    const hold = await reserveVenueConcurrentHold(tx, {
      venueId: String(row.venue_id),
      appId: eventAppId,
      opportunityId: `ext_event:${eventId}`,
      headcount: Math.max(1, plannedTotal),
      windowStart: startMs,
      windowEnd: endMs,
    });
    if (!hold.ok) return { ok: false, reason: hold.reason ?? "capacity_exceeded" };
    const [updated] = await tx`
      update platform.external_events
      set status = 'published',
          confirmed_network_total = ${confirmedNetworkTotal},
          approved_external_cap = ${approvedExternalCap},
          updated_at = ${new Date(clockMs)}
      where app_id = ${appId} and id = ${eventId}
      returning *
    `;
    return { ok: true, event: mapExternalEventRow(updated!) };
  });
}

export async function setExternalEventProviderIds(
  sql: SQL,
  appId: AppId,
  eventId: string,
  externalEventId: string,
  externalUrl: string | null | undefined,
  clockMs: number,
): Promise<StoredExternalEvent | null> {
  const [row] = await sql`
    update platform.external_events
    set external_event_id = ${externalEventId},
        external_url = coalesce(${externalUrl ?? null}, external_url),
        updated_at = ${new Date(clockMs)}
    where app_id = ${appId} and id = ${eventId}
    returning *
  `;
  return row ? mapExternalEventRow(row) : null;
}

export async function listConfirmedExternalEventParticipants(
  sql: SQL,
  appId: AppId,
  eventId: string,
): Promise<string[]> {
  return withAppScope(sql, appId, async tx => {
    const rows = await tx<{ member_id: string }[]>`
      select distinct member_id from (
        select anchor_member_id as member_id
        from platform.external_events
        where app_id = ${appId} and id = ${eventId} and anchor_member_id is not null
        union
        select member_id
        from network.meetup_arrivals
        where app_id = ${appId} and opportunity_id = ${eventId} and state <> 'cancelled'
        union
        select member_id
        from network.participations
        where app_id = ${appId} and opportunity_id = ${eventId} and status = 'confirmed'
      ) participants
      order by member_id
    `;
    return rows.map(r => r.member_id);
  });
}

export async function listActiveMeetupExternalEvents(
  sql: SQL,
  clockMs: number,
): Promise<StoredExternalEvent[]> {
  const rows = await sql`
    select *
    from platform.external_events
    where platform = 'meetup'
      and external_event_id is not null
      and status in ('published', 'active')
      and start_at > ${new Date(clockMs)}
    order by start_at asc, id asc
  `;
  return rows.map(mapExternalEventRow);
}

export async function handleExternalEventAnchorDrop(
  sql: SQL,
  appId: AppId,
  droppedMemberId: string,
  clockMs: number,
): Promise<AnchorDropOutcome[]> {
  const nowDate = new Date(clockMs);
  return withAppScope(sql, appId, async tx => {
    await tx`select set_config('app.age_as_of', ${nowDate.toISOString()}, true)`;
    const events = await tx<{
      id: string;
      title: string;
      start_at: Date;
      platform: ExternalEventDbPlatform;
      external_event_id: string | null;
      confirmed_network_anchors: number;
      confirmed_network_total: number;
    }[]>`
      select id, title, start_at, platform, external_event_id, confirmed_network_anchors, confirmed_network_total
      from platform.external_events
      where app_id = ${appId}
        and anchor_member_id = ${droppedMemberId}
        and status in ('published', 'active')
        and start_at > ${nowDate}
      for update
    `;
    const outcomes: AnchorDropOutcome[] = [];
    for (const ev of events) {
      const backups = await tx<{ member_id: string }[]>`
        select distinct ma.member_id
        from network.meetup_arrivals ma
        join platform.matching_ages a
          on a.app_id = ma.app_id and a.member_id = ma.member_id
        where ma.app_id = ${appId}
          and ma.opportunity_id = ${ev.id}
          and ma.member_id <> ${droppedMemberId}
          and ma.state <> 'cancelled'
          and a.age is not null and a.age >= 18
          and a.minor_signal_at is null
          and not a.banned and not a.staff_held and not a.report_held
        order by ma.member_id asc
      `;
      const [approvedRow] = await tx<{ n: number }[]>`
        select count(*)::int as n
        from platform.external_event_rsvps
        where event_id = ${ev.id} and status = 'approved'
      `;
      const approvedExternalRsvps = Number(approvedRow?.n ?? 0);
      const remainingNetwork = Math.max(0, Number(ev.confirmed_network_total) - 1);
      const totalConfirmed = remainingNetwork + approvedExternalRsvps;
      const hoursToStart = Math.ceil(Math.max(0, (ev.start_at.getTime() - clockMs) / HOUR));
      const failover = evaluateAnchorFailover({
        confirmedAnchors: Math.max(0, Number(ev.confirmed_network_anchors) - 1),
        backupNetworkMembers: backups.length,
        totalConfirmed,
        hoursToStart,
        approvedExternalRsvps,
        totalNetworkMembers: remainingNetwork,
      });
      const participantRows = await tx<{ member_id: string }[]>`
        select distinct member_id from (
          select member_id from network.meetup_arrivals
          where app_id = ${appId} and opportunity_id = ${ev.id} and state <> 'cancelled'
          union
          select member_id from network.participations
          where app_id = ${appId} and opportunity_id = ${ev.id} and status = 'confirmed'
        ) p
        where member_id <> ${droppedMemberId}
        order by member_id
      `;
      const participantIds = participantRows.map(r => r.member_id);
      if (failover === "promote_co_anchor" && backups[0]) {
        const promotedId = backups[0].member_id;
        await tx`
          update platform.external_events
          set anchor_member_id = ${promotedId},
              confirmed_network_anchors = greatest(1, confirmed_network_anchors),
              confirmed_network_total = ${Math.max(1, remainingNetwork)},
              updated_at = ${nowDate}
          where app_id = ${appId} and id = ${ev.id}
        `;
        outcomes.push({
          eventId: ev.id,
          action: "promoted_co_anchor",
          newAnchorMemberId: promotedId,
          participantIds,
          title: ev.title,
          startAt: ev.start_at.getTime(),
          platform: ev.platform,
          externalEventId: ev.external_event_id,
        });
      } else if (failover === "proceed") {
        await tx`
          update platform.external_events
          set anchor_member_id = null,
              confirmed_network_anchors = greatest(0, confirmed_network_anchors - 1),
              confirmed_network_total = ${remainingNetwork},
              updated_at = ${nowDate}
          where app_id = ${appId} and id = ${ev.id}
        `;
      } else {
        await tx`
          update platform.external_events
          set anchor_member_id = null,
              confirmed_network_anchors = greatest(0, confirmed_network_anchors - 1),
              confirmed_network_total = ${remainingNetwork},
              status = 'cancelled_no_anchor',
              updated_at = ${nowDate}
          where app_id = ${appId} and id = ${ev.id}
        `;
        await releaseVenueConcurrentHold(tx, `ext_event:${ev.id}`);
        outcomes.push({
          eventId: ev.id,
          action: "cancelled_no_anchor",
          participantIds,
          title: ev.title,
          startAt: ev.start_at.getTime(),
          platform: ev.platform,
          externalEventId: ev.external_event_id,
        });
      }
    }
    return outcomes;
  });
}

export async function recordExternalEventRsvp(
  sql: SQL,
  rsvp: RecordExternalEventRsvpInput
): Promise<RecordExternalEventRsvpResult> {
  const screeningAnswer = (rsvp.screeningAnswer ?? "").trim().slice(0, 500);
  const injection = screeningAnswer ? detectExternalPromptInjection(screeningAnswer) : null;
  const statedAge =
    typeof rsvp.statedAge === "number" && Number.isInteger(rsvp.statedAge)
      ? rsvp.statedAge
      : rsvp.confirmedAdult18Plus === true
        ? 18
        : 0;
  const adultVerified =
    !injection &&
    canBeMatched(statedAge) &&
    !isMinor(statedAge) &&
    statedAge <= 120 &&
    (rsvp.confirmedAdult18Plus ?? parseAdult18PlusAnswer(statedAge));
  const refused = rsvp.providerStatus === "declined";
  const lumaDecline = rsvp.platform === "luma" && refused;
  const refusedReason = injection ? "prompt_injection" : "underage_or_unverified";
  const updatedAt = rsvp.nowMs !== undefined ? new Date(rsvp.nowMs) : null;
  if (!adultVerified && !refused) {
    return { ok: false, approved: false, status: "declined", reason: refusedReason };
  }

  return inTx(sql, async tx => {
    const [event] = await tx<{ id: string; status: string; approved_external_cap: number }[]>`
      select id, status, approved_external_cap
      from platform.external_events
      where id = ${rsvp.eventId} and platform = ${rsvp.platform} and external_event_id = ${rsvp.externalEventId}
        and (${updatedAt}::timestamptz is null or start_at > ${updatedAt})
      for update
    `;
    if (!event) {
      return { ok: false, approved: false, status: "declined", reason: "event_not_found" };
    }
    if (event.status !== "published" && event.status !== "active") {
      return { ok: false, approved: false, status: "declined", reason: "event_not_open" };
    }
    const [existing] = await tx<{ status: ExternalEventRsvpDbStatus; reviewed: boolean; confirmed: boolean }[]>`
      select status, luma_reviewed_at is not null as reviewed, luma_confirmed_at is not null as confirmed
      from platform.external_event_rsvps
      where event_id = ${rsvp.eventId} and guest_external_id = ${rsvp.guestExternalId}
        and (luma_reviewed_at is not null or status in ('approved', 'declined', 'attended', 'no_show', 'cancelled')
          or (${lumaDecline} and status in ('pending_approval', 'waitlist')))
    `;
    if (lumaDecline && existing && !existing.reviewed && (existing.status === "pending_approval" || existing.status === "waitlist")) {
      return { ok: false, approved: false, status: existing.status, reason: "provider_unavailable" };
    }
    if (existing) return { ok: true, approved: existing.confirmed, status: existing.status };
    if (!adultVerified) {
      const [saved] = await tx`
        update platform.external_event_rsvps
        set status = 'declined', updated_at = coalesce(${updatedAt}::timestamptz, now())
        where event_id = ${rsvp.eventId} and guest_external_id = ${rsvp.guestExternalId}
          and status in ('pending_approval', 'waitlist')
        returning id
      `;
      return saved
        ? { ok: true, approved: false, status: "declined" }
        : { ok: false, approved: false, status: "declined", reason: refusedReason };
    }

    const [count] = await tx<{ n: number }[]>`
      select count(*)::int as n
      from platform.external_event_rsvps
      where event_id = ${rsvp.eventId}
        and (status = 'approved' or luma_reviewed_at is not null)
        and guest_external_id <> ${rsvp.guestExternalId}
    `;
    const finalStatus = refused ? "declined"
      : rsvp.providerStatus === "waitlist" || Number(count?.n ?? 0) >= Number(event.approved_external_cap)
        ? "waitlist" : "pending_approval";

    const rsvpId = rsvp.id ?? `rsvp_${randomUUID()}`;
    await tx`
      insert into platform.external_event_rsvps (
        id, event_id, platform, guest_external_id, first_name, stated_age,
        screening_answer, status, updated_at
      ) values (
        ${rsvpId}, ${rsvp.eventId}, ${rsvp.platform}, ${rsvp.guestExternalId},
        ${(rsvp.firstName ?? "").slice(0, 80)}, ${statedAge}, ${screeningAnswer},
        ${finalStatus}, coalesce(${updatedAt}::timestamptz, now())
      )
      on conflict (event_id, guest_external_id) do update set
        first_name = excluded.first_name,
        stated_age = excluded.stated_age,
        screening_answer = excluded.screening_answer,
        status = excluded.status,
        updated_at = coalesce(${updatedAt}::timestamptz, now())
    `;
    return {
      ok: true,
      approved: false,
      status: finalStatus,
    };
  });
}

export async function sweepExternalEventT24Quorum(
  sql: SQL,
  clockMs: number,
  accountsFor: (tx: SQL) => Accounts,
): Promise<T24QuorumSweepResult> {
  const cancelledNoAnchor: string[] = [];
  const cancelledLowQuorum: string[] = [];
  const kept: string[] = [];

  const events = await sql<{ id: string }[]>`
    select id from platform.external_events
    where status in ('published', 'active') and start_at > ${new Date(clockMs)}
    order by start_at asc, id asc
  `;
  for (const { id } of events) {
    const decision = await inTx(sql, async tx => {
      const [event] = await tx<{
        app_id: AppId;
        start_at: Date;
        confirmed_network_anchors: number;
        confirmed_network_total: number;
      }[]>`
        select app_id, start_at, confirmed_network_anchors, confirmed_network_total
        from platform.external_events
        where id = ${id} and status in ('published', 'active') and start_at > ${new Date(clockMs)}
        for update
      `;
      if (!event) return undefined;
      const hoursToStart = Math.ceil((event.start_at.getTime() - clockMs) / 3_600_000);
      let currentApproved = 0;
      if (hoursToStart <= externalEventT24Hours) {
        const approved = await tx<{
          id: string;
          platform: string;
          stated_age: number;
          screening_answer: string | null;
          safety_flag: boolean;
          luma_review_phone_hash: string | null;
        }[]>`
          select id, platform, stated_age, screening_answer, safety_flag, luma_review_phone_hash
          from platform.external_event_rsvps
          where event_id = ${id} and status = 'approved' and (platform <> 'luma' or luma_confirmed_at is not null)
        `;
        const accounts = accountsFor(tx);
        for (const guest of approved) {
          const phoneHash = guest.luma_review_phone_hash;
          const basicGuestOk = !guest.safety_flag
            && canBeMatched(guest.stated_age)
            && !isMinor(guest.stated_age)
            && guest.stated_age <= 120
            && !detectExternalPromptInjection(guest.screening_answer ?? "");
          if (guest.platform === "luma") {
            if (basicGuestOk && phoneHash && await lumaContactEligible({
              tx, accounts, app: event.app_id, phoneHash, statedAge: guest.stated_age, nowMs: clockMs,
            })) {
              currentApproved++;
            } else {
              await tx`update platform.external_event_rsvps
                set status = 'pending_approval', luma_confirmed_at = null, updated_at = ${new Date(clockMs)}
                where id = ${guest.id} and luma_confirmed_at is not null`;
            }
          } else {
            const contactOk = !phoneHash || await lumaContactEligible({
              tx, accounts, app: event.app_id, phoneHash, statedAge: guest.stated_age, nowMs: clockMs,
            });
            if (basicGuestOk && contactOk) {
              currentApproved++;
            } else {
              await tx`update platform.external_event_rsvps
                set status = 'pending_approval', updated_at = ${new Date(clockMs)}
                where id = ${guest.id} and status = 'approved'`;
            }
          }
        }
      }
      const outcome = evaluateExternalEventT24Quorum(
        event.confirmed_network_anchors, event.confirmed_network_total, currentApproved, hoursToStart,
      );
      if (outcome === "cancel_no_anchor" || outcome === "cancel_low_quorum") {
        const status = outcome === "cancel_no_anchor" ? "cancelled_no_anchor" : "cancelled_low_quorum";
        await tx`update platform.external_events set status = ${status}, updated_at = ${new Date(clockMs)} where id = ${id}`;
        await releaseVenueConcurrentHold(tx, `ext_event:${id}`);
      }
      return outcome;
    });
    if (decision === "cancel_no_anchor") cancelledNoAnchor.push(id);
    else if (decision === "cancel_low_quorum") cancelledLowQuorum.push(id);
    else if (decision !== undefined) kept.push(id);
  }

  return {
    checked: cancelledNoAnchor.length + cancelledLowQuorum.length + kept.length,
    cancelledNoAnchor,
    cancelledLowQuorum,
    kept,
  };
}

// ============================================================================ Matchmakers & Prospects

export async function listMatchmakerPersonas(
  sql: SQL,
  city?: string,
  appId?: AppId
): Promise<MatchmakerPersona[]> {
  if (appId && isCareerDomain(appId)) {
    throw new Error("forbidden: matchmaker personas are unavailable on career");
  }
  const normalizedCity = city?.trim().toLowerCase();
  const rows = await sql`
    select *
    from platform.matchmaker_personas
    where (${normalizedCity ?? null}::text is null or city = ${normalizedCity ?? null})
    order by city, gender
  `;
  return rows.map(mapMatchmakerPersonaRow);
}

export async function updateMatchmakerPersonaStatus(
  sql: SQL,
  personaId: string,
  status: PersonaHealthStatus,
  reason?: string,
  appId?: AppId
): Promise<{ persona: MatchmakerPersona; preservedOffAppTickets: number } | null> {
  if (appId && isCareerDomain(appId)) {
    throw new Error("forbidden: matchmaker personas cannot be modified from career");
  }
  if (!VALID_PERSONA_STATUSES.has(status)) {
    throw new Error(`Invalid matchmaker persona status: ${status}`);
  }
  return inTx(sql, async tx => {
    const [row] = await tx`
      update platform.matchmaker_personas
      set status = ${status},
          kill_switch_reason = case
            when ${status === "suspended"} then coalesce(${reason ?? null}, 'staff_kill_switch')
            when ${status === "active"} then null
            else coalesce(${reason ?? null}, kill_switch_reason)
          end,
          kill_switch_at = case
            when ${status === "suspended"} then now()
            when ${status === "active"} then null
            else kill_switch_at
          end,
          updated_at = now()
      where id = ${personaId}
      returning *
    `;
    if (!row) return null;
    let preservedOffAppTickets = 0;
    if (status === "suspended") {
      await tx`select set_config('app.app_id', 'love', true), set_config('app.current_app', 'love', true)`;
      await tx`
        update platform.external_sourcing_tickets
        set state = 'closed', closed_reason = 'persona_suspended_tier1_failover:staff_kill_switch', updated_at = ${row.updated_at}
        where assigned_persona_id = ${personaId}
          and not off_app_sms_opted_in
          and state <> 'closed'
          and state <> all(${tx.array([...OFF_APP_PRESERVED_SOURCING_STATES], "TEXT")})
      `;
      const [preserved] = await tx<{ count: number }[]>`
        select count(*)::int as count
        from platform.external_sourcing_tickets
        where assigned_persona_id = ${personaId}
          and off_app_sms_opted_in = true
          and state not in ('closed', 'completed')
      `;
      preservedOffAppTickets = preserved?.count ?? 0;
    }
    return { persona: mapMatchmakerPersonaRow(row), preservedOffAppTickets };
  });
}

export async function isPhoneHashSuppressed(sql: SQL, phoneHash: string | null | undefined): Promise<boolean> {
  if (!phoneHash || !phoneHash.trim()) return false;
  const [row] = await sql<{ suppressed: boolean }[]>`
    select platform.is_suppressed_phone_hash(${phoneHash.trim()}) as suppressed
  `;
  return row?.suppressed === true;
}

function withProspectWriteScope<T>(sql: SQL, run: (tx: SQL) => Promise<T>): Promise<T> {
  return withAppScope(sql, "love", async tx => {
    await tx`select pg_advisory_xact_lock(hashtextextended('network:external-prospect-retention', 0))`;
    return run(tx);
  });
}

export async function suppressExternalProspect(
  sql: SQL,
  dedupeHash: string,
  phoneHash: string | null | undefined,
  city: string,
  reason: SuppressionReason,
  suppressUntil?: number | null
): Promise<void> {
  const permanent = suppressUntil === undefined || suppressUntil === null;
  const normalizedCity = city.trim().toLowerCase();
  const normalizedPhoneHash = phoneHash?.trim() || null;
  await withProspectWriteScope(sql, async tx => {
    await tx`
      insert into platform.external_prospect_suppressions
        (city, dedupe_hash, phone_hash, reason, suppress_until, permanent)
      values (
        ${normalizedCity}, ${dedupeHash}, ${normalizedPhoneHash}, ${reason},
        ${permanent ? null : new Date(suppressUntil)}, ${permanent}
      )
      on conflict (dedupe_hash) do update set
        city = excluded.city,
        phone_hash = coalesce(excluded.phone_hash, platform.external_prospect_suppressions.phone_hash),
        reason = case when platform.external_prospect_suppressions.permanent then platform.external_prospect_suppressions.reason else excluded.reason end,
        permanent = platform.external_prospect_suppressions.permanent or excluded.permanent,
        suppress_until = case
          when platform.external_prospect_suppressions.permanent or excluded.permanent then null
          else greatest(coalesce(platform.external_prospect_suppressions.suppress_until, excluded.suppress_until), excluded.suppress_until)
        end
    `;
    await tx`
      delete from platform.external_prospects
      where dedupe_hash = ${dedupeHash}
         or (${normalizedPhoneHash}::text is not null and phone_hash = ${normalizedPhoneHash})
    `;
  });
}

function prospectConsentCutoff(tx: SQL, nowMs: number) {
  const cutoff = (consent: ExternalProspectConsentState) =>
    new Date(nowMs - prospectCacheTtlDays(consentStateToCoreCode(consent)) * DAY);
  return tx`case platform.external_prospects.consent_state
    when 'none' then ${cutoff("none")}::timestamptz
    when 'intro_future_optin' then ${cutoff("intro_future_optin")}::timestamptz
    else ${cutoff("intro_single_only")}::timestamptz
  end`;
}

export async function upsertExternalProspect(
  sql: SQL,
  appId: AppId,
  prospect: UpsertExternalProspectInput,
  nowMs = new RealClock().now(),
): Promise<UpsertExternalProspectResult> {
  if (!canReadExternalProspectInApp(appCodeOf(appId))) {
    return { ok: false, reason: "forbidden_app" };
  }
  const normalizedCity = prospect.city.trim().toLowerCase();
  const normalizedPhoneHash = prospect.phoneHash?.trim() || null;

  if (!canBeMatched(prospect.statedAge) || isMinor(prospect.statedAge) || prospect.statedAge > 120) {
    await suppressExternalProspect(sql, prospect.dedupeHash, normalizedPhoneHash, normalizedCity, "underage", null);
    return { ok: false, reason: "underage" };
  }
  if (prospect.redFlagged || prospect.consentState === "stopped" || prospect.consentState === "declined" || prospect.consentState === "banned") {
    const reason: SuppressionReason =
      prospect.redFlagged ? "red_flag" : prospect.consentState === "declined" ? "declined" : "stopped";
    await suppressExternalProspect(sql, prospect.dedupeHash, normalizedPhoneHash, normalizedCity, reason, null);
    return { ok: false, reason: prospect.redFlagged ? "red_flagged" : "suppressed" };
  }
  return withProspectWriteScope(sql, async tx => {
    if (normalizedPhoneHash && await isPhoneHashSuppressed(tx, normalizedPhoneHash)) {
      return { ok: false, reason: "suppressed" };
    }
    const nowRef = new Date(nowMs);
    const [existingSuppression] = await tx<{ dedupe_hash: string }[]>`
      select dedupe_hash
      from platform.external_prospect_suppressions
      where dedupe_hash = ${prospect.dedupeHash}
        and (permanent or (suppress_until is not null and suppress_until > ${nowRef}))
      limit 1
    `;
    if (existingSuppression) {
      return { ok: false, reason: "suppressed" };
    }
    const cleanFacets = sanitizeProspectFacets(prospect.facets ?? {});
    const consentState = prospect.consentState ?? "none";
    const ttlMs = prospectCacheTtlDays(consentStateToCoreCode(consentState)) * DAY;
    const expiresAt = new Date(Math.min(prospect.expiresAt, nowMs + ttlMs));
    const id = prospect.id ?? `ep_${randomUUID()}`;
    const initialRecontact = Math.max(0, Math.floor(prospect.recontactCount ?? 0));
    const incRecontact = prospect.incrementRecontactCount === true;
    const explicitRecontact = prospect.recontactCount !== undefined ? initialRecontact : null;
    const normalizedContactHash = prospect.contactHash?.trim() || null;
    const [saved] = await tx<{ id: string }[]>`
      insert into platform.external_prospects (
        id, city, source_platform, assigned_persona_id, dedupe_hash, phone_hash, contact_hash,
        first_name, stated_age, gender, seeks, neighborhood, facets,
        consent_state, expires_at,
        converted_member_id, held, red_flagged, recontact_count, created_at, updated_at
      ) values (
        ${id}, ${normalizedCity}, ${prospect.sourcePlatform}, ${prospect.assignedPersonaId},
        ${prospect.dedupeHash}, ${normalizedPhoneHash}, ${normalizedContactHash},
        ${(prospect.firstName ?? "").slice(0, 80)}, ${prospect.statedAge},
        ${prospect.gender ?? "unknown"}, ${JSON.stringify(prospect.seeks ?? [])}::jsonb,
        ${(prospect.neighborhood ?? "").slice(0, 120)}, ${JSON.stringify(cleanFacets)}::jsonb,
        ${consentState}, ${expiresAt},
        ${prospect.convertedMemberId ?? null}, ${prospect.held === true}, false, ${initialRecontact},
        ${nowRef}, ${nowRef}
      )
      on conflict (city, dedupe_hash) do update set
        phone_hash = coalesce(excluded.phone_hash, platform.external_prospects.phone_hash),
        contact_hash = coalesce(excluded.contact_hash, platform.external_prospects.contact_hash),
        first_name = excluded.first_name,
        stated_age = excluded.stated_age,
        gender = excluded.gender,
        seeks = excluded.seeks,
        neighborhood = excluded.neighborhood,
        facets = excluded.facets,
        consent_state = excluded.consent_state,
        expires_at = least(
          excluded.expires_at,
          platform.external_prospects.created_at + make_interval(secs => ${ttlMs / 1000}),
          case
            when platform.external_prospects.consent_state = excluded.consent_state
            then platform.external_prospects.expires_at
            else excluded.expires_at
          end
        ),
        converted_member_id = coalesce(excluded.converted_member_id, platform.external_prospects.converted_member_id),
        held = excluded.held,
        recontact_count = case
          when ${incRecontact} then platform.external_prospects.recontact_count + 1
          when ${explicitRecontact}::int is not null then greatest(platform.external_prospects.recontact_count, ${explicitRecontact}::int)
          else platform.external_prospects.recontact_count
        end,
        updated_at = excluded.updated_at
      where platform.external_prospects.assigned_persona_id = excluded.assigned_persona_id
        and platform.external_prospects.expires_at > excluded.updated_at
        and platform.external_prospects.created_at > ${prospectConsentCutoff(tx, nowMs)}
      returning id
    `;
    if (saved) return { ok: true, id: saved.id };

    const [locked] = await tx<{ assigned_persona_id: string }[]>`
      select assigned_persona_id
      from platform.external_prospects
      where city = ${normalizedCity} and dedupe_hash = ${prospect.dedupeHash}
    `;
    return { ok: false, reason: locked && locked.assigned_persona_id !== prospect.assignedPersonaId ? "persona_lock_conflict" : "expired" };
  });
}

export async function listEligibleExternalProspects(
  sql: SQL,
  city: string,
  appId: AppId,
  nowMs: number,
  opts: { maxRecontacts?: number; limit?: number } = {},
): Promise<StoredExternalProspect[]> {
  if (!canReadExternalProspectInApp(appCodeOf(appId))) return [];
  const normalizedCity = city.trim().toLowerCase();
  const nowDate = new Date(nowMs);
  const maxRecontacts = Math.max(1, opts.maxRecontacts ?? 2);
  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
  return withAppScope(sql, "love", async tx => {
    const mapRow = (r: Record<string, unknown>): StoredExternalProspect => ({
      id: String(r.id),
      city: String(r.city),
      sourcePlatform: String(r.source_platform) as ExternalProspectPlatform,
      assignedPersonaId: String(r.assigned_persona_id),
      dedupeHash: String(r.dedupe_hash),
      phoneHash: r.phone_hash ? String(r.phone_hash) : null,
      firstName: String(r.first_name ?? ""),
      statedAge: Number(r.stated_age),
      gender: String(r.gender ?? "unknown") as MemberGender,
      seeks: parseJson<MemberGender[]>(r.seeks, []),
      neighborhood: String(r.neighborhood ?? ""),
      facets: parseJson<Record<string, unknown>>(r.facets, {}),
      consentState: String(r.consent_state ?? "none") as ExternalProspectConsentState,
      inviteAttempts: Number(r.invite_attempts ?? 0),
      recontactCount: Number(r.recontact_count ?? 0),
      expiresAt: toMs(r.expires_at as Date | string, nowMs),
      createdAt: toMs(r.created_at as Date | string, nowMs),
      updatedAt: toMs(r.updated_at as Date | string, nowMs),
    });
    const rows = await tx<Record<string, unknown>[]>`
      select id, city, source_platform, assigned_persona_id, dedupe_hash, phone_hash,
             first_name, stated_age, gender, seeks, neighborhood, facets,
             consent_state, invite_attempts, recontact_count, expires_at, created_at, updated_at
      from platform.external_prospects
      where city = ${normalizedCity}
        and converted_member_id is null
        and not held
        and not red_flagged
        and stated_age >= 18 and stated_age <= 120
        and consent_state not in ('declined', 'stopped', 'banned')
        and recontact_count < ${maxRecontacts}
        and expires_at > ${nowDate}
        and created_at > ${prospectConsentCutoff(tx, nowMs)}
        and (phone_hash is null or not platform.is_suppressed_phone_hash(phone_hash))
        and not exists (
          select 1 from platform.external_prospect_suppressions s
          where s.dedupe_hash = platform.external_prospects.dedupe_hash
            and (s.permanent or (s.suppress_until is not null and s.suppress_until > ${nowDate}))
        )
      order by updated_at desc, id asc
      limit ${limit}
    `;
    return rows.map(mapRow);
  });
}

export async function countOpenSourcingTickets(
  sql: SQL,
  appId: AppId,
  memberId: string,
): Promise<number> {
  if (appId !== "love" && appId !== "friendship" && appId !== "ntwrk") return 0;
  return withAppScope(sql, "love", async tx => {
    const [row] = await tx<{ n: number }[]>`
      select count(*)::int as n
      from platform.external_sourcing_tickets
      where app_id = ${appId}
        and member_id = ${memberId}
        and state <> 'closed'
    `;
    return Number(row?.n ?? 0);
  });
}

export async function convertExternalProspectByPhoneHash(
  sql: SQL,
  phoneHash: string,
  memberId: string,
  appId: AppId,
  nowMs: number,
  contactHashes: readonly string[] = [],
): Promise<ExternalProspectConversionResult> {
  const normalizedHash = phoneHash.trim();
  const extraHashes = [...new Set(contactHashes.map(h => h.trim()).filter(Boolean))];
  if ((!normalizedHash && extraHashes.length === 0) || isCareerDomain(appId)) {
    return { convertedProspectIds: [], closedTicketIds: [], waitingMembers: [], matchedEvents: [] };
  }
  const nowDate = new Date(nowMs);
  return withProspectWriteScope(sql, async tx => {
    const converted = await tx<{
      id: string;
      dedupe_hash: string;
      facets: unknown;
    }[]>`
      update platform.external_prospects
      set converted_member_id = ${memberId},
          updated_at = ${nowDate}
      where converted_member_id is null
        and (
          (${normalizedHash.length > 0} and phone_hash = ${normalizedHash})
          or (${extraHashes.length > 0} and (contact_hash = any(${tx.array(extraHashes, "TEXT")}) or dedupe_hash = any(${tx.array(extraHashes, "TEXT")})))
        )
      returning id, dedupe_hash, facets
    `;
    const prospectIds = converted.map(r => r.id);
    const dedupeHashes = converted.map(r => r.dedupe_hash);
    const facetsByProspect = new Map(converted.map(r => [r.id, parseJson<Record<string, unknown>>(r.facets, {})]));
    const facetsByDedupe = new Map(converted.map(r => [r.dedupe_hash, parseJson<Record<string, unknown>>(r.facets, {})]));
    const closedTicketIds: string[] = [];
    const waitingMembers: ExternalProspectConversionResult["waitingMembers"] = [];
    if (prospectIds.length > 0 || dedupeHashes.length > 0) {
      const tickets = await tx<{
        id: string;
        app_id: AppId;
        member_id: string;
        prospect_id: string | null;
        prospect_dedupe_hash: string | null;
      }[]>`
        update platform.external_sourcing_tickets
        set state = 'closed',
            closed_reason = 'converted',
            updated_at = ${nowDate}
        where state <> 'closed'
          and (
            (${prospectIds.length > 0} and prospect_id = any(${tx.array(prospectIds, "TEXT")}))
            or (${dedupeHashes.length > 0} and prospect_dedupe_hash = any(${tx.array(dedupeHashes, "TEXT")}))
          )
        returning id, app_id, member_id, prospect_id, prospect_dedupe_hash
      `;
      for (const t of tickets) {
        closedTicketIds.push(t.id);
        const facets = (t.prospect_id ? facetsByProspect.get(t.prospect_id) : undefined)
          ?? (t.prospect_dedupe_hash ? facetsByDedupe.get(t.prospect_dedupe_hash) : undefined)
          ?? {};
        waitingMembers.push({
          memberId: t.member_id,
          appId: t.app_id,
          ticketId: t.id,
          prospectId: t.prospect_id,
          facets,
        });
      }
    }
    const rsvpRows = await tx<{
      rsvp_id: string;
      event_id: string;
      app_id: AppId;
      anchor_member_id: string | null;
      title: string;
    }[]>`
      select r.id as rsvp_id, e.id as event_id, e.app_id, e.anchor_member_id, e.title
      from platform.external_event_rsvps r
      join platform.external_events e on e.id = r.event_id
      where (
          (${normalizedHash.length > 0} and r.luma_review_phone_hash = ${normalizedHash})
          or (${extraHashes.length > 0} and r.contact_hash = any(${tx.array(extraHashes, "TEXT")}))
        )
        and r.status in ('pending_approval', 'approved', 'attended')
      order by e.start_at desc, e.id asc
    `;
    const matchedEvents: ExternalProspectConversionResult["matchedEvents"] = [];
    if (rsvpRows.length > 0) {
      const rsvpIds = rsvpRows.map(r => r.rsvp_id);
      await tx`
        update platform.external_event_rsvps
        set network_vouched = true,
            updated_at = ${nowDate}
        where id = any(${tx.array(rsvpIds, "TEXT")})
      `;
      for (const row of rsvpRows) {
        matchedEvents.push({
          eventId: row.event_id,
          appId: row.app_id,
          anchorMemberId: row.anchor_member_id,
          title: row.title,
        });
      }
    }
    return {
      convertedProspectIds: prospectIds,
      closedTicketIds,
      waitingMembers,
      matchedEvents,
    };
  });
}

export async function upsertCareerExternalReferral(
  sql: SQL,
  input: {
    id?: string;
    city: string;
    referrerMemberId?: string | null;
    contactHash?: string | null;
    phoneHash?: string | null;
    sourcePlatform?: string;
    nowMs?: number;
  },
): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  const contactHash = input.contactHash?.trim() || null;
  const phoneHash = input.phoneHash?.trim() || null;
  if (!contactHash && !phoneHash) return { ok: false, reason: "hash_required" };
  const id = input.id?.trim() || `career_ref_${randomUUID()}`;
  const nowDate = new Date(input.nowMs ?? new RealClock().now());
  return withAppScope(sql, "career", async tx => {
    await tx`
      insert into platform.career_external_referrals (
        id, app_id, city, referrer_member_id, contact_hash, phone_hash, source_platform, created_at, updated_at
      ) values (
        ${id}, 'career', ${input.city.trim().toLowerCase()}, ${input.referrerMemberId ?? null},
        ${contactHash}, ${phoneHash}, ${(input.sourcePlatform ?? "referral").slice(0, 64)}, ${nowDate}, ${nowDate}
      )
      on conflict (id) do update set
        contact_hash = coalesce(excluded.contact_hash, platform.career_external_referrals.contact_hash),
        phone_hash = coalesce(excluded.phone_hash, platform.career_external_referrals.phone_hash),
        updated_at = excluded.updated_at
    `;
    return { ok: true as const, id };
  });
}

export async function convertCareerExternalReferral(
  sql: SQL,
  phoneHash: string,
  memberId: string,
  nowMs = new RealClock().now(),
  contactHashes: readonly string[] = [],
): Promise<CareerReferralConversionResult> {
  const normalizedPhone = phoneHash.trim();
  const extraHashes = [...new Set(contactHashes.map(h => h.trim()).filter(Boolean))];
  if (!normalizedPhone && extraHashes.length === 0) {
    return { convertedReferralIds: [], referrerMemberIds: [] };
  }
  const nowDate = new Date(nowMs);
  return withAppScope(sql, "career", async tx => {
    try {
      const rows = await tx<{ id: string; referrer_member_id: string | null }[]>`
        update platform.career_external_referrals
        set converted_member_id = ${memberId},
            updated_at = ${nowDate}
        where app_id = 'career'
          and converted_member_id is null
          and (
            (${normalizedPhone.length > 0} and phone_hash = ${normalizedPhone})
            or (${extraHashes.length > 0} and contact_hash = any(${tx.array(extraHashes, "TEXT")}))
          )
        returning id, referrer_member_id
      `;
      return {
        convertedReferralIds: rows.map(r => r.id),
        referrerMemberIds: [...new Set(rows.map(r => r.referrer_member_id).filter((v): v is string => Boolean(v)))],
      };
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "42P01") return { convertedReferralIds: [], referrerMemberIds: [] };
      throw err;
    }
  });
}

export async function purgeExpiredProspects(
  sql: SQL,
  nowMs: number
): Promise<{ purgedProspects: number; purgedTombstones: number }> {
  const nowDate = new Date(nowMs);
  const ttlSuppressionUntil = new Date(nowMs + prospectExpirySuppressionDays * DAY);
  return withProspectWriteScope(sql, async tx => {
    const expired = await tx<{
      id: string;
      city: string;
      dedupe_hash: string;
      phone_hash: string | null;
      consent_state: ExternalProspectConsentState;
      red_flagged: boolean;
    }[]>`
      select id, city, dedupe_hash, phone_hash, consent_state, red_flagged
      from platform.external_prospects
      where expires_at <= ${nowDate}
        or created_at <= ${prospectConsentCutoff(tx, nowMs)}
        or red_flagged = true
        or consent_state in ('declined', 'stopped', 'banned')
    `;
    for (const row of expired) {
      const permanent = row.red_flagged || row.consent_state === "declined" || row.consent_state === "stopped" || row.consent_state === "banned";
      const reason: SuppressionReason = row.red_flagged
        ? "red_flag"
        : row.consent_state === "declined"
          ? "declined"
          : row.consent_state === "stopped" || row.consent_state === "banned"
            ? "stopped"
            : "expired";
      await tx`
        insert into platform.external_prospect_suppressions
          (city, dedupe_hash, phone_hash, reason, suppress_until, permanent)
        values (
          ${row.city}, ${row.dedupe_hash}, ${row.phone_hash}, ${reason},
          ${permanent ? null : ttlSuppressionUntil}, ${permanent}
        )
        on conflict (dedupe_hash) do update set
          phone_hash = coalesce(excluded.phone_hash, platform.external_prospect_suppressions.phone_hash),
          permanent = platform.external_prospect_suppressions.permanent or excluded.permanent,
          suppress_until = case
            when platform.external_prospect_suppressions.permanent or excluded.permanent then null
            else greatest(coalesce(platform.external_prospect_suppressions.suppress_until, excluded.suppress_until), excluded.suppress_until)
          end
      `;
    }
    let purgedProspects = 0;
    if (expired.length) {
      const ids = expired.map(r => r.id);
      const deleted = await tx<{ id: string }[]>`
        delete from platform.external_prospects
        where id = any(${tx.array(ids, "TEXT")})
        returning id
      `;
      purgedProspects = deleted.length;
    }
    const deletedTombstones = await tx<{ dedupe_hash: string }[]>`
      delete from platform.external_prospect_suppressions
      where permanent = false and suppress_until is not null and suppress_until <= ${nowDate}
      returning dedupe_hash
    `;
    return { purgedProspects, purgedTombstones: deletedTombstones.length };
  });
}

export async function upsertSourcingTicket(
  sql: SQL,
  appId: AppId,
  ticket: UpsertSourcingTicketInput
): Promise<{ ok: true; id: string } | { ok: false; reason: "forbidden_app" | "quality_gate_failed" | "invalid_transition" }> {
  const targetApp = ticket.appId ?? appId;
  if (
    (ticket.appId && ticket.appId !== appId) ||
    isCareerDomain(targetApp) ||
    (ticket.state === "warm_invite" && !canReadExternalProspectInApp(appCodeOf(targetApp)))
  ) {
    return { ok: false, reason: "forbidden_app" };
  }
  const normalizedCity = ticket.city.trim().toLowerCase();
  if (ticket.state === "warm_invite") {
    const gate = ticket.warmInviteGate;
    if (!gate || !canInviteExternalProspectToNetwork(gate)) {
      return { ok: false, reason: "quality_gate_failed" };
    }
    const nowMs = ticket.nowMs ?? new RealClock().now();
    const at = new Date(nowMs);
    return withProspectWriteScope(sql, async tx => {
      await tx`select set_config('app.age_as_of', ${at.toISOString()}, true)`;
      const [result] = await tx<{ matched: boolean; id: string | null }[]>`
        with target as (
          select id, member_id, prospect_id, prospect_dedupe_hash
          from platform.external_sourcing_tickets
          where id = ${ticket.id} and state = 'quality_gate' and prospect_id is not null
            and city = ${normalizedCity} and app_id = ${targetApp} and member_id = ${ticket.memberId}
            and assigned_persona_id = ${ticket.assignedPersonaId}
            and (${ticket.prospectId ?? null}::text is null or prospect_id = ${ticket.prospectId ?? null})
            and (${ticket.prospectDedupeHash ?? null}::text is null or prospect_dedupe_hash = ${ticket.prospectDedupeHash ?? null})
          for update
        ), claimed as (
          update platform.external_prospects
          set invite_attempts = 1
          from target
          where platform.external_prospects.id = target.prospect_id
            and platform.external_prospects.city = ${normalizedCity}
            and platform.external_prospects.assigned_persona_id = ${ticket.assignedPersonaId}
            and (target.prospect_dedupe_hash is null or platform.external_prospects.dedupe_hash = target.prospect_dedupe_hash)
            and stated_age = ${gate.statedAge} and invite_attempts = 0
            and not held and not red_flagged and converted_member_id is null
            and consent_state not in ('declined', 'stopped', 'banned')
            and expires_at > ${at} and created_at > ${prospectConsentCutoff(tx, nowMs)}
            and (phone_hash is null or not platform.is_suppressed_phone_hash(phone_hash))
            and not exists (
              select 1 from platform.external_prospect_suppressions tombstone
              where tombstone.dedupe_hash = platform.external_prospects.dedupe_hash
                and (tombstone.permanent or tombstone.suppress_until > ${at})
            )
            and not exists (
              select 1 from platform.bans b
              where platform.external_prospects.phone_hash is not null
                and b.phone_hash = platform.external_prospects.phone_hash
            )
            and not exists (
              select 1 from platform.people p
              where platform.external_prospects.phone_hash is not null
                and p.phone_hash = platform.external_prospects.phone_hash
                and p.deleted_at is null
            )
            and not exists (
              select 1 from platform.phone_identities ph
              join platform.people p on p.id = ph.person_id
              where platform.external_prospects.phone_hash is not null
                and p.phone_hash = platform.external_prospects.phone_hash
                and ph.hold is not null
            )
            and not exists (
              select 1 from platform.age_floor f
              where platform.external_prospects.phone_hash is not null
                and f.phone_hash = platform.external_prospects.phone_hash
                and (
                  f.lowest_age < 18
                  or (
                    f.birth_youngest is not null
                    and (to_char((${at} at time zone 'UTC') - interval '12 hours', 'YYYYMMDD')::int - f.birth_youngest) / 10000 < 18
                  )
                )
            )
            and not exists (
              select 1 from network.members m
              left join platform.matching_ages ma on ma.app_id = m.app_id and ma.member_id = m.id
              left join platform.people p on p.id = m.person_id
              left join platform.age_floor mf on mf.phone_hash = p.phone_hash
              left join platform.memberships ms on ms.app_id = m.app_id and ms.member_id = m.id
              where m.app_id = ${targetApp} and m.id = target.member_id
                and (
                  m.account_status <> 'active'
                  or m.opted_out
                  or (m.age is not null and m.age < 18)
                  or (ma.age is not null and ma.age < 18)
                  or coalesce(ma.banned, false)
                  or coalesce(ma.staff_held, false)
                  or coalesce(ma.report_held, false)
                  or ma.minor_signal_at is not null
                  or coalesce(ma.age_check_failed, false)
                  or (m.person_id is not null and (p.id is null or p.deleted_at is not null))
                  or (
                    p.birth_lower is not null and p.birth_upper is not null and p.birth_lower >= p.birth_upper
                  )
                  or (
                    mf.birth_lower is not null and mf.birth_upper is not null and mf.birth_lower >= mf.birth_upper
                  )
                  or (
                    p.birth_lower is not null and p.birth_upper is not null
                    and mf.birth_lower is not null and mf.birth_upper is not null
                    and greatest(p.birth_lower, mf.birth_lower) >= least(p.birth_upper, mf.birth_upper)
                  )
                  or ms.state in ('removed', 'restricted')
                  or ms.left_at is not null
                  or ms.review is not null
                  or (m.person_id is not null and exists (
                    select 1 from platform.phone_identities ph
                    where ph.person_id = m.person_id and ph.hold is not null
                  ))
                  or (m.person_id is not null and exists (
                    select 1 from platform.person_safety_quarantine q
                    where q.person_id = m.person_id::text and q.active = true and q.cleared_at is null
                  ))
                  or (m.person_id is not null and exists (
                    select 1 from platform.age_check_carryovers ac
                    where ac.person_id = m.person_id
                  ))
                  or exists (
                    select 1 from network.facets f
                    where f.app_id = m.app_id and f.member_id = m.id
                      and f.source = 'staff' and f.status = 'confirmed'
                      and 'verify:age:fail' = any(f.tags)
                  )
                )
            )
          returning target.id
        ), invited as (
          update platform.external_sourcing_tickets
          set state = 'warm_invite', updated_at = ${at}
          from claimed
          where platform.external_sourcing_tickets.id = claimed.id
          returning platform.external_sourcing_tickets.id
        )
        select exists(select 1 from target) as matched, (select id from invited) as id
      `;
      if (result?.id) return { ok: true, id: result.id };
      return { ok: false, reason: result?.matched ? "quality_gate_failed" : "invalid_transition" };
    });
  }
  const nowRef = ticket.nowMs !== undefined ? new Date(ticket.nowMs) : null;
  const savedId = await withAppScope(sql, "love", async tx => {
    const [existing] = await tx<{
      id: string;
      app_id: string;
      member_id: string;
      city: string;
      state: ExternalSourcingState;
    }[]>`
      select id, app_id, member_id, city, state
      from platform.external_sourcing_tickets
      where id = ${ticket.id}
      for update
    `;
    if (!existing) {
      const [inserted] = await tx<{ id: string }[]>`
        insert into platform.external_sourcing_tickets (
          id, city, app_id, member_id, prospect_id, prospect_dedupe_hash,
          assigned_persona_id, review_item_id, booked_opportunity_id,
          state, off_app_sms_opted_in, venue_id, closed_reason, updated_at
        ) values (
          ${ticket.id}, ${normalizedCity}, ${targetApp}, ${ticket.memberId},
          ${ticket.prospectId ?? null}, ${ticket.prospectDedupeHash ?? null},
          ${ticket.assignedPersonaId}, ${ticket.reviewItemId ?? null}, ${ticket.bookedOpportunityId ?? null},
          ${ticket.state}, ${ticket.offAppSmsOptedIn === true}, ${ticket.venueId ?? null},
          ${ticket.closedReason ?? null}, coalesce(${nowRef}::timestamptz, now())
        )
        returning id
      `;
      return inserted?.id;
    }
    if (existing.app_id !== targetApp || existing.member_id !== ticket.memberId || existing.city !== normalizedCity) {
      return undefined;
    }
    if (existing.state === "closed") {
      return ticket.state === "closed" ? existing.id : undefined;
    }
    if (existing.state === "warm_invite") {
      if (ticket.state !== "closed") return undefined;
      const [closed] = await tx<{ id: string }[]>`
        update platform.external_sourcing_tickets
        set state = 'closed',
            closed_reason = ${ticket.closedReason ?? null},
            updated_at = coalesce(${nowRef}::timestamptz, now())
        where id = ${ticket.id} and app_id = ${targetApp} and state = 'warm_invite'
        returning id
      `;
      return closed?.id;
    }
    if (ticket.state !== existing.state && !ALLOWED_SOURCING_TRANSITIONS[existing.state].includes(ticket.state)) {
      return undefined;
    }
    const [updated] = await tx<{ id: string }[]>`
      update platform.external_sourcing_tickets
      set prospect_id = coalesce(${ticket.prospectId ?? null}, prospect_id),
          prospect_dedupe_hash = coalesce(${ticket.prospectDedupeHash ?? null}, prospect_dedupe_hash),
          assigned_persona_id = ${ticket.assignedPersonaId},
          review_item_id = coalesce(${ticket.reviewItemId ?? null}, review_item_id),
          booked_opportunity_id = coalesce(${ticket.bookedOpportunityId ?? null}, booked_opportunity_id),
          state = ${ticket.state},
          off_app_sms_opted_in = ${ticket.offAppSmsOptedIn === true},
          venue_id = coalesce(${ticket.venueId ?? null}, venue_id),
          closed_reason = ${ticket.closedReason ?? null},
          updated_at = coalesce(${nowRef}::timestamptz, now())
      where id = ${ticket.id} and app_id = ${targetApp}
      returning id
    `;
    return updated?.id;
  });
  if (!savedId) {
    return { ok: false, reason: "invalid_transition" };
  }
  return { ok: true, id: savedId };
}

function mapSourcingTicketRow(r: Record<string, unknown>): StoredExternalSourcingTicket {
  return {
    id: String(r.id),
    city: String(r.city),
    appId: String(r.app_id) as AppId,
    memberId: String(r.member_id),
    prospectId: r.prospect_id ? String(r.prospect_id) : null,
    prospectDedupeHash: r.prospect_dedupe_hash ? String(r.prospect_dedupe_hash) : null,
    assignedPersonaId: String(r.assigned_persona_id),
    reviewItemId: r.review_item_id ? String(r.review_item_id) : null,
    bookedOpportunityId: r.booked_opportunity_id ? String(r.booked_opportunity_id) : null,
    state: String(r.state) as ExternalSourcingState,
    offAppSmsOptedIn: r.off_app_sms_opted_in === true,
    venueId: r.venue_id ? String(r.venue_id) : null,
    closedReason: r.closed_reason ? String(r.closed_reason) : null,
    createdAt: toMs(r.created_at as string | number | Date | null | undefined, 0),
    updatedAt: toMs(r.updated_at as string | number | Date | null | undefined, 0),
  };
}

export async function listSourcingTickets(
  sql: SQL,
  appId: AppId,
  opts: { city?: string; state?: ExternalSourcingState; limit?: number } = {},
): Promise<StoredExternalSourcingTicket[]> {
  if (isCareerDomain(appId)) return [];
  const normalizedCity = opts.city?.trim().toLowerCase() || null;
  const limit = Math.max(1, Math.min(200, opts.limit ?? 100));
  return withAppScope(sql, "love", async tx => {
    const rows = await tx`
      select *
      from platform.external_sourcing_tickets
      where app_id = ${appId}
        and (${normalizedCity}::text is null or city = ${normalizedCity})
        and (${opts.state ?? null}::text is null or state = ${opts.state ?? null})
      order by updated_at desc, id asc
      limit ${limit}
    `;
    return rows.map(mapSourcingTicketRow);
  });
}

export async function getSourcingTicket(
  sql: SQL,
  appId: AppId,
  ticketId: string,
): Promise<StoredExternalSourcingTicket | null> {
  if (isCareerDomain(appId)) return null;
  return withAppScope(sql, "love", async tx => {
    const [row] = await tx`
      select *
      from platform.external_sourcing_tickets
      where app_id = ${appId} and id = ${ticketId}
      limit 1
    `;
    return row ? mapSourcingTicketRow(row) : null;
  });
}

export const SOURCING_DEMAND_K_ANONYMITY_FLOOR = 5;

export async function getAnonymizedSourcingDemand(
  sql: SQL,
  city?: string,
  options?: { minK?: number },
): Promise<AnonymizedSourcingDemandEntry[]> {
  const normalizedCity = city?.trim().toLowerCase() || null;
  const kFloor = Math.max(
    SOURCING_DEMAND_K_ANONYMITY_FLOOR,
    Math.floor(options?.minK ?? SOURCING_DEMAND_K_ANONYMITY_FLOOR),
  );

  // Read open ticket buckets under the love-firewalled scope (career is strictly excluded),
  // then evaluate member age/hold eligibility and facets inside each ticket's own app RLS scope
  // so friendship and ntwrk demand is never hidden by a hardcoded "love" network RLS context.
  const ticketRows = await withAppScope(sql, "love", async tx => {
    return tx<{ city: string; app_id: AppId; member_id: string }[]>`
      select distinct city, app_id, member_id
      from platform.external_sourcing_tickets
      where state <> 'closed'
        and app_id in ('love', 'friendship', 'ntwrk')
        and (${normalizedCity}::text is null or city = ${normalizedCity})
    `;
  });
  if (ticketRows.length === 0) return [];

  const bucketsByApp = new Map<AppId, Map<string, Set<string>>>();
  for (const row of ticketRows) {
    if (isCareerDomain(row.app_id)) continue;
    let byCity = bucketsByApp.get(row.app_id);
    if (!byCity) {
      byCity = new Map();
      bucketsByApp.set(row.app_id, byCity);
    }
    let members = byCity.get(row.city);
    if (!members) {
      members = new Set();
      byCity.set(row.city, members);
    }
    members.add(row.member_id);
  }

  const out: AnonymizedSourcingDemandEntry[] = [];
  for (const [appId, byCity] of bucketsByApp) {
    const candidateCities = [...byCity.entries()].filter(([, members]) => members.size >= kFloor);
    if (candidateCities.length === 0) continue;
    const allCandidateIds = [...new Set(candidateCities.flatMap(([, members]) => [...members]))];

    await withAppScope(sql, appId, async tx => {
      const eligibleRows = await tx<{ member_id: string }[]>`
        select m.id as member_id
        from network.members m
        left join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
        where m.app_id = ${appId}
          and m.id = any(${tx.array(allCandidateIds, "TEXT")})
          and m.account_status = 'active'
          and not m.opted_out
          and coalesce(a.age, m.age, 0) >= 18
          and a.minor_signal_at is null
          and not coalesce(a.banned, false)
          and not coalesce(a.staff_held, false)
          and not coalesce(a.report_held, false)
          and not (
            greatest(a.birth_lower, a.floor_birth_lower) is not null
            and least(a.birth_upper, a.floor_birth_upper) is not null
            and greatest(a.birth_lower, a.floor_birth_lower) >= least(a.birth_upper, a.floor_birth_upper)
          )
      `;
      const eligibleSet = new Set(eligibleRows.map(r => r.member_id));

      for (const [bucketCity, rawMembers] of candidateCities) {
        const eligibleMembers = [...rawMembers].filter(id => eligibleSet.has(id));
        if (eligibleMembers.length < kFloor) continue;

        const desireLane = appId === "love" ? "soulmate_dating" : appId === "friendship" ? "ideal_friends" : "elite_serendipity";
        const tagRows = await tx<{ tag: string }[]>`
          select t.tag, count(distinct f.member_id)::int as cnt
          from network.facets f
          cross join lateral unnest(f.tags) as t(tag)
          where f.app_id = ${appId}
            and f.member_id = any(${tx.array(eligibleMembers, "TEXT")})
            and f.status = 'confirmed'
            and f.privacy_scope in ('matchable', 'shareable')
          group by t.tag
          having count(distinct f.member_id) >= ${kFloor}
          order by cnt desc, t.tag asc
          limit 8
        `.catch(() => [] as Array<{ tag: string }>);

        out.push({
          city: bucketCity,
          appId,
          desireLane,
          openTicketCount: eligibleMembers.length,
          topTags: tagRows.map(t => t.tag).filter(t => t.length > 0 && t.length <= 40),
        });
      }
    });
  }

  out.sort((a, b) => (b.openTicketCount - a.openTicketCount) || a.city.localeCompare(b.city) || a.appId.localeCompare(b.appId));
  return out;
}

export async function listCompletedExternalEventPostInviteCandidates(
  sql: SQL,
  appId: AppId,
  nowMs: number,
  limit = 25,
): Promise<CompletedEventPostInviteCandidate[]> {
  const nowDate = new Date(nowMs);
  const rows = await sql<{
    rsvp_id: string;
    event_id: string;
    app_id: AppId;
    city: string;
    title: string;
    venue_name: string | null;
    anchor_member_id: string | null;
    guest_external_id: string;
    first_name: string;
    stated_age: number;
    network_vouched: boolean;
    safety_flag: boolean;
    invite_attempts: number;
  }[]>`
    select
      r.id as rsvp_id,
      e.id as event_id,
      e.app_id,
      e.city,
      e.title,
      v.name as venue_name,
      e.anchor_member_id,
      r.guest_external_id,
      r.first_name,
      r.stated_age,
      r.network_vouched,
      r.safety_flag,
      r.invite_attempts
    from platform.external_event_rsvps r
    join platform.external_events e on e.id = r.event_id
    left join platform.venues v on v.id = e.venue_id
    where e.app_id = ${appId}
      and (e.status = 'completed' or (e.status in ('published', 'active') and e.end_at <= ${nowDate}))
      and r.status in ('approved', 'attended')
      and r.network_vouched = true
      and r.safety_flag = false
      and r.invite_attempts = 0
      and r.invited_at is null
      and r.stated_age >= 18
    order by e.end_at desc, r.created_at asc
    limit ${Math.max(1, Math.min(100, limit))}
  `;
  return rows.map(r => ({
    rsvpId: r.rsvp_id,
    eventId: r.event_id,
    appId: r.app_id,
    city: r.city,
    eventTitle: r.title,
    venueName: r.venue_name ?? "the venue",
    anchorMemberId: r.anchor_member_id,
    guestExternalId: r.guest_external_id,
    firstName: r.first_name,
    statedAge: Number(r.stated_age),
    networkVouched: r.network_vouched === true,
    safetyFlag: r.safety_flag === true,
    inviteAttempts: Number(r.invite_attempts ?? 0),
  }));
}

export async function markExternalEventRsvpInvited(
  sql: SQL,
  rsvpId: string,
  nowMs: number,
): Promise<boolean> {
  const nowDate = new Date(nowMs);
  const rows = await sql<{ id: string }[]>`
    update platform.external_event_rsvps
    set invite_attempts = 1,
        invited_at = ${nowDate},
        updated_at = ${nowDate}
    where id = ${rsvpId}
      and invite_attempts = 0
      and invited_at is null
      and network_vouched = true
      and safety_flag = false
    returning id
  `;
  return rows.length > 0;
}

export async function cityReadinessSnapshot(
  sql: SQL,
  city?: string
): Promise<CityReadinessEntry[]> {
  const normalizedCity = city?.trim().toLowerCase();
  const [cities, venueCounts, personaCounts, eventCounts, networkRows] = await Promise.all([
    sql<{ id: string; name: string; tz: string; launch_status: CityLaunchStatus }[]>`
      select id, name, tz, launch_status
      from platform.cities
      where (${normalizedCity ?? null}::text is null or id = ${normalizedCity ?? null})
      order by id
    `,
    sql<{ city: string; active_venues: number; all_ages_venues: number }[]>`
      select city,
             count(*) filter (where status = 'active')::int as active_venues,
             count(*) filter (where status = 'active' and all_ages = true)::int as all_ages_venues
      from platform.venues
      where (${normalizedCity ?? null}::text is null or city = ${normalizedCity ?? null})
      group by city
    `,
    sql<{ city: string; active_personas: number; suspended_personas: number }[]>`
      select city,
             count(*) filter (where status = 'active')::int as active_personas,
             count(*) filter (where status = 'suspended')::int as suspended_personas
      from platform.matchmaker_personas
      where (${normalizedCity ?? null}::text is null or city = ${normalizedCity ?? null})
      group by city
    `,
    sql<{ city: string; published_events: number }[]>`
      select city,
             count(*) filter (where status in ('published', 'active'))::int as published_events
      from platform.external_events
      where (${normalizedCity ?? null}::text is null or city = ${normalizedCity ?? null})
      group by city
    `,
    sql<{ city: string; id: string }[]>`
      select city, id
      from platform.networks
      where (${normalizedCity ?? null}::text is null or city = ${normalizedCity ?? null})
      order by id
    `,
  ]);

  const venuesByCity = new Map(venueCounts.map(r => [r.city, r]));
  const personasByCity = new Map(personaCounts.map(r => [r.city, r]));
  const eventsByCity = new Map(eventCounts.map(r => [r.city, Number(r.published_events)]));
  const networksByCity = new Map<string, string[]>();
  for (const r of networkRows) {
    const list = networksByCity.get(r.city) ?? [];
    list.push(r.id);
    networksByCity.set(r.city, list);
  }

  return cities.map(c => ({
    city: c.id,
    name: c.name,
    tz: c.tz,
    launchStatus: c.launch_status,
    activeVenues: Number(venuesByCity.get(c.id)?.active_venues ?? 0),
    allAgesVenues: Number(venuesByCity.get(c.id)?.all_ages_venues ?? 0),
    activeMatchmakers: Number(personasByCity.get(c.id)?.active_personas ?? 0),
    suspendedMatchmakers: Number(personasByCity.get(c.id)?.suspended_personas ?? 0),
    publishedExternalEvents: eventsByCity.get(c.id) ?? 0,
    activeNetworks: networksByCity.get(c.id) ?? [],
  }));
}

export class PgMeetupStore {
  constructor(readonly sql: SQL, private readonly clock: Clock = new RealClock()) {}

  listActiveVenues(city: string) {
    return listActiveVenues(this.sql, city);
  }
  venueCatalogSnapshot(city: string, bookedBackupIds: readonly string[]) {
    return venueCatalogSnapshot(this.sql, city, bookedBackupIds);
  }
  listVenues(city?: string, status?: VenueStatus) {
    return listVenues(this.sql, city, status);
  }
  upsertVenue(venue: VenueRecord) {
    return upsertVenue(this.sql, venue);
  }
  updateVenueStatus(venueId: string, status: VenueStatus, reason?: string) {
    return updateVenueStatus(this.sql, venueId, status, reason);
  }
  recordVenueVisit(
    appId: AppId,
    venueId: string,
    memberId: string,
    opportunityId: string | null,
    visitedAt: number,
    opts?: { id?: string; sentiment?: string; issues?: string[]; closedReport?: boolean }
  ) {
    return recordVenueVisit(this.sql, appId, venueId, memberId, opportunityId, visitedAt, opts);
  }
  recordVenueRejection(appId: AppId, venueId: string, memberId: string, reason: string, rejectedAt: number) {
    return recordVenueRejection(this.sql, appId, venueId, memberId, reason, rejectedAt);
  }
  listMemberVenueHistory(appId: AppId, memberIds: readonly string[]) {
    return listMemberVenueHistory(this.sql, appId, memberIds);
  }
  reserveVenueConcurrentHold(input: ReserveVenueConcurrentHoldInput) {
    return reserveVenueConcurrentHold(this.sql, input);
  }
  releaseVenueConcurrentHold(opportunityId: string) {
    return releaseVenueConcurrentHold(this.sql, opportunityId);
  }
  releaseExpiredVenueHolds(nowMs: number) {
    return releaseExpiredVenueHolds(this.sql, nowMs);
  }
  activeVenueConcurrentHeadcount(venueId: string, windowStart: number, windowEnd: number) {
    return activeVenueConcurrentHeadcount(this.sql, venueId, windowStart, windowEnd);
  }
  activeVenueConcurrentHeadcounts(venueIds: readonly string[], windowStart: number, windowEnd: number) {
    return activeVenueConcurrentHeadcounts(this.sql, venueIds, windowStart, windowEnd);
  }
  upsertMeetupArrival(appId: AppId, arrival: MeetupArrivalInput) {
    return upsertMeetupArrival(this.sql, appId, arrival);
  }
  listExternalEvents(appId: AppId, city?: string, status?: ExternalEventStatus) {
    return listExternalEvents(this.sql, appId, city, status);
  }
  findExternalEventByExternalId(platform: ExternalEventDbPlatform, externalEventId: string) {
    return findExternalEventByExternalId(this.sql, platform, externalEventId);
  }
  upsertExternalEvent(event: UpsertExternalEventInput) {
    return upsertExternalEvent(this.sql, event);
  }
  reviewExternalEvent(appId: AppId, eventId: string, approved: boolean, reviewer: string) {
    return reviewExternalEvent(this.sql, appId, eventId, approved, reviewer);
  }
  publishExternalEvent(appId: AppId, eventId: string, clockMs: number) {
    return publishExternalEvent(this.sql, appId, eventId, clockMs);
  }
  setExternalEventProviderIds(appId: AppId, eventId: string, externalEventId: string, externalUrl: string | null | undefined, clockMs: number) {
    return setExternalEventProviderIds(this.sql, appId, eventId, externalEventId, externalUrl, clockMs);
  }
  listConfirmedExternalEventParticipants(appId: AppId, eventId: string) {
    return listConfirmedExternalEventParticipants(this.sql, appId, eventId);
  }
  listActiveMeetupExternalEvents(clockMs: number) {
    return listActiveMeetupExternalEvents(this.sql, clockMs);
  }
  handleExternalEventAnchorDrop(appId: AppId, droppedMemberId: string, clockMs: number) {
    return handleExternalEventAnchorDrop(this.sql, appId, droppedMemberId, clockMs);
  }
  recordExternalEventRsvp(rsvp: RecordExternalEventRsvpInput) {
    return recordExternalEventRsvp(this.sql, rsvp);
  }
  sweepExternalEventT24Quorum(clockMs: number, accountsFor: (tx: SQL) => Accounts) {
    return sweepExternalEventT24Quorum(this.sql, clockMs, accountsFor);
  }
  listMatchmakerPersonas(city?: string, appId?: AppId) {
    return listMatchmakerPersonas(this.sql, city, appId);
  }
  updateMatchmakerPersonaStatus(personaId: string, status: PersonaHealthStatus, reason?: string, appId?: AppId) {
    return updateMatchmakerPersonaStatus(this.sql, personaId, status, reason, appId);
  }
  upsertExternalProspect(appId: AppId, prospect: UpsertExternalProspectInput) {
    return upsertExternalProspect(this.sql, appId, prospect, this.clock.now());
  }
  listEligibleExternalProspects(city: string, appId: AppId, nowMs = this.clock.now(), opts?: { maxRecontacts?: number; limit?: number }) {
    return listEligibleExternalProspects(this.sql, city, appId, nowMs, opts);
  }
  convertExternalProspectByPhoneHash(phoneHash: string, memberId: string, appId: AppId, nowMs = this.clock.now(), contactHashes: readonly string[] = []) {
    return convertExternalProspectByPhoneHash(this.sql, phoneHash, memberId, appId, nowMs, contactHashes);
  }
  upsertCareerExternalReferral(input: Parameters<typeof upsertCareerExternalReferral>[1]) {
    return upsertCareerExternalReferral(this.sql, { ...input, nowMs: input.nowMs ?? this.clock.now() });
  }
  convertCareerExternalReferral(phoneHash: string, memberId: string, nowMs = this.clock.now(), contactHashes: readonly string[] = []) {
    return convertCareerExternalReferral(this.sql, phoneHash, memberId, nowMs, contactHashes);
  }
  listSourcingTickets(appId: AppId, opts?: { city?: string; state?: ExternalSourcingState; limit?: number }) {
    return listSourcingTickets(this.sql, appId, opts);
  }
  getSourcingTicket(appId: AppId, ticketId: string) {
    return getSourcingTicket(this.sql, appId, ticketId);
  }
  getAnonymizedSourcingDemand(city?: string, options?: { minK?: number }) {
    return getAnonymizedSourcingDemand(this.sql, city, options);
  }
  listCompletedExternalEventPostInviteCandidates(appId: AppId, nowMs = this.clock.now(), limit = 25) {
    return listCompletedExternalEventPostInviteCandidates(this.sql, appId, nowMs, limit);
  }
  markExternalEventRsvpInvited(rsvpId: string, nowMs = this.clock.now()) {
    return markExternalEventRsvpInvited(this.sql, rsvpId, nowMs);
  }
  suppressExternalProspect(
    dedupeHash: string,
    phoneHash: string | null | undefined,
    city: string,
    reason: SuppressionReason,
    suppressUntil?: number | null
  ) {
    return suppressExternalProspect(this.sql, dedupeHash, phoneHash, city, reason, suppressUntil);
  }
  isPhoneHashSuppressed(phoneHash: string | null | undefined) {
    return isPhoneHashSuppressed(this.sql, phoneHash);
  }
  purgeExpiredProspects(nowMs: number) {
    return purgeExpiredProspects(this.sql, nowMs);
  }
  upsertSourcingTicket(appId: AppId, ticket: UpsertSourcingTicketInput) {
    return upsertSourcingTicket(this.sql, appId, { ...ticket, nowMs: ticket.nowMs ?? this.clock.now() });
  }
  countOpenSourcingTickets(appId: AppId, memberId: string) {
    return countOpenSourcingTickets(this.sql, appId, memberId);
  }
  cityReadinessSnapshot(city?: string) {
    return cityReadinessSnapshot(this.sql, city);
  }
}
