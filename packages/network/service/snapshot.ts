// The WorldSnapshot the Network reads (ctx.snapshot()), built from the `network` Postgres schema:
// members, facets, intents, presence, edges and the opportunities of the last 30 days. The
// production service (service.ts) and the Observatory's shadow engine runs (observatory
// src/sources/real.ts) use this one builder, so both see the same members. It never reads
// network.channel_identities (phones and emails).
import type { SQL } from "@thenetwork/core/runtime/postgres";
import {
  ADULT_AGE, canBeMatched, DAY, isAppId, isCareerDomain, isCity, temporaryPresenceWindow,
  type City, type Edge, type EdgeType, type ExchangeCategory, type ExchangeItem, type ExchangeItemStatus, type ExchangeMode, type ExchangeSide, type ExchangeSubCategory, type Facet, type Intent, type Member, type MemberId, type MemberWorkModes, type ParticipationState,
  type Presence, type Proposal, type QualitySignals, type ReliabilityEvidence, type StructuredTagRecord, type TagFacetSlug, type TagFilterMode, type TagPolarity, type TagPrivacyScope, type TagProvenance, type VampireTelemetry, type WorldSnapshot,
} from "@thenetwork/core";
import { isVoipLineType } from "@thenetwork/platform/accounts";

import { participationOverride, participationWindowModeKnown, validWindow, windowIsActive } from "@thenetwork/core/rules/participationWindow";
import { presenceWindowCurrentOrFuture } from "@thenetwork/core/rules/travelPresence";
import { durableStaffHoldSnapshotStatus, staffBanSnapshotStatus } from "@thenetwork/core/rules/staffSafetyService";
import type { SetStateRequest } from "@thenetwork/core/svc/contract";
import { careerSeats } from "@thenetwork/engine";
import { earliestDayKeyOf } from "../../core/src/birth-date.ts";
import { birthDateExact, effectiveAge, effectiveBirthKey, readingsConflict, type BirthReadings } from "@thenetwork/core/rules/memberAge";
import { mergeAgeReadings } from "@thenetwork/core/rules/siteEnrollment";
import { readPublicEvents } from "./public-events.ts";
import { teenFriendApp } from "@thenetwork/core/rules/matchLane";

/** Static SQL-only purpose fence for automated inputs; never interpolate a caller-provided identifier. */
export function automatedFacetPredicate(sql: SQL, memberJoin = false) {
  return memberJoin
    ? sql`(f.source is null or f.source not in ('gmail','google_calendar')) and f.id not like 'source-suggestion:%'`
    : sql`(source is null or source not in ('gmail','google_calendar')) and id not like 'source-suggestion:%'`;
}

/** Effective participation comes from the canonical member row and Clock only. */
export function effectiveParticipation(row: {participation_state: ParticipationState; participation_window?: unknown; opted_out?: boolean}, now: number): {
  state: ParticipationState; window: Pick<SetStateRequest,"state"|"from"|"until"|"note"> | null; active: boolean;
} {
  const raw = row.participation_window;
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string,unknown> : null;
  const parseBound = (v: unknown) => v === null ? null : typeof v === "string" ? Date.parse(v) : NaN;
  const from = parseBound(value?.from);
  const until = parseBound(value?.until);
  const valid = value && typeof value.state === "string" && participationWindowModeKnown(value.state)
    && (from === null || Number.isFinite(from)) && (until === null || Number.isFinite(until))
    && (value.note === null || typeof value.note === "string")
    && validWindow(from !== null, until !== null, from ?? 0, until ?? 0);
  const window = valid ? value as unknown as Pick<SetStateRequest, "state" | "from" | "until" | "note"> : null;
  // spec/participationWindow.md, "A window starts inclusively and ends exclusively"
  const optedOut = !!row.opted_out;
  const active = windowIsActive(optedOut, window !== null, from !== null, until !== null, from ?? 0, until ?? 0, now);
  const override = participationOverride(optedOut, active, window?.state ?? "");
  const state = override === "KeepBase" ? row.participation_state
    : override === "UseNormal" ? "normal" : override === "UseQuiet" ? "quiet" : "paused";
  return { state, window, active };
}

interface BirthRow {
  ab_birth_date?: unknown; ab_birth_lower?: unknown; ab_birth_upper?: unknown; ab_birth_youngest?: unknown;
  ab_floor_birth_lower?: unknown; ab_floor_birth_upper?: unknown; ab_floor_birth_youngest?: unknown;
  ab_birth_exact?: unknown; ab_age_conflict?: unknown;
  ab_teen_pool_barred?: unknown; ab_teen_pool_held?: unknown; ab_signup_minor_cap?: number | null;
}

export interface AgeRow extends BirthRow { matching_age: unknown; age_missing?: unknown }

export const birthColumns = (sql: SQL) => sql`a.birth_date as ab_birth_date, a.birth_lower as ab_birth_lower, a.birth_upper as ab_birth_upper,
  a.birth_youngest as ab_birth_youngest, a.floor_birth_lower as ab_floor_birth_lower, a.floor_birth_upper as ab_floor_birth_upper,
  a.floor_birth_youngest as ab_floor_birth_youngest, a.signup_minor_cap as ab_signup_minor_cap`;

const consoleAgeColumns = (sql: SQL) => sql`a.birth_exact as ab_birth_exact, a.age_conflict as ab_age_conflict,
  a.signup_minor_cap as ab_signup_minor_cap`;

const readingOf = (lower: unknown, upper: unknown, youngest: unknown): BirthReadings | undefined =>
  upper === null || upper === undefined ? undefined : { lower: Number(lower), upper: Number(upper), youngest: Number(youngest) };

function readingsOf(r: BirthRow): BirthReadings | undefined {
  const person = readingOf(r.ab_birth_lower, r.ab_birth_upper, r.ab_birth_youngest);
  const floor = readingOf(r.ab_floor_birth_lower, r.ab_floor_birth_upper, r.ab_floor_birth_youngest);
  return floor ? mergeAgeReadings(person !== undefined, person ?? floor, floor) : person;
}

export function effectiveAgeOf(r: AgeRow, now: number): number | undefined {
  if (r.age_missing === true) return undefined;
  const readings = readingsOf(r);
  if (readings) {
    const age = effectiveAge(readings, earliestDayKeyOf(now));
    return r.ab_signup_minor_cap == null ? age : Math.min(age, r.ab_signup_minor_cap);
  }
  return r.matching_age === null || r.matching_age === undefined ? undefined : Number(r.matching_age);
}

export function birthFieldsOf(r: BirthRow, now: number): Pick<Member, "birthKey" | "birthExact" | "ageConflict" | "teenBarred" | "teenHeld"> & { age?: number } {
  const readings = readingsOf(r);
  if (!readings) {
    if (r.ab_birth_exact === undefined && r.ab_age_conflict === undefined) return {};
    return {
      birthExact: r.ab_birth_exact === true, ageConflict: r.ab_age_conflict === true,
      teenBarred: r.ab_teen_pool_barred === true, teenHeld: r.ab_teen_pool_held === true,
    };
  }
  const key = effectiveBirthKey(readings);
  const birthDate = r.ab_birth_date === null || r.ab_birth_date === undefined ? undefined : Number(r.ab_birth_date);
  return {
    age: effectiveAge(readings, earliestDayKeyOf(now)), birthKey: key,
    birthExact: birthDateExact(birthDate !== undefined, birthDate ?? 0, readings), ageConflict: readingsConflict(readings),
    teenBarred: r.ab_teen_pool_barred === true, teenHeld: r.ab_teen_pool_held === true,
  };
}

export async function effectiveAgesOf(tx: SQL, app: string, memberIds: readonly string[], now: number): Promise<Map<string, number | undefined>> {
  if (memberIds.length === 0) return new Map();
  await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
  const rows = await tx<(AgeRow & { member_id: string })[]>`select a.member_id, a.age as matching_age, ((m.age is null or p.id is null or p.lowest_age is null) and a.birth_date is null and not a.signup_age_observed) as age_missing,
      ${birthColumns(tx)}
    from platform.matching_ages a join network.members m on m.app_id=a.app_id and m.id=a.member_id
    left join platform.people p on p.id=m.person_id
    where a.app_id=${app} and a.member_id in ${tx([...new Set(memberIds)])}`;
  return new Map(rows.map(r => [String(r.member_id), effectiveAgeOf(r, now)]));
}

const CORE_EDGES = new Set<EdgeType>(["invited_by", "vouched_for", "knows", "met", "introduced", "helped", "hosted", "enjoyed", "would_interact_again", "group_only", "avoid", "blocked"]);
const ms = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : undefined);

/** Durable source-suggestion IDs identify accepted profile-learning purpose without changing privacy scope. */
export function facetOf(r: any): Facet & { learningPurpose?: "network_profile_learning_v1" } {
  return {
    id: r.id, memberId: r.member_id, kind: r.kind, value: r.value, tags: r.tags ?? [], scope: r.privacy_scope, provenance: r.provenance,
    confidence: r.confidence, validFrom: ms(r.valid_from), validTo: ms(r.valid_to), ...(r.source ? { source: r.source } : {}),
    ...(r.sensitive ? { sensitive: r.sensitive } : {}), ...(r.provenance === "inferred" ? { inferred: true } : {}),
    ...(isAppId(r.app_id) ? { app: r.app_id } : {}),
    ...(r.observed_at ? { observedAt: ms(r.observed_at) } : {}), confirmedByMember: r.status === "confirmed",
    ...(typeof r.id === "string" && r.id.startsWith("source-suggestion:") && ["gmail", "google_calendar"].includes(r.source)
      ? { learningPurpose: "network_profile_learning_v1" as const } : {}),
  };
}

export function intentOf(r: any): Intent {
  return {
    id: r.id, memberId: r.member_id, objective: r.objective, category: r.category, details: r.details ?? undefined,
    desiredPeople: r.desired_people ?? undefined, horizonDays: r.horizon_days, status: r.status, createdAt: ms(r.created_at) ?? 0,
    ...(isAppId(r.app_id) ? { app: r.app_id } : {}),
  };
}

export function presenceOf(r: any): Presence {
  return { memberId: r.member_id, city: r.city, type: r.type, areas: r.areas ?? [], ...(r.from_at ? { from: ms(r.from_at) } : {}), ...(r.to_at ? { to: ms(r.to_at) } : {}) };
}

interface SnapshotMemberRow extends AgeRow {
  id: string; person_id: string | null; name: string; home_city: Member["homeCity"]; home_area?: string | null; prefs: Member["prefs"]; account_status: string; canonical_banned: boolean | null;
  age_check_failed: boolean; age_check_passed: boolean;
  safety_held: boolean | null; matured_signup: boolean; person_minor_signal_at: Date | null; invited_by: string | null; joined_at: Date | null;
  unanswered_proactive: number; participation_state: ParticipationState; participation_window: unknown; opted_out: boolean;
}

const SYBIL_QUARANTINE_REASON_RE = /sybil|duplicate|sockpuppet|ban_evasion|pumping|bot|spam_ring/i;
const SYBIL_FACET_TAGS = new Set(["sybil:flagged", "safety:sybil", "identity:fake", "scam:signal"]);
const HYPE_PITCH_FACET_TAGS = new Set(["hv:hype:pitch", "pitch_slap", "self_promo"]);

function isOptionalTableError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "42P01" || code === "42501" || code === "42703";
}

async function optionalQuery<T>(run: () => Promise<T[]>): Promise<T[]> {
  try {
    return await run();
  } catch (e) {
    if (isOptionalTableError(e)) return [];
    throw e;
  }
}

interface PairRow { from_id: string; to_id: string; created_at: Date }
interface TeenPairRow extends PairRow { origin_opportunity_id: string | null }

/** App isolation always applies. Runtime conversation ownership names homeCities; other readers may use physical city/presence scope. */
export interface SnapshotScope { app: string; city?: string; homeCities?: readonly string[];
  /** Internal owned profile review only. Default snapshots feed matching/background work and exclude deferred Google intake. */
  purpose?: "profile_review";
  /** Network runtime only. Adds a boolean for a cleared signup restriction. */
  includeMaturedSignup?: boolean;
  includeTeenPairClaims?: boolean;
  /** Console roles read app-scoped views that omit raw birth_date and birth-range columns. */
  console?: boolean;
}

/**
 * The engine's and the Network's input at `now`, for one app (platform plan 2.4: nothing crosses apps).
 * Default facet input excludes deferred Google learning even after member acceptance; owned profile-review reads are explicit.
 * Every query filters by app_id. Members who are invited (not joined yet) or removed (declined at
 * join, or left) are left out. A missing age stays undefined, which the Network treats as unknown (a
 * minor until the member says otherwise). An opted-out member reads as "paused". Each member carries
 * `accountStatus`: the Network keeps a paused or restricted account out of matching and sends it only
 * replies and safety notices. Blocks are person to person: a block made on any app is a "blocked"
 * edge here when both people are members of this app (it says nothing about the other app).
 * Without a scope: The Network (ntwrk), every city (the Observatory's shadow runs).
 * Facets, intents and presence of members who are not joined (invited, removed) are left out too. Every
 * query has an ORDER BY, so the same rows give the same snapshot and the same engine run id
 * (audit engine-pipeline-17). The service calls it inside one app-scoped transaction (runtime.ts), so
 * a concurrent write is either fully in or fully out.
 */
export async function loadSnapshot(sql: SQL, now: number, scope: SnapshotScope = { app: "ntwrk" }): Promise<WorldSnapshot & { reliability?: Record<MemberId, ReliabilityEvidence> }> {
  const app = scope.app;
  const signalCutoff = now - 90 * DAY;
  const signalCutoffDate = new Date(signalCutoff);
  const nowDate = new Date(now);
  const recentSince = new Date(now - 30 * DAY);
  const scoped = scope.homeCities !== undefined || scope.city !== undefined;
  const includeTeenPairClaims = scope.includeTeenPairClaims === true && !scope.console;
  const ageChecks = teenFriendApp(app) ? sql`a.age_check_failed, a.age_check_passed` : sql`false as age_check_failed, false as age_check_passed`;
  const teenPairOrigin = includeTeenPairClaims ? sql`a.origin_opportunity_id` : sql`null::text`;
  const scopedCte = () => scope.homeCities !== undefined
    ? sql`with scoped_members as (
        select id from network.members
        where app_id = ${app} and account_status not in ('invited', 'removed')
          and home_city = any(${sql.array([...scope.homeCities], "TEXT")})
      )`
    : sql`with scoped_members as (
        select m.id from network.members m
        where m.app_id = ${app} and m.account_status not in ('invited', 'removed')
          and (
            m.home_city = ${scope.city!}
            or exists (
              select 1 from network.presence p
              where p.app_id = ${app} and p.member_id = m.id and p.city = ${scope.city!}
                and (
                  p.type <> 'temporary'
                  or (p.from_at is not null and p.to_at is not null and p.from_at < p.to_at and p.to_at > ${nowDate})
                )
            )
          )
      )`;
  const [
    members, facets, intents, presence, edges, recent, parts, personBlocks, events, accepted, teenAvoid,
    quarantinedRows, boundaryRows, reliabilityRows, lineTypeRows, entityTagRows, workModeRows, exchangeRows,
    feedback90dRows, intros90dRows, bannedMediaRows, invitationRows, invitedByPeerRows,
  ] = await Promise.all([
    scoped
      ? sql<SnapshotMemberRow[]>`${scopedCte()}
          select m.*, a.age as matching_age, a.banned as canonical_banned, (a.staff_held or a.report_held) as safety_held, a.minor_signal_at as person_minor_signal_at, ${ageChecks},
            ${scope.console ? consoleAgeColumns(sql) : birthColumns(sql)}, a.teen_pool_barred as ab_teen_pool_barred, a.teen_pool_held as ab_teen_pool_held,
            ${scope.includeMaturedSignup ? sql`exists (select 1 from platform.signup_eligibility s where s.person_id=m.person_id and s.eligible_at <= ${nowDate})` : sql`false`} as matured_signup
          from network.members m
          join scoped_members sm on sm.id = m.id
          left join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
          where m.app_id = ${app} order by m.id`
      : sql<SnapshotMemberRow[]>`select m.*, a.age as matching_age, a.banned as canonical_banned, (a.staff_held or a.report_held) as safety_held, a.minor_signal_at as person_minor_signal_at, ${ageChecks},
          ${scope.console ? consoleAgeColumns(sql) : birthColumns(sql)}, a.teen_pool_barred as ab_teen_pool_barred, a.teen_pool_held as ab_teen_pool_held,
          ${scope.includeMaturedSignup ? sql`exists (select 1 from platform.signup_eligibility s where s.person_id=m.person_id and s.eligible_at <= ${nowDate})` : sql`false`} as matured_signup
          from network.members m
          left join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
          where m.app_id = ${app} and m.account_status not in ('invited', 'removed') order by m.id`,
    scoped
      ? (scope.purpose === "profile_review"
        ? sql`${scopedCte()}
            select f.* from network.facets f join scoped_members sm on sm.id = f.member_id
            where f.app_id = ${app} and f.status <> 'rejected' order by f.member_id, f.id`
        : sql`${scopedCte()}
            select f.* from network.facets f join scoped_members sm on sm.id = f.member_id
            where f.app_id = ${app} and f.status <> 'rejected'
              and ${automatedFacetPredicate(sql, true)} order by f.member_id, f.id`)
      : (scope.purpose === "profile_review"
        ? sql`select * from network.facets where app_id = ${app} and status <> 'rejected' order by member_id, id`
        : sql`select * from network.facets where app_id = ${app} and status <> 'rejected'
            and ${automatedFacetPredicate(sql)} order by member_id, id`),
    scoped
      ? sql`${scopedCte()}
          select i.* from network.intents i join scoped_members sm on sm.id = i.member_id
          where i.app_id = ${app} order by i.member_id, i.id`
      : sql`select * from network.intents where app_id = ${app} order by member_id, id`,
    scoped
      ? sql`${scopedCte()}
          select p.* from network.presence p join scoped_members sm on sm.id = p.member_id
          where p.app_id = ${app} order by p.member_id, p.city, p.type`
      : sql`select * from network.presence where app_id = ${app} order by member_id, city, type`,
    scoped
      ? sql`${scopedCte()}
          select e.* from network.edges e
          join scoped_members sf on sf.id = e.from_id
          join scoped_members st on st.id = e.to_id
          where e.app_id = ${app} order by e.from_id, e.to_id, e.type`
      : sql`select * from network.edges where app_id = ${app} order by from_id, to_id, type`,
    sql`select * from network.opportunities where app_id = ${app} and created_at >= ${recentSince} order by created_at, id`,
    sql`select p.opportunity_id, p.member_id, p.role from network.participations p
      join network.opportunities o on o.app_id = p.app_id and o.id = p.opportunity_id
      where p.app_id = ${app} and o.created_at >= ${recentSince} order by p.opportunity_id, p.member_id, p.role`,
    scoped
      ? sql`${scopedCte()}
          select f.id as from_id, t.id as to_id, pb.at as created_at from platform.person_blocks pb
          join network.members f on f.person_id = pb.from_person and f.app_id = ${app}
          join scoped_members sf on sf.id = f.id
          join network.members t on t.person_id = pb.to_person and t.app_id = ${app}
          join scoped_members st on st.id = t.id order by f.id, t.id`
      : sql`select f.id as from_id, t.id as to_id, pb.at as created_at from platform.person_blocks pb
          join network.members f on f.person_id = pb.from_person and f.app_id = ${app}
          join network.members t on t.person_id = pb.to_person and t.app_id = ${app} order by f.id, t.id`,
    scope.purpose === "profile_review" ? [] : readPublicEvents(sql, now, scope.city),
    scoped
      ? sql`${scopedCte()}
          select p.opportunity_id, p.member_id, o.created_at from network.participations p
          join scoped_members sm on sm.id = p.member_id
          join network.opportunities o on o.id = p.opportunity_id and o.app_id = ${app}
          where p.app_id = ${app} and p.role = 'participant'
            and o.state in ('SCHEDULED', 'COMPLETED', 'CANCELLED')
            and p.status in ('accepted', 'confirmed', 'attended', 'no_show')
            and p.booked_told
          order by o.created_at, o.id, p.member_id`
      : sql`select p.opportunity_id, p.member_id, o.created_at from network.participations p
          join network.opportunities o on o.id = p.opportunity_id and o.app_id = ${app}
          where p.app_id = ${app} and p.role = 'participant'
            and o.state in ('SCHEDULED', 'COMPLETED', 'CANCELLED')
            and p.status in ('accepted', 'confirmed', 'attended', 'no_show')
            and p.booked_told
          order by o.created_at, o.id, p.member_id`,
    teenFriendApp(app)
      ? (scoped
        ? sql<TeenPairRow[]>`${scopedCte()}
            select a.from_id, a.to_id, a.at as created_at, ${teenPairOrigin} as origin_opportunity_id from platform.teen_pair_avoid_members a
            join scoped_members sf on sf.id = a.from_id
            join scoped_members st on st.id = a.to_id
            where a.app_id = ${app} order by a.from_id, a.to_id`
        : sql<TeenPairRow[]>`select a.from_id, a.to_id, a.at as created_at, ${teenPairOrigin} as origin_opportunity_id from platform.teen_pair_avoid_members a
            where a.app_id = ${app} order by a.from_id, a.to_id`)
      : [],
    scope.console ? [] : optionalQuery(() => scoped
      ? sql<{ member_id: string; reason: string | null }[]>`${scopedCte()}
          select m.id as member_id, q.reason
          from network.members m
          join scoped_members sm on sm.id = m.id
          join platform.person_safety_quarantine q on q.person_id = m.person_id::text and q.active = true
          where m.app_id = ${app} order by m.id`
      : sql<{ member_id: string; reason: string | null }[]>`
          select m.id as member_id, q.reason
          from network.members m
          join platform.person_safety_quarantine q on q.person_id = m.person_id::text and q.active = true
          where m.app_id = ${app} and m.account_status not in ('invited', 'removed')
          order by m.id`),
    scope.console ? [] : optionalQuery(() => scoped
      ? sql<{ member_id: string; kind: string; reporter_hash: string }[]>`${scopedCte()}
          select distinct m.id as member_id, s.kind, s.reporter_hash
          from network.members m
          join scoped_members sm on sm.id = m.id
          left join platform.people p on p.id = m.person_id
          join platform.person_boundary_signals s
            on (s.subject_person_id = m.person_id::text or (p.phone_hash is not null and s.subject_phone_hash = p.phone_hash))
          where m.app_id = ${app} and s.created_at >= ${signalCutoff}
          order by m.id, s.kind, s.reporter_hash`
      : sql<{ member_id: string; kind: string; reporter_hash: string }[]>`
          select distinct m.id as member_id, s.kind, s.reporter_hash
          from network.members m
          left join platform.people p on p.id = m.person_id
          join platform.person_boundary_signals s
            on (s.subject_person_id = m.person_id::text or (p.phone_hash is not null and s.subject_phone_hash = p.phone_hash))
          where m.app_id = ${app} and m.account_status not in ('invited', 'removed') and s.created_at >= ${signalCutoff}
          order by m.id, s.kind, s.reporter_hash`),
    scope.console ? [] : optionalQuery(() => scoped
      ? sql<Record<string, any>[]>`${scopedCte()}
          select m.id as member_id, r.strikes, r.late_cancels_4h, r.late_cancels_24h,
            r.reschedule_churn, r.clean_streak, r.resolved_90d, r.completed_90d, r.provisional_no_show, r.updated_at
          from network.members m
          join scoped_members sm on sm.id = m.id
          join platform.member_reliability r on r.person_id = m.person_id::text
          where m.app_id = ${app} and (r.strikes > 0 or r.provisional_no_show = true)
          order by m.id`
      : sql<Record<string, any>[]>`
          select m.id as member_id, r.strikes, r.late_cancels_4h, r.late_cancels_24h,
            r.reschedule_churn, r.clean_streak, r.resolved_90d, r.completed_90d, r.provisional_no_show, r.updated_at
          from network.members m
          join platform.member_reliability r on r.person_id = m.person_id::text
          where m.app_id = ${app} and m.account_status not in ('invited', 'removed')
            and (r.strikes > 0 or r.provisional_no_show = true)
          order by m.id`),
    scope.console ? [] : optionalQuery(() => scoped
      ? sql<{ member_id: string; line_type: string | null; review: string | null }[]>`${scopedCte()}
          select m.id as member_id,
            coalesce(
              ms.profile->>'phoneLineType',
              (select ph.line_type from platform.phone_identities ph
               where ph.person_id = m.person_id and ph.hold is null and ph.line_type is not null
               order by ph.verified_at desc, ph.e164 limit 1)
            ) as line_type,
            ms.review
          from network.members m
          join scoped_members sm on sm.id = m.id
          join platform.memberships ms on ms.person_id = m.person_id and ms.app_id = m.app_id and ms.member_id = m.id
          where m.app_id = ${app}
          order by m.id`
      : sql<{ member_id: string; line_type: string | null; review: string | null }[]>`
          select m.id as member_id,
            coalesce(
              ms.profile->>'phoneLineType',
              (select ph.line_type from platform.phone_identities ph
               where ph.person_id = m.person_id and ph.hold is null and ph.line_type is not null
               order by ph.verified_at desc, ph.e164 limit 1)
            ) as line_type,
            ms.review
          from network.members m
          join platform.memberships ms on ms.person_id = m.person_id and ms.app_id = m.app_id and ms.member_id = m.id
          where m.app_id = ${app} and m.account_status not in ('invited', 'removed')
          order by m.id`),
    scope.console ? [] : optionalQuery(() => scoped
      ? sql<{
          member_id: string; tag_id: string; facet: string; polarity: string; filter_mode: string;
          privacy_scope: string; provenance: string; confidence_pm: number; confirmed_by_member: boolean;
        }[]>`${scopedCte()}
          select t.member_id, t.tag_id, t.facet, t.polarity, t.filter_mode, t.privacy_scope,
            t.provenance, t.confidence_pm, t.confirmed_by_member
          from network.entity_tags t
          join scoped_members sm on sm.id = t.member_id
          where t.app_id = ${app} and t.entity_type = 'member'
          order by t.member_id, t.tag_id, t.polarity`
      : sql<{
          member_id: string; tag_id: string; facet: string; polarity: string; filter_mode: string;
          privacy_scope: string; provenance: string; confidence_pm: number; confirmed_by_member: boolean;
        }[]>`
          select t.member_id, t.tag_id, t.facet, t.polarity, t.filter_mode, t.privacy_scope,
            t.provenance, t.confidence_pm, t.confirmed_by_member
          from network.entity_tags t
          where t.app_id = ${app} and t.entity_type = 'member'
          order by t.member_id, t.tag_id, t.polarity`),
    scope.console || (!isCareerDomain(app) && app !== "ntwrk") ? [] : optionalQuery(() => scoped
      ? sql<{
          member_id: string; jobs_seeking: boolean; jobs_offering: boolean;
          gigs_seeking: boolean; gigs_offering: boolean; cofounder_open: boolean;
        }[]>`${scopedCte()}
          select m.id as member_id, w.jobs_seeking, w.jobs_offering, w.gigs_seeking, w.gigs_offering, w.cofounder_open
          from network.members m
          join scoped_members sm on sm.id = m.id
          join platform.member_work_modes w on w.person_id = m.person_id
          where m.app_id = ${app} order by m.id`
      : sql<{
          member_id: string; jobs_seeking: boolean; jobs_offering: boolean;
          gigs_seeking: boolean; gigs_offering: boolean; cofounder_open: boolean;
        }[]>`
          select m.id as member_id, w.jobs_seeking, w.jobs_offering, w.gigs_seeking, w.gigs_offering, w.cofounder_open
          from network.members m
          join platform.member_work_modes w on w.person_id = m.person_id
          where m.app_id = ${app} and m.account_status not in ('invited', 'removed') order by m.id`),
    scope.console || app !== "ntwrk" ? [] : optionalQuery(() => {
      const exchangeOn = sql`and not exists (select 1 from network.members m cross join lateral (
          select ms.profile->'lanesPreferences'->'exchangeEnabled' as enabled from platform.memberships ms
          where ms.person_id = m.person_id and ms.state not in ('removed', 'invited') and jsonb_typeof(ms.profile->'lanesPreferences') = 'object'
          order by ms.app_id limit 1) host
        where m.app_id = 'ntwrk' and m.id = network.exchange_items.member_id and host.enabled = 'false'::jsonb)`;
      return scope.city
      ? sql<Record<string, any>[]>`
          select id::text as id, ref, app_id, member_id, side, category, sub_category, mode, title, summary,
            city, neighborhood, price_cents, tags, shared_roommate_gender_pref, status, renewal_count,
            expires_at, created_at, updated_at
          from network.exchange_items
          where app_id = 'ntwrk' and status = 'active' and expires_at > ${nowDate} and city = ${scope.city} ${exchangeOn}
          order by created_at desc, id`
      : sql<Record<string, any>[]>`
          select id::text as id, ref, app_id, member_id, side, category, sub_category, mode, title, summary,
            city, neighborhood, price_cents, tags, shared_roommate_gender_pref, status, renewal_count,
            expires_at, created_at, updated_at
          from network.exchange_items
          where app_id = 'ntwrk' and status = 'active' and expires_at > ${nowDate} ${exchangeOn}
          order by created_at desc, id`;
    }),
    scope.console ? [] : optionalQuery(() => scoped
      ? sql<{ from_id: string; about_id: string; opportunity_id: string | null; sentiment: string }[]>`${scopedCte()}
          select f.from_id, f.about_id, f.opportunity_id, f.sentiment
          from network.feedback f
          where f.app_id = ${app} and f.at >= ${signalCutoffDate}
            and f.about_id is not null and f.sentiment is not null
            and (exists (select 1 from scoped_members sm where sm.id = f.about_id)
              or exists (select 1 from scoped_members sm where sm.id = f.from_id))
          order by f.at, f.id`
      : sql<{ from_id: string; about_id: string; opportunity_id: string | null; sentiment: string }[]>`
          select f.from_id, f.about_id, f.opportunity_id, f.sentiment
          from network.feedback f
          where f.app_id = ${app} and f.at >= ${signalCutoffDate}
            and f.about_id is not null and f.sentiment is not null
          order by f.at, f.id`),
    scope.console ? [] : optionalQuery(() => scoped
      ? sql<{ member_id: string; intros_90d: number; attended_90d: number; no_shows_90d: number }[]>`${scopedCte()}
          select p.member_id,
            count(distinct p.opportunity_id)::int as intros_90d,
            count(distinct p.opportunity_id) filter (where p.status = 'attended')::int as attended_90d,
            count(distinct p.opportunity_id) filter (where p.status = 'no_show')::int as no_shows_90d
          from network.participations p
          join scoped_members sm on sm.id = p.member_id
          join network.opportunities o on o.app_id = p.app_id and o.id = p.opportunity_id
          where p.app_id = ${app} and p.role = 'participant'
            and o.state in ('SCHEDULED', 'COMPLETED')
            and p.status in ('accepted', 'confirmed', 'attended', 'no_show')
            and o.created_at >= ${signalCutoffDate}
          group by p.member_id
          order by p.member_id`
      : sql<{ member_id: string; intros_90d: number; attended_90d: number; no_shows_90d: number }[]>`
          select p.member_id,
            count(distinct p.opportunity_id)::int as intros_90d,
            count(distinct p.opportunity_id) filter (where p.status = 'attended')::int as attended_90d,
            count(distinct p.opportunity_id) filter (where p.status = 'no_show')::int as no_shows_90d
          from network.participations p
          join network.opportunities o on o.app_id = p.app_id and o.id = p.opportunity_id
          where p.app_id = ${app} and p.role = 'participant'
            and o.state in ('SCHEDULED', 'COMPLETED')
            and p.status in ('accepted', 'confirmed', 'attended', 'no_show')
            and o.created_at >= ${signalCutoffDate}
          group by p.member_id
          order by p.member_id`),
    scope.console ? [] : optionalQuery(() => scoped
      ? sql<{ member_id: string }[]>`${scopedCte()}
          select distinct m.id as member_id
          from network.members m
          join scoped_members sm on sm.id = m.id
          join platform.banned_media_hashes b on b.person_id = m.person_id::text
          where m.app_id = ${app}
          order by m.id`
      : sql<{ member_id: string }[]>`
          select distinct m.id as member_id
          from network.members m
          join platform.banned_media_hashes b on b.person_id = m.person_id::text
          where m.app_id = ${app} and m.account_status not in ('invited', 'removed')
          order by m.id`),
    scope.console ? [] : optionalQuery(() => scoped
      ? sql<{ inviter_member_id: string; redeemed_member_id: string }[]>`${scopedCte()}
          select i.inviter_member_id, i.redeemed_member_id
          from platform.member_invitations i
          where i.app_id = ${app} and i.redeemed_member_id is not null
            and (exists (select 1 from scoped_members sm where sm.id = i.inviter_member_id)
              or exists (select 1 from scoped_members sm where sm.id = i.redeemed_member_id))
          order by i.inviter_member_id, i.redeemed_member_id`
      : sql<{ inviter_member_id: string; redeemed_member_id: string }[]>`
          select i.inviter_member_id, i.redeemed_member_id
          from platform.member_invitations i
          where i.app_id = ${app} and i.redeemed_member_id is not null
          order by i.inviter_member_id, i.redeemed_member_id`),
    scope.console ? [] : optionalQuery(() => scoped
      ? sql<{ inviter_member_id: string; redeemed_member_id: string }[]>`${scopedCte()}
          select m.invited_by as inviter_member_id, m.id as redeemed_member_id
          from network.members m
          where m.app_id = ${app} and m.invited_by is not null
            and (exists (select 1 from scoped_members sm where sm.id = m.invited_by)
              or exists (select 1 from scoped_members sm where sm.id = m.id))
          order by m.invited_by, m.id`
      : sql<{ inviter_member_id: string; redeemed_member_id: string }[]>`
          select m.invited_by as inviter_member_id, m.id as redeemed_member_id
          from network.members m
          where m.app_id = ${app} and m.invited_by is not null
          order by m.invited_by, m.id`),
  ]);
  // Runtime conversation ownership takes precedence; it never creates or changes physical presence.
  const joined = new Set(members.map(r => r.id as string));
  const matchingPresence = presence.map(presenceOf).filter(p => {
    if (p.type !== "temporary") return true;
    const trip = temporaryPresenceWindow(p);
    return trip !== undefined && presenceWindowCurrentOrFuture(trip, now);
  });
  const inCity = (scope.homeCities ? new Set(members.filter(r => scope.homeCities!.includes(r.home_city)).map(r => r.id as string)) : scope.city === undefined ? undefined
    : new Set([...members.filter(r => r.home_city === scope.city).map(r => r.id as string), ...matchingPresence.filter(p => p.city === scope.city).map(p => p.memberId)]));
  const keep = (id: string) => joined.has(id) && (!inCity || inCity.has(id));
  const partsBy = new Map<string, any[]>();
  for (const p of parts as any[]) { if (!partsBy.has(p.opportunity_id)) partsBy.set(p.opportunity_id, []); partsBy.get(p.opportunity_id)!.push(p); }
  const storedIntroduced = new Set((edges as any[]).filter(e => e.type === "introduced").map(e => [e.from_id, e.to_id].sort().join("|")));
  const acceptedBy = new Map<string, { group: string[]; createdAt: number }>();
  for (const r of accepted as any[]) {
    if (!acceptedBy.has(r.opportunity_id)) acceptedBy.set(r.opportunity_id, { group: [], createdAt: ms(r.created_at) ?? 0 });
    acceptedBy.get(r.opportunity_id)!.group.push(r.member_id);
  }
  const introducedEdges: Edge[] = [];
  const seenPairs = new Set<string>();
  for (const { group, createdAt } of acceptedBy.values()) {
    const kept = group.filter(keep);
    for (let i = 0; i < kept.length; i++) for (let j = i + 1; j < kept.length; j++) {
      const [from, to] = [kept[i]!, kept[j]!].sort();
      const key = `${from}|${to}`;
      if (seenPairs.has(key) || storedIntroduced.has(key)) continue;
      seenPairs.add(key);
      introducedEdges.push({ from, to, type: "introduced", strength: 0.3, explicit: false, createdAt });
    }
  }
  const blockedEdgeKeys = new Set<string>();
  const invitedEdgeKeys = new Set<string>();
  for (const e of edges as any[]) {
    if (e.type === "blocked") blockedEdgeKeys.add(`${e.from_id}|${e.to_id}`);
    else if (e.type === "invited_by") invitedEdgeKeys.add(`${e.from_id}|${e.to_id}`);
  }
  const quarantinedMembers = new Set(quarantinedRows.map(r => r.member_id));
  const sybilQuarantineMembers = new Set(
    quarantinedRows.filter(r => typeof r.reason === "string" && SYBIL_QUARANTINE_REASON_RE.test(r.reason)).map(r => r.member_id),
  );
  const bannedMediaMembers = new Set(bannedMediaRows.map(r => r.member_id));
  const boundaryConcernReporters = new Map<string, Set<string>>();
  const selfPromoReporters = new Map<string, Set<string>>();
  for (const b of boundaryRows) {
    if (!keep(b.member_id)) continue;
    if (b.kind === "self_promotion") {
      let s = selfPromoReporters.get(b.member_id);
      if (!s) { s = new Set(); selfPromoReporters.set(b.member_id, s); }
      s.add(b.reporter_hash);
    } else {
      let s = boundaryConcernReporters.get(b.member_id);
      if (!s) { s = new Set(); boundaryConcernReporters.set(b.member_id, s); }
      s.add(b.reporter_hash);
    }
  }
  for (const [mid, reporters] of boundaryConcernReporters) {
    if (reporters.size >= 2) quarantinedMembers.add(mid);
  }
  const reliabilityByMember: Record<MemberId, ReliabilityEvidence> = {};
  for (const rr of reliabilityRows) {
    if (!keep(rr.member_id)) continue;
    const updatedAt = rr.updated_at != null && Number.isFinite(Number(rr.updated_at)) ? Number(rr.updated_at) : undefined;
    reliabilityByMember[rr.member_id] = {
      noShows: 0,
      completedSinceLastNoShow: Number(rr.clean_streak),
      strikes: Number(rr.strikes),
      lateCancels4h: Number(rr.late_cancels_4h),
      lateCancels24h: Number(rr.late_cancels_24h),
      rescheduleChurn: Number(rr.reschedule_churn),
      resolved90d: Number(rr.resolved_90d),
      completed90d: Number(rr.completed_90d),
      provisionalNoShow: Boolean(rr.provisional_no_show),
      ...(updatedAt !== undefined ? { updatedAt, lastStrikeAt: updatedAt } : {}),
    };
  }
  const entityTags: Record<MemberId, StructuredTagRecord[]> = {};
  for (const row of entityTagRows) {
    if (!keep(row.member_id)) continue;
    (entityTags[row.member_id] ??= []).push({
      tagId: row.tag_id,
      facet: row.facet as TagFacetSlug,
      polarity: row.polarity as TagPolarity,
      filterMode: row.filter_mode as TagFilterMode,
      privacyScope: row.privacy_scope as TagPrivacyScope,
      provenance: row.provenance as TagProvenance,
      confidencePm: Number(row.confidence_pm),
      confirmedByMember: Boolean(row.confirmed_by_member),
    });
  }
  const memberById = new Map(members.map(r => [r.id, r]));
  const adultMembers = new Set<string>();
  for (const r of members) {
    if (!keep(r.id)) continue;
    if (canBeMatched(effectiveAgeOf(r, now)) && !r.person_minor_signal_at) adultMembers.add(r.id);
  }
  const introsStatsByMember = new Map<string, { intros90d: number; attended90d: number; noShows90d: number }>();
  for (const row of intros90dRows) {
    if (!keep(row.member_id)) continue;
    introsStatsByMember.set(row.member_id, {
      intros90d: Number(row.intros_90d ?? 0),
      attended90d: Number(row.attended_90d ?? 0),
      noShows90d: Number(row.no_shows_90d ?? 0),
    });
  }
  const posVotesByMember = new Map<string, number>();
  const asymNegVotesByMember = new Map<string, number>();
  const fbByOpp = new Map<string, Array<{ from_id: string; about_id: string; sentiment: string }>>();
  for (const fb of feedback90dRows) {
    if (fb.from_id === fb.about_id) continue;
    if (fb.sentiment === "positive" && keep(fb.about_id)) {
      posVotesByMember.set(fb.about_id, (posVotesByMember.get(fb.about_id) ?? 0) + 1);
    }
    if (fb.opportunity_id) {
      let list = fbByOpp.get(fb.opportunity_id);
      if (!list) { list = []; fbByOpp.set(fb.opportunity_id, list); }
      list.push(fb);
    } else if (fb.sentiment === "negative" && keep(fb.about_id)) {
      asymNegVotesByMember.set(fb.about_id, (asymNegVotesByMember.get(fb.about_id) ?? 0) + 1);
    }
  }
  for (const list of fbByOpp.values()) {
    for (const fb of list) {
      if (fb.sentiment !== "negative" || !keep(fb.about_id)) continue;
      const reciprocal = list.find(other => other.from_id === fb.about_id && other.about_id === fb.from_id);
      if (!reciprocal || reciprocal.sentiment !== "negative") {
        asymNegVotesByMember.set(fb.about_id, (asymNegVotesByMember.get(fb.about_id) ?? 0) + 1);
      }
    }
  }
  const confirmedFacetsByMember = new Map<string, number>();
  const vouchedFacetsByMember = new Map<string, number>();
  const pitchFacetCountByMember = new Map<string, number>();
  const sybilFacetMembers = new Set<string>();
  const verifiedStandingMembers = new Set<string>();
  for (const f of facets as any[]) {
    if (!keep(f.member_id)) continue;
    const tags: string[] = Array.isArray(f.tags) ? f.tags : [];
    const lowerTags = tags.map(t => String(t).toLowerCase());
    const validFromMs = ms(f.valid_from);
    const validToMs = ms(f.valid_to);
    const facetCurrent = (validFromMs === undefined || validFromMs <= now) && (validToMs === undefined || validToMs > now);
    if (f.status === "confirmed") {
      confirmedFacetsByMember.set(f.member_id, (confirmedFacetsByMember.get(f.member_id) ?? 0) + 1);
      if (f.provenance === "vouched" || f.provenance === "connected_source") {
        vouchedFacetsByMember.set(f.member_id, (vouchedFacetsByMember.get(f.member_id) ?? 0) + 1);
      }
    }
    if (lowerTags.some(t => SYBIL_FACET_TAGS.has(t))) {
      sybilFacetMembers.add(f.member_id);
    }
    if (f.status === "confirmed" && facetCurrent && lowerTags.includes("career:verified")) {
      verifiedStandingMembers.add(f.member_id);
    }
    if (lowerTags.some(t => HYPE_PITCH_FACET_TAGS.has(t)) && (validFromMs === undefined || validFromMs >= signalCutoff)) {
      pitchFacetCountByMember.set(f.member_id, (pitchFacetCountByMember.get(f.member_id) ?? 0) + 1);
    }
  }
  const activeIntentsByMember = new Map<string, number>();
  for (const i of intents as any[]) {
    if (!keep(i.member_id) || i.status !== "active") continue;
    activeIntentsByMember.set(i.member_id, (activeIntentsByMember.get(i.member_id) ?? 0) + 1);
  }
  const lineInfoByMember = new Map<string, { voip: boolean; recycledReview: boolean }>();
  for (const lr of lineTypeRows) {
    if (!keep(lr.member_id)) continue;
    lineInfoByMember.set(lr.member_id, {
      voip: isVoipLineType(lr.line_type),
      recycledReview: lr.review === "recycled_number",
    });
  }
  const inviterByMember = new Map<string, string>();
  const inviteesByInviter = new Map<string, Set<string>>();
  for (const r of members) {
    if (r.invited_by) {
      inviterByMember.set(r.id, r.invited_by);
      let s = inviteesByInviter.get(r.invited_by);
      if (!s) { s = new Set(); inviteesByInviter.set(r.invited_by, s); }
      s.add(r.id);
    }
  }
  for (const inv of [...invitationRows, ...invitedByPeerRows]) {
    if (!inviterByMember.has(inv.redeemed_member_id)) {
      inviterByMember.set(inv.redeemed_member_id, inv.inviter_member_id);
    }
    let s = inviteesByInviter.get(inv.inviter_member_id);
    if (!s) { s = new Set(); inviteesByInviter.set(inv.inviter_member_id, s); }
    s.add(inv.redeemed_member_id);
  }
  const externalPeerIdSet = new Set<string>();
  for (const inviterId of inviterByMember.values()) {
    if (!memberById.has(inviterId)) externalPeerIdSet.add(inviterId);
  }
  for (const invitees of inviteesByInviter.values()) {
    for (const inviteeId of invitees) {
      if (!memberById.has(inviteeId)) externalPeerIdSet.add(inviteeId);
    }
  }
  const externalPeerIds = [...externalPeerIdSet].sort();
  const externalPeerById = new Map<string, { account_status: string; canonical_banned: boolean | null }>();
  const externalQuarantined = new Set<string>();
  const externalBannedMedia = new Set<string>();
  const externalVoip = new Set<string>();
  const externalSybilFacet = new Set<string>();
  if (!scope.console && externalPeerIds.length > 0) {
    const [extMembers, extQuarantinedRows, extBannedMediaRows, extLineRows, extSybilFacetRows] = await Promise.all([
      optionalQuery(() => sql<{ id: string; account_status: string; canonical_banned: boolean | null }[]>`
        select m.id, m.account_status, a.banned as canonical_banned
        from network.members m
        left join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
        where m.app_id = ${app} and m.id = any(${sql.array(externalPeerIds, "TEXT")})
        order by m.id`),
      optionalQuery(() => sql<{ member_id: string }[]>`
        select distinct m.id as member_id
        from network.members m
        join platform.person_safety_quarantine q on q.person_id = m.person_id::text and q.active = true
        where m.app_id = ${app} and m.id = any(${sql.array(externalPeerIds, "TEXT")})
        order by m.id`),
      optionalQuery(() => sql<{ member_id: string }[]>`
        select distinct m.id as member_id
        from network.members m
        join platform.banned_media_hashes b on b.person_id = m.person_id::text
        where m.app_id = ${app} and m.id = any(${sql.array(externalPeerIds, "TEXT")})
        order by m.id`),
      optionalQuery(() => sql<{ member_id: string; line_type: string | null }[]>`
        select m.id as member_id,
          coalesce(
            ms.profile->>'phoneLineType',
            (select ph.line_type from platform.phone_identities ph
             where ph.person_id = m.person_id and ph.hold is null and ph.line_type is not null
             order by ph.verified_at desc, ph.e164 limit 1)
          ) as line_type
        from network.members m
        left join platform.memberships ms on ms.person_id = m.person_id and ms.app_id = m.app_id and ms.member_id = m.id
        where m.app_id = ${app} and m.id = any(${sql.array(externalPeerIds, "TEXT")})
        order by m.id`),
      optionalQuery(() => sql<{ member_id: string }[]>`
        select distinct f.member_id
        from network.facets f
        where f.app_id = ${app} and f.member_id = any(${sql.array(externalPeerIds, "TEXT")})
          and f.status <> 'rejected'
          and exists (
            select 1 from unnest(f.tags) as tag
            where lower(tag) = any(${sql.array([...SYBIL_FACET_TAGS], "TEXT")})
          )
        order by f.member_id`),
    ]);
    for (const r of extMembers) externalPeerById.set(r.id, { account_status: r.account_status, canonical_banned: r.canonical_banned });
    for (const r of extQuarantinedRows) externalQuarantined.add(r.member_id);
    for (const r of extBannedMediaRows) externalBannedMedia.add(r.member_id);
    for (const r of extLineRows) if (isVoipLineType(r.line_type)) externalVoip.add(r.member_id);
    for (const r of extSybilFacetRows) externalSybilFacet.add(r.member_id);
  }
  const isBadActor = (mid: string): boolean => {
    const row = memberById.get(mid);
    if (row) {
      return Boolean(
        row.canonical_banned === true
        || row.account_status === "banned"
        || quarantinedMembers.has(mid)
        || bannedMediaMembers.has(mid)
        || sybilFacetMembers.has(mid)
        || lineInfoByMember.get(mid)?.voip,
      );
    }
    const ext = externalPeerById.get(mid);
    if (!ext) return false;
    return Boolean(
      ext.canonical_banned === true
      || ext.account_status === "banned"
      || externalQuarantined.has(mid)
      || externalBannedMedia.has(mid)
      || externalSybilFacet.has(mid)
      || externalVoip.has(mid),
    );
  };
  const vampireByMember: Record<MemberId, VampireTelemetry> = {};
  const vampireCandidates = new Set<string>([
    ...selfPromoReporters.keys(),
    ...pitchFacetCountByMember.keys(),
    ...introsStatsByMember.keys(),
    ...asymNegVotesByMember.keys(),
  ]);
  for (const mid of [...vampireCandidates].sort()) {
    if (!adultMembers.has(mid)) continue;
    const distinctSelfPromoReports90d = selfPromoReporters.get(mid)?.size ?? 0;
    const pitchFacetCount = pitchFacetCountByMember.get(mid) ?? 0;
    const pitchSignals90d = distinctSelfPromoReports90d + pitchFacetCount;
    const introsReceived90d = introsStatsByMember.get(mid)?.intros90d ?? 0;
    const positiveCounterpartVotes90d = posVotesByMember.get(mid) ?? 0;
    const asymmetricNegativeVotes90d = asymNegVotesByMember.get(mid) ?? 0;
    if (distinctSelfPromoReports90d === 0 && pitchSignals90d === 0 && introsReceived90d < 3 && asymmetricNegativeVotes90d === 0) {
      continue;
    }
    vampireByMember[mid] = {
      introsReceived90d,
      positiveCounterpartVotes90d,
      asymmetricNegativeVotes90d,
      pitchSignals90d,
      distinctSelfPromoReports90d,
    };
  }
  const qualityByMember: Record<MemberId, QualitySignals> = {};
  for (const r of members) {
    const mid = r.id;
    if (!adultMembers.has(mid)) continue;
    const lineInfo = lineInfoByMember.get(mid);
    const voipOrPumping = lineInfo?.voip === true;
    const distinctSelfPromo = selfPromoReporters.get(mid)?.size ?? 0;
    const boundaryConcerns = boundaryConcernReporters.get(mid)?.size ?? 0;
    const pitchFacetCount = pitchFacetCountByMember.get(mid) ?? 0;
    const introStats = introsStatsByMember.get(mid);
    const rel = reliabilityByMember[mid];
    const attended90d = Math.max(introStats?.attended90d ?? 0, rel?.completed90d ?? 0);
    const noShows90d = introStats?.noShows90d ?? 0;
    const strikes = rel?.strikes ?? 0;
    const posVotes = posVotesByMember.get(mid) ?? 0;
    const asymNegVotes = asymNegVotesByMember.get(mid) ?? 0;
    const inviterId = inviterByMember.get(mid);
    const inviterRow = inviterId ? memberById.get(inviterId) : undefined;
    const inviterExt = inviterId ? externalPeerById.get(inviterId) : undefined;
    const inviterStatus = inviterRow?.account_status ?? inviterExt?.account_status;
    const inviterActive = Boolean(inviterStatus && inviterStatus !== "removed" && inviterStatus !== "banned" && inviterStatus !== "invited");
    const inviterFlagged = Boolean(inviterId && isBadActor(inviterId));
    const badInvitees = [...(inviteesByInviter.get(mid) ?? [])].filter(isBadActor).length;
    const sybilFlagged = Boolean(
      sybilQuarantineMembers.has(mid)
      || bannedMediaMembers.has(mid)
      || sybilFacetMembers.has(mid)
      || badInvitees >= 2
      || (inviterFlagged && (voipOrPumping || boundaryConcerns >= 1))
      || (voipOrPumping && (boundaryConcerns >= 2 || lineInfo?.recycledReview === true)),
    );
    const unverifiedHype = Boolean(
      (pitchFacetCount > 0 || distinctSelfPromo > 0) && !verifiedStandingMembers.has(mid),
    );
    const joinedAtMs = ms(r.joined_at);
    const newcomerDays = joinedAtMs !== undefined ? Math.max(0, Math.floor((now - joinedAtMs) / DAY)) : 0;
    const confirmedFacets = confirmedFacetsByMember.get(mid) ?? 0;
    const vouchedFacets = vouchedFacetsByMember.get(mid) ?? 0;
    const confirmedTags = (entityTags[mid] ?? []).filter(t => t.confirmedByMember).length;
    const activeIntents = activeIntentsByMember.get(mid) ?? 0;
    const chronicLowEffort = Boolean(
      (noShows90d >= 2 && attended90d === 0)
      || (strikes >= 3 && attended90d === 0)
      || (asymNegVotes >= 2 && posVotes === 0)
      || (newcomerDays >= 14 && (r.unanswered_proactive ?? 0) >= 3 && confirmedFacets <= 1 && attended90d === 0),
    );
    const hasCleanInviter = Boolean(inviterId && inviterActive && !inviterFlagged);
    const hasPositiveStanding = hasCleanInviter && vouchedFacets > 0 && (attended90d > 0 || posVotes > 0);
    const hasSignal = voipOrPumping
      || sybilFlagged
      || chronicLowEffort
      || unverifiedHype
      || distinctSelfPromo > 0
      || boundaryConcerns > 0
      || strikes > 0
      || asymNegVotes > 0
      || hasPositiveStanding;
    if (!hasSignal) continue;
    const baseProv = voipOrPumping || sybilFlagged ? 5 : 15;
    const provenanceScore = Math.max(0, Math.min(35,
      baseProv
      + (hasCleanInviter ? 10 : 0)
      + (vouchedFacets > 0 || verifiedStandingMembers.has(mid) ? 5 : 0)
      + (attended90d > 0 || posVotes > 0 ? 5 : 0)
      - (inviterFlagged ? 5 : 0),
    ));
    const specificityScore = Math.max(0, Math.min(25,
      confirmedFacets * 5 + confirmedTags * 2 + (voipOrPumping && confirmedFacets === 0 ? 10 : 0),
    ));
    const hygieneScore = Math.max(0, Math.min(25,
      (voipOrPumping || sybilFlagged ? 15 : 25)
      - (unverifiedHype ? 12 : 0)
      - Math.min(15, distinctSelfPromo * 8)
      - Math.min(10, boundaryConcerns * 5)
      - Math.min(10, strikes * 2)
      - Math.min(8, asymNegVotes * 4),
    ));
    const hasHomeArea = typeof r.home_area === "string" && r.home_area.trim().length > 0;
    const completionScore = Math.max(0, Math.min(15,
      (hasHomeArea ? 5 : 0)
      + (activeIntents > 0 ? 5 : 0)
      + (attended90d > 0 || posVotes > 0 ? 5 : 0)
      + (voipOrPumping && !hasHomeArea && activeIntents === 0 ? 5 : 0),
    ));
    qualityByMember[mid] = {
      provenanceScore,
      specificityScore,
      hygieneScore,
      completionScore,
      voipOrPumping,
      sybilFlagged,
      chronicLowEffort,
      unverifiedHype,
      newcomerDays,
    };
  }
  const workModesByMember: Record<MemberId, MemberWorkModes> = {};
  for (const row of workModeRows) {
    if (!keep(row.member_id)) continue;
    workModesByMember[row.member_id] = {
      jobsSeeking: Boolean(row.jobs_seeking),
      jobsOffering: Boolean(row.jobs_offering),
      gigsSeeking: Boolean(row.gigs_seeking),
      gigsOffering: Boolean(row.gigs_offering),
      cofounderOpen: Boolean(row.cofounder_open),
    };
  }
  const exchangeItems: ExchangeItem[] = [];
  for (const row of exchangeRows) {
    if (!keep(row.member_id) || !isCity(row.city)) continue;
    exchangeItems.push({
      id: String(row.id),
      ref: String(row.ref),
      appId: "ntwrk",
      memberId: String(row.member_id),
      side: row.side as ExchangeSide,
      category: row.category as ExchangeCategory,
      subCategory: row.sub_category as ExchangeSubCategory,
      mode: row.mode as ExchangeMode,
      title: String(row.title),
      summary: String(row.summary),
      city: row.city as City,
      ...(row.neighborhood ? { neighborhood: String(row.neighborhood) } : {}),
      priceCents: row.price_cents === null || row.price_cents === undefined ? null : Number(row.price_cents),
      tags: Array.isArray(row.tags) ? row.tags.map(String) : [],
      sharedRoommateGenderPref: row.shared_roommate_gender_pref ?? null,
      status: row.status as ExchangeItemStatus,
      renewalCount: Number(row.renewal_count ?? 0),
      expiresAt: ms(row.expires_at) ?? now,
      createdAt: ms(row.created_at) ?? now,
      updatedAt: ms(row.updated_at) ?? now,
    });
  }
  const snap: WorldSnapshot & { reliability?: Record<MemberId, ReliabilityEvidence> } = {
    now,
    ...(events.length ? { events } : {}),
    ...(Object.keys(qualityByMember).length ? { qualityByMember } : {}),
    ...(Object.keys(vampireByMember).length ? { vampireByMember } : {}),
    ...(Object.keys(reliabilityByMember).length ? { reliability: reliabilityByMember } : {}),
    ...(Object.keys(entityTags).length ? { entityTags } : {}),
    ...(Object.keys(workModesByMember).length ? { workModesByMember } : {}),
    ...(exchangeItems.length ? { exchangeItems } : {}),
    // The account status rides along (the Network reads it): a paused or restricted account is never matched and gets no
    // proactive message; replies to its own messages, compliance texts and safety notices still go (founder, 2026-10-11).
    members: members.filter(r => keep(r.id)).map((r): Member & { accountStatus: string; minorSignalAt?: number } => ({
      id: r.id, name: r.name, homeCity: r.home_city, state: effectiveParticipation(r,now).state, prefs: r.prefs,
      accountStatus: durableStaffHoldSnapshotStatus(staffBanSnapshotStatus(r.account_status, r.canonical_banned === true), r.safety_held === true || quarantinedMembers.has(r.id)),
      ...(isAppId(app) ? { apps: [app] } : {}),
      ...(r.person_minor_signal_at ? { minorSignalAt: ms(r.person_minor_signal_at)! } : {}),
      ...(r.age_check_failed ? { ageCheckFailed: true } : {}),
      ...(r.age_check_passed ? { ageCheckPassed: true } : {}),
      ...(r.matured_signup === true ? { maturedSignup: true } : {}),
      // A missing age stays missing (undefined), never 0: 0 is a valid age under 13, and the Network
      // would decline the member and delete their data. Missing means unknown: treated as a minor and asked (network.md 6.3).
      ...(r.invited_by ? { invitedBy: r.invited_by } : {}), joinedAt: ms(r.joined_at) ?? 0, unansweredProactive: r.unanswered_proactive,
      ...birthFieldsOf(r, now), age: effectiveAgeOf(r, now) as number,
    })),
    facets: (facets as any[]).filter(r => keep(r.member_id)).map(facetOf), intents: (intents as any[]).filter(r => keep(r.member_id)).map(intentOf),
    presence: matchingPresence.filter(p => keep(p.memberId)),
    edges: [
      ...(edges as any[]).filter(e => CORE_EDGES.has(e.type) && keep(e.from_id) && keep(e.to_id)).map((e): Edge => ({ from: e.from_id, to: e.to_id, type: e.type, strength: e.strength, explicit: e.explicit, createdAt: ms(e.created_at) ?? 0 })),
      ...(personBlocks as any[]).filter(e => keep(e.from_id) && keep(e.to_id) && !blockedEdgeKeys.has(`${e.from_id}|${e.to_id}`))
        .map((e): Edge => ({ from: e.from_id, to: e.to_id, type: "blocked", strength: 1, explicit: true, createdAt: ms(e.created_at) ?? 0 })),
      ...(members.filter(r => r.invited_by && keep(r.invited_by) && keep(r.id)
        && !invitedEdgeKeys.has(`${r.invited_by}|${r.id}`))
        .map((r): Edge => ({ from: r.invited_by!, to: r.id, type: "invited_by", strength: 0.7, explicit: true, createdAt: ms(r.joined_at) ?? 0 }))),
      ...introducedEdges,
      ...teenAvoid.filter(e => keep(e.from_id) && keep(e.to_id))
        .map((e): Edge => ({ from: e.from_id, to: e.to_id, type: "avoid", strength: 1, explicit: true, createdAt: ms(e.created_at) ?? 0,
          ...(includeTeenPairClaims ? { teenPairClaim: { opportunityId: e.origin_opportunity_id } } : {}) })),
    ],
    recentProposals: (recent as any[]).map((o): Proposal => ({
      id: o.id, kind: o.kind, participants: (partsBy.get(o.id) ?? []).filter(p => p.role === "participant").map(p => p.member_id),
      alternates: (partsBy.get(o.id) ?? []).filter(p => p.role === "alternate").map(p => p.member_id), objective: o.objective,
      category: o.category ?? undefined, city: o.city, score: o.score ?? 0, components: o.components ?? undefined, exploration: o.exploration,
      explanations: o.explanations ?? {}, generator: o.generator ?? o.source, createdAt: ms(o.created_at) ?? 0,
    })),
  };
  // career: each job posting (a hiring manager's intent "career:job ...") is a job seat with capacity =
  // openings (engine careerSeats). Read from the same rows, never stored twice. The pack hook keeps the
  // capacity left (packs.ts). Only adult managers get seats; nothing else changes for other apps.
  return isCareerDomain(app) ? careerSeats(snap) : snap;
}
