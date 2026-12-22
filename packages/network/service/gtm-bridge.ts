import { createHash } from "node:crypto";
import { readCapped } from "@thenetwork/core/body";
import {
  activeGtmDigestScheme,
  bridgeContactDigest,
  GTM_BRIDGE_MAX_SKEW_S,
  GTM_BRIDGE_PATHS,
  GTM_K_ANONYMITY_FLOOR,
  isValidGtmDigestHex,
  verifyGtmBridgeAuth,
  type GtmAttributionFunnelBucket,
  type GtmAttributionSignupBucket,
  type GtmAttributionSummaryResponse,
  type GtmCareerModeCounts,
  type GtmDigestScheme,
  type GtmLoveBalance,
  type GtmSupplyDeficitEntry,
  type GtmSupplyDeficitsResponse,
  type GtmSupplyGapSignalView,
  type GtmSuppressionChannel,
  type GtmSuppressionIngestItem,
  type GtmSuppressionIngestResponse,
  type GtmSuppressionListResponse,
  type GtmSuppressionRecord,
  type GtmSuppressionSource,
} from "@thenetwork/core/svc/gtm-bridge";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { DAY, isAppId, isCity, toAppId, type AppId } from "@thenetwork/core";
import { devShortcutsAllowed, type Env } from "@thenetwork/platform/env";
import { verifyProxyHeaders } from "@thenetwork/platform/proxy";
import type { SupplyGapPocketSignal } from "./fallback.ts";

export const GTM_BRIDGE_SUPPRESSIONS_MAX_BODY = 512 * 1024;
export const GTM_BRIDGE_TELEMETRY_MAX_BODY = 16 * 1024;
export const GTM_TELEMETRY_MAX_DAILY_BUCKETS = 2_000;
const GTM_SUPPRESSIONS_MAX_BATCH = 1000;
const GTM_SUPPRESSIONS_DEFAULT_LIMIT = 500;
const GTM_REPLAY_CACHE_MAX = 10_000;
const WAITING_LOOKBACK_DAYS = 14;
const TELEMETRY_SAFE_TOKEN_RE = /^[a-z0-9._:@/-]+$/i;
const gtmReplayCache = new Map<string, number>();

function allowUnsaltedGtmDigests(env: Env): boolean {
  return devShortcutsAllowed(env);
}

function allowStaticGtmBearer(env: Env): boolean {
  return devShortcutsAllowed(env) && env.GTM_BRIDGE_ALLOW_STATIC_BEARER?.trim() === "1";
}

function recordBridgeReplayId(cache: Map<string, number>, key: string, nowS: number): boolean {
  const cutoff = nowS - GTM_BRIDGE_MAX_SKEW_S * 2;
  for (const [seenKey, seenAt] of cache) {
    if (seenAt < cutoff) cache.delete(seenKey);
    else break;
  }
  const existing = cache.get(key);
  if (existing !== undefined && existing >= cutoff) return false;
  if (cache.size >= GTM_REPLAY_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, nowS);
  return true;
}

const ALLOWED_TELEMETRY_EVENTS = new Set([
  "page_view",
  "cta_click",
  "join_started",
  "join_completed",
  "qr_scan",
  "link_click",
  "agent_handoff",
  "site_visit",
  "cta_triggered",
  "signup_started",
  "signup_verified",
  "cta_copy_prompt",
  "cta_open_sms",
  "cta_open_join",
  "oauth_start",
  "join_underage_declined",
]);

const EMAIL_LIKE_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const DIGIT_RUN_RE = /\+?\d[\d\s().-]{7,}\d/g;
const DATE_RUN_RE = /^(?:19|20)\d{2}([-.])(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?:-\d)?$/;

function piiLike(value: string): boolean {
  return EMAIL_LIKE_RE.test(value) || (value.match(DIGIT_RUN_RE) ?? []).some(run => !DATE_RUN_RE.test(run));
}

function cleanTelemetryField(value: unknown, maxLen = 64): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed.length > maxLen || /[\r\n\0]/.test(trimmed) || !TELEMETRY_SAFE_TOKEN_RE.test(trimmed) || piiLike(trimmed)) return "";
  return trimmed;
}

function noStoreJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function inTx<T>(sql: SQL, run: (tx: SQL) => Promise<T>): Promise<T> {
  if (typeof sql.begin === "function") return sql.begin(run);
  return run(sql);
}

async function withGtmBridgeScope<T>(sql: SQL, run: (tx: SQL) => Promise<T>): Promise<T> {
  return inTx(sql, async tx => {
    await tx`select set_config('app.gtm_bridge', 'on', true)`;
    return run(tx);
  });
}

async function withAppScope<T>(sql: SQL, appId: AppId, run: (tx: SQL) => Promise<T>): Promise<T> {
  return inTx(sql, async tx => {
    await tx`select set_config('app.app_id', ${appId}, true), set_config('app.current_app', ${appId}, true)`;
    return run(tx);
  });
}

function desireLaneFor(appId: AppId): GtmSupplyDeficitEntry["desireLane"] {
  if (appId === "love") return "soulmate_dating";
  if (appId === "friendship") return "ideal_friends";
  if (appId === "career") return "career_outcomes";
  return "elite_serendipity";
}

function clampKFloor(raw: string | null | undefined): number {
  if (!raw) return GTM_K_ANONYMITY_FLOOR;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return GTM_K_ANONYMITY_FLOOR;
  return Math.max(GTM_K_ANONYMITY_FLOOR, Math.floor(parsed));
}

function computeDeficitScore(input: {
  activeAdults: number;
  waitingAdults: number;
  openTicketCount: number;
  loveBalance?: GtmLoveBalance;
}): { deficitScore: number; priority: "high" | "medium" | "low" } {
  const waitingRatio = input.activeAdults > 0 ? Math.min(1, input.waitingAdults / input.activeAdults) : 0;
  let score = Math.round(waitingRatio * 55);
  if (input.openTicketCount > 0) {
    score += Math.min(20, Math.round((input.openTicketCount / Math.max(1, input.activeAdults)) * 25));
  }
  if (input.loveBalance?.imbalanceRatio && input.loveBalance.imbalanceRatio > 1.15) {
    score += Math.min(30, Math.round((input.loveBalance.imbalanceRatio - 1) * 30));
  }
  // Reward larger unmet city cohorts slightly while staying bounded 0..100.
  if (input.waitingAdults >= 20) score += 10;
  else if (input.waitingAdults >= 10) score += 5;
  const deficitScore = Math.max(0, Math.min(100, score));
  const priority = deficitScore >= 65 ? "high" : deficitScore >= 35 ? "medium" : "low";
  return { deficitScore, priority };
}

function parseIsoOrNull(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

export interface QuerySupplyDeficitsOptions {
  readonly city?: string;
  readonly app?: AppId;
  readonly minK?: number;
  readonly nowMs?: number;
  readonly recentSupplyGapSignals?: readonly SupplyGapPocketSignal[];
}

export async function queryGtmSupplyDeficits(
  sql: SQL,
  opts: QuerySupplyDeficitsOptions = {},
): Promise<GtmSupplyDeficitsResponse> {
  const kFloor = Math.max(GTM_K_ANONYMITY_FLOOR, Math.floor(opts.minK ?? GTM_K_ANONYMITY_FLOOR));
  const nowMs = opts.nowMs ?? Date.now();
  const normalizedCity = opts.city?.trim().toLowerCase() || null;
  const targetApps: readonly AppId[] = opts.app ? [opts.app] : ["love", "friendship", "career", "ntwrk"];
  const waitingCutoff = new Date(nowMs - WAITING_LOOKBACK_DAYS * 86_400_000);
  const ageAsOf = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();

  // Best-effort read of open external sourcing tickets (works even when runner is off / table empty).
  // Filter ticket owners inside each app's RLS scope against the same adult/safety predicates below.
  const openTicketMembersByApp = new Map<AppId, Map<string, Set<string>>>();
  try {
    const ticketRows = await withAppScope(sql, "love", async tx =>
      tx<{ city: string; app_id: string; member_id: string }[]>`
        select distinct lower(trim(city)) as city, app_id, member_id
        from platform.external_sourcing_tickets
        where state <> 'closed'
          and (${normalizedCity}::text is null or lower(trim(city)) = ${normalizedCity})
      `,
    );
    for (const row of ticketRows) {
      const appId = toAppId(row.app_id);
      const city = row.city?.trim().toLowerCase();
      if (!appId || !city || !row.member_id) continue;
      let byCityMap = openTicketMembersByApp.get(appId);
      if (!byCityMap) {
        byCityMap = new Map();
        openTicketMembersByApp.set(appId, byCityMap);
      }
      let members = byCityMap.get(city);
      if (!members) {
        members = new Set();
        byCityMap.set(city, members);
      }
      members.add(row.member_id);
    }
  } catch {
    // External sourcing tickets table is optional; deficits never depend on ExternalMatchmakerRunner.
  }

  const deficits: GtmSupplyDeficitEntry[] = [];

  for (const appId of targetApps) {
    await withAppScope(sql, appId, async tx => {
      await tx`select set_config('app.age_as_of', ${ageAsOf}, true)`;
      const memberRows = await tx<{
        member_id: string;
        person_id: string | null;
        home_city: string;
        has_recent_match: boolean;
      }[]>`
        select
          m.id as member_id,
          m.person_id::text as person_id,
          m.home_city as home_city,
          exists (
            select 1
            from network.participations p
            join network.opportunities o on o.id = p.opportunity_id and o.app_id = p.app_id
            where p.app_id = m.app_id
              and p.member_id = m.id
              and p.status in ('invited', 'accepted', 'booked', 'completed')
              and o.updated_at >= ${waitingCutoff}
          ) as has_recent_match
        from network.members m
        left join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
        where m.app_id = ${appId}
          and m.account_status = 'active'
          and not m.opted_out
          and m.home_city is not null
          and (${normalizedCity}::text is null or m.home_city = ${normalizedCity})
          and coalesce(a.age, m.age, 0) >= 18
          and a.minor_signal_at is null
          and not coalesce(a.banned, false)
          and not coalesce(a.staff_held, false)
          and not coalesce(a.report_held, false)
          and not coalesce(a.age_check_failed, false)
          and not exists (
            select 1 from platform.person_safety_quarantine q
            where q.person_id = m.person_id::text
              and q.active = true
              and q.cleared_at is null
          )
          and not exists (
            select 1 from network.facets f
            where f.app_id = m.app_id
              and f.member_id = m.id
              and f.source = 'staff'
              and f.status = 'confirmed'
              and 'verify:age:fail' = any(f.tags)
              and (f.valid_from is null or f.valid_from <= ${ageAsOf}::timestamptz)
              and (f.valid_to is null or f.valid_to >= ${ageAsOf}::timestamptz)
          )
          and not exists (
            select 1 from platform.age_check_carryovers c
            where c.person_id = m.person_id
              and c.app_id = m.app_id
          )
          and not (
            greatest(a.birth_lower, a.floor_birth_lower) is not null
            and least(a.birth_upper, a.floor_birth_upper) is not null
            and greatest(a.birth_lower, a.floor_birth_lower) >= least(a.birth_upper, a.floor_birth_upper)
          )
      `;

      const openTicketsByCity = new Map<string, number>();
      const ticketCities = openTicketMembersByApp.get(appId);
      if (ticketCities && ticketCities.size > 0) {
        const eligibleIds = new Set(memberRows.map(r => r.member_id));
        const extraIds = [...new Set(
          [...ticketCities.values()].flatMap(ids => [...ids]).filter(id => !eligibleIds.has(id)),
        )];
        if (extraIds.length > 0) {
          const extraEligible = await tx<{ member_id: string }[]>`
            select m.id as member_id
            from network.members m
            left join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
            where m.app_id = ${appId}
              and m.id = any(${tx.array(extraIds, "TEXT")})
              and m.account_status = 'active'
              and not m.opted_out
              and coalesce(a.age, m.age, 0) >= 18
              and a.minor_signal_at is null
              and not coalesce(a.banned, false)
              and not coalesce(a.staff_held, false)
              and not coalesce(a.report_held, false)
              and not coalesce(a.age_check_failed, false)
              and not exists (
                select 1 from platform.person_safety_quarantine q
                where q.person_id = m.person_id::text
                  and q.active = true
                  and q.cleared_at is null
              )
              and not exists (
                select 1 from network.facets f
                where f.app_id = m.app_id
                  and f.member_id = m.id
                  and f.source = 'staff'
                  and f.status = 'confirmed'
                  and 'verify:age:fail' = any(f.tags)
                  and (f.valid_from is null or f.valid_from <= ${ageAsOf}::timestamptz)
                  and (f.valid_to is null or f.valid_to >= ${ageAsOf}::timestamptz)
              )
              and not exists (
                select 1 from platform.age_check_carryovers c
                where c.person_id = m.person_id
                  and c.app_id = m.app_id
              )
              and not (
                greatest(a.birth_lower, a.floor_birth_lower) is not null
                and least(a.birth_upper, a.floor_birth_upper) is not null
                and greatest(a.birth_lower, a.floor_birth_lower) >= least(a.birth_upper, a.floor_birth_upper)
              )
          `;
          for (const row of extraEligible) eligibleIds.add(row.member_id);
        }
        for (const [ticketCity, members] of ticketCities) {
          let eligibleCount = 0;
          for (const id of members) {
            if (eligibleIds.has(id)) eligibleCount++;
          }
          if (eligibleCount >= kFloor) openTicketsByCity.set(ticketCity, eligibleCount);
        }
      }

      const byCity = new Map<string, { memberIds: string[]; personIds: string[]; waitingCount: number }>();
      for (const row of memberRows) {
        const city = row.home_city.trim().toLowerCase();
        if (!city) continue;
        let bucket = byCity.get(city);
        if (!bucket) {
          bucket = { memberIds: [], personIds: [], waitingCount: 0 };
          byCity.set(city, bucket);
        }
        bucket.memberIds.push(row.member_id);
        if (row.person_id) bucket.personIds.push(row.person_id);
        if (!row.has_recent_match) bucket.waitingCount++;
      }

      for (const [city, bucket] of byCity) {
        const activeAdults = bucket.memberIds.length;
        const openTicketCount = openTicketsByCity.get(city) ?? 0;
        if (activeAdults < kFloor && openTicketCount < kFloor) continue;
        if (activeAdults < kFloor) continue;

        const waitingAdults = bucket.waitingCount >= kFloor ? bucket.waitingCount : 0;

        const tagRows = await tx<{ tag: string }[]>`
          select t.tag, count(distinct f.member_id)::int as cnt
          from network.facets f
          cross join lateral unnest(f.tags) as t(tag)
          where f.app_id = ${appId}
            and f.member_id = any(${tx.array(bucket.memberIds, "TEXT")})
            and f.status = 'confirmed'
            and f.privacy_scope in ('matchable', 'shareable')
          group by t.tag
          having count(distinct f.member_id) >= ${kFloor}
          order by cnt desc, t.tag asc
          limit 8
        `.catch(() => [] as Array<{ tag: string }>);

        let loveBalance: GtmLoveBalance | undefined;
        if (appId === "love") {
          const cohortRows = await tx<{ tag: string; cnt: number }[]>`
            select t.tag, count(distinct f.member_id)::int as cnt
            from network.facets f
            cross join lateral unnest(f.tags) as t(tag)
            where f.app_id = 'love'
              and f.member_id = any(${tx.array(bucket.memberIds, "TEXT")})
              and f.status = 'confirmed'
              and t.tag in (
                'romance:is:woman', 'romance:is:man', 'romance:is:nonbinary',
                'romance:seeks:woman', 'romance:seeks:man', 'romance:seeks:nonbinary'
              )
            group by t.tag
            having count(distinct f.member_id) >= ${kFloor}
          `.catch(() => [] as Array<{ tag: string; cnt: number }>);

          const byGender: Partial<Record<"woman" | "man" | "nonbinary", number>> = {};
          const bySeeking: Partial<Record<"woman" | "man" | "nonbinary", number>> = {};
          for (const row of cohortRows) {
            const count = Number(row.cnt);
            if (count < kFloor) continue;
            if (row.tag.startsWith("romance:is:")) {
              const g = row.tag.slice("romance:is:".length) as "woman" | "man" | "nonbinary";
              byGender[g] = count;
            } else if (row.tag.startsWith("romance:seeks:")) {
              const s = row.tag.slice("romance:seeks:".length) as "woman" | "man" | "nonbinary";
              bySeeking[s] = count;
            }
          }

          const women = byGender.woman;
          const men = byGender.man;
          let deficitSide: GtmLoveBalance["deficitSide"] = "unknown";
          let imbalanceRatio: number | null = null;
          if (women !== undefined && men !== undefined && women > 0 && men > 0) {
            const ratio = Math.max(women, men) / Math.min(women, men);
            imbalanceRatio = Math.round(ratio * 100) / 100;
            if (ratio <= 1.15) deficitSide = "balanced";
            else deficitSide = women < men ? "woman" : "man";
          }

          if (Object.keys(byGender).length > 0 || Object.keys(bySeeking).length > 0) {
            loveBalance = { byGender, bySeeking, deficitSide, imbalanceRatio };
          }
        }

        let careerModes: GtmCareerModeCounts | undefined;
        if (appId === "career" && bucket.personIds.length >= kFloor) {
          const [modeRow] = await tx<{
            jobs_seeking: number;
            jobs_offering: number;
            gigs_seeking: number;
            gigs_offering: number;
            cofounder_open: number;
          }[]>`
            select
              count(*) filter (where jobs_seeking)::int as jobs_seeking,
              count(*) filter (where jobs_offering)::int as jobs_offering,
              count(*) filter (where gigs_seeking)::int as gigs_seeking,
              count(*) filter (where gigs_offering)::int as gigs_offering,
              count(*) filter (where cofounder_open)::int as cofounder_open
            from platform.member_work_modes
            where person_id::text = any(${tx.array(bucket.personIds, "TEXT")})
          `.catch(() => []);

          if (modeRow) {
            const modes: Record<string, number> = {};
            if (Number(modeRow.jobs_seeking) >= kFloor) modes.jobsSeeking = Number(modeRow.jobs_seeking);
            if (Number(modeRow.jobs_offering) >= kFloor) modes.jobsOffering = Number(modeRow.jobs_offering);
            if (Number(modeRow.gigs_seeking) >= kFloor) modes.gigsSeeking = Number(modeRow.gigs_seeking);
            if (Number(modeRow.gigs_offering) >= kFloor) modes.gigsOffering = Number(modeRow.gigs_offering);
            if (Number(modeRow.cofounder_open) >= kFloor) modes.cofounderOpen = Number(modeRow.cofounder_open);
            if (Object.keys(modes).length > 0) careerModes = modes as GtmCareerModeCounts;
          }
        }

        const { deficitScore, priority } = computeDeficitScore({
          activeAdults,
          waitingAdults,
          openTicketCount,
          loveBalance,
        });

        deficits.push({
          city,
          appId,
          desireLane: desireLaneFor(appId),
          activeAdults,
          waitingAdults,
          openTicketCount,
          deficitScore,
          priority,
          topTags: tagRows.map(t => t.tag).filter(t => t.length > 0 && t.length <= 40),
          ...(loveBalance ? { loveBalance } : {}),
          ...(careerModes ? { careerModes } : {}),
        });
      }
    });
  }

  deficits.sort((a, b) =>
    (b.deficitScore - a.deficitScore)
    || (b.waitingAdults - a.waitingAdults)
    || (b.activeAdults - a.activeAdults)
    || a.city.localeCompare(b.city)
    || a.appId.localeCompare(b.appId),
  );

  const supplyGapSignals: GtmSupplyGapSignalView[] = (opts.recentSupplyGapSignals ?? [])
    .filter(sig => {
      if (sig.distinctAdults < kFloor) return false;
      if (normalizedCity && sig.city.trim().toLowerCase() !== normalizedCity) return false;
      if (opts.app && sig.domain !== opts.app && !(opts.app === "ntwrk" && sig.domain === "friendship")) return false;
      return true;
    })
    .map(sig => ({
      city: sig.city,
      domain: sig.domain,
      distinctAdults: sig.distinctAdults,
      tags: [...sig.tags].filter(t => t.length > 0 && t.length <= 40).slice(0, 8),
      emittedAt: new Date(sig.observedAt).toISOString(),
    }));

  return {
    ok: true,
    kFloor,
    generatedAt: new Date(nowMs).toISOString(),
    deficits,
    supplyGapSignals,
  };
}

export interface RecordBridgeSuppressionInput {
  readonly channel: GtmSuppressionChannel;
  readonly rawContact: string;
  readonly source: GtmSuppressionSource;
  readonly reason: string;
  readonly permanent?: boolean;
  readonly suppressUntilMs?: number | null;
  readonly phoneHash?: string | null;
  readonly atMs: number;
}

/**
 * Records a zero-PII cross-service suppression digest in `platform.gtm_suppression_digests`
 * using the configured shared scheme (`GTM_SUPPRESSION_HMAC_KEY` or canonical SHA-256).
 * Preserves `permanent = true` monotonically so a permanent opt-out can never be downgraded.
 */
export async function recordBridgeSuppressionDigest(
  sql: SQL,
  env: Env,
  input: RecordBridgeSuppressionInput,
): Promise<string | undefined> {
  const allowUnsalted = allowUnsaltedGtmDigests(env);
  const scheme = activeGtmDigestScheme(env.GTM_SUPPRESSION_HMAC_KEY, { allowUnsaltedSha256: allowUnsalted });
  if (!scheme) return undefined;
  const computed = bridgeContactDigest(input.channel, input.rawContact, env.GTM_SUPPRESSION_HMAC_KEY, { allowUnsaltedSha256: allowUnsalted });
  if (!computed) return undefined;
  const permanent = input.permanent !== false;
  const atDate = new Date(input.atMs);
  const untilDate = !permanent && input.suppressUntilMs ? new Date(input.suppressUntilMs) : null;
  const reason = input.reason.trim().slice(0, 64) || "stopped";
  try {
    await withGtmBridgeScope(sql, tx => tx`
      insert into platform.gtm_suppression_digests (
        contact_digest, digest_scheme, channel, source, reason, permanent, suppress_until, phone_hash, created_at, updated_at
      ) values (
        ${computed.digest}, ${computed.digestScheme}, ${input.channel}, ${input.source}, ${reason},
        ${permanent}, ${untilDate}, ${input.phoneHash ?? null}, ${atDate}, ${atDate}
      )
      on conflict (contact_digest) do update set
        permanent = platform.gtm_suppression_digests.permanent or excluded.permanent,
        suppress_until = case
          when platform.gtm_suppression_digests.permanent or excluded.permanent then null
          else greatest(coalesce(platform.gtm_suppression_digests.suppress_until, excluded.suppress_until), excluded.suppress_until)
        end,
        reason = case
          when platform.gtm_suppression_digests.permanent and not excluded.permanent then platform.gtm_suppression_digests.reason
          else excluded.reason
        end,
        phone_hash = coalesce(platform.gtm_suppression_digests.phone_hash, excluded.phone_hash),
        updated_at = greatest(platform.gtm_suppression_digests.updated_at, excluded.updated_at)
    `);
    return computed.digest;
  } catch (err) {
    if ((err as { code?: string })?.code === "42P01") return undefined;
    throw err;
  }
}

/**
 * Checks whether a phone or email is suppressed in `platform.gtm_suppression_digests`
 * (including inbound AutoGTM STOP digests for contacts not yet seen in The Network).
 */
export async function isBridgeDigestSuppressed(
  sql: SQL,
  env: Env,
  channel: GtmSuppressionChannel,
  rawContact: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const allowUnsalted = allowUnsaltedGtmDigests(env);
  const scheme = activeGtmDigestScheme(env.GTM_SUPPRESSION_HMAC_KEY, { allowUnsaltedSha256: allowUnsalted });
  if (!scheme) return false;
  const computed = bridgeContactDigest(channel, rawContact, env.GTM_SUPPRESSION_HMAC_KEY, { allowUnsaltedSha256: allowUnsalted });
  if (!computed) return false;
  try {
    const [row] = await withGtmBridgeScope(sql, tx => tx<{ ok: boolean }[]>`
      select true as ok
      from platform.gtm_suppression_digests
      where contact_digest = ${computed.digest}
        and digest_scheme = ${computed.digestScheme}
        and channel = ${channel}
        and (permanent or suppress_until is null or suppress_until > ${new Date(nowMs)})
      limit 1
    `);
    return row?.ok === true;
  } catch (err) {
    if ((err as { code?: string })?.code === "42P01") return false;
    throw err;
  }
}

function suppressionCursor(value: string) {
  const [time, tie, ...extra] = value.split("~");
  const date = parseIsoOrNull(time);
  if (!date || extra.length || (tie !== undefined && !isValidGtmDigestHex(tie))) return;
  return { at: date.getTime(), tie };
}

export interface ListSuppressionsOptions {
  readonly since?: string | null;
  readonly limit?: number;
  readonly channel?: GtmSuppressionChannel;
  readonly source?: GtmSuppressionSource;
  readonly nowMs?: number;
}

export async function listGtmSuppressions(
  sql: SQL,
  env: Env,
  opts: ListSuppressionsOptions = {},
): Promise<GtmSuppressionListResponse | { ok: false; status: number; error: string }> {
  const hmacKey = env.GTM_SUPPRESSION_HMAC_KEY;
  const allowUnsalted = allowUnsaltedGtmDigests(env);
  const digestScheme = activeGtmDigestScheme(hmacKey, { allowUnsaltedSha256: allowUnsalted });
  if (!digestScheme) {
    return { ok: false, status: 503, error: "gtm_suppression_key_not_configured" };
  }
  const nowMs = opts.nowMs ?? Date.now();
  const nowDate = new Date(nowMs);
  const limit = Math.max(1, Math.min(GTM_SUPPRESSIONS_MAX_BATCH, Math.floor(opts.limit ?? GTM_SUPPRESSIONS_DEFAULT_LIMIT)));
  const cursor = opts.since ? suppressionCursor(opts.since) : undefined;

  const byDigest = new Map<string, GtmSuppressionRecord>();
  const addRecord = (rec: GtmSuppressionRecord) => {
    const prev = byDigest.get(rec.digest);
    if (!prev) {
      byDigest.set(rec.digest, rec);
      return;
    }
    const prevMs = Date.parse(prev.at);
    const nextMs = Date.parse(rec.at);
    byDigest.set(rec.digest, {
      ...prev,
      permanent: prev.permanent || rec.permanent,
      reason: prev.permanent && !rec.permanent ? prev.reason : rec.reason,
      at: nextMs >= prevMs ? rec.at : prev.at,
    });
  };

  // 1. Persisted cross-service suppression digests (both network & autogtm origins).
  try {
    const stored = await withGtmBridgeScope(sql, tx => tx<{
      contact_digest: string;
      channel: GtmSuppressionChannel;
      reason: string;
      permanent: boolean;
      source: GtmSuppressionSource;
      updated_at: Date | string;
    }[]>`
      select contact_digest, channel, reason, permanent, source, updated_at
      from platform.gtm_suppression_digests
      where digest_scheme = ${digestScheme}
        and (permanent or suppress_until is null or suppress_until > ${nowDate})
        and (${opts.channel ?? null}::text is null or channel = ${opts.channel ?? null})
        and (${opts.source ?? null}::text is null or source = ${opts.source ?? null})
      order by updated_at asc, contact_digest asc
    `);
    for (const row of stored) {
      addRecord({
        digest: row.contact_digest,
        channel: row.channel,
        reason: row.reason,
        permanent: row.permanent === true,
        source: row.source,
        at: new Date(row.updated_at).toISOString(),
      });
    }
  } catch (err) {
    if ((err as { code?: string })?.code !== "42P01") throw err;
  }

  // 2. Live projection of active carrier/SMS STOPs from platform.consent_events (where latest
  //    consent for the phone is opted_out) and banned/suppressed phones still bound in phone_identities.
  if ((!opts.channel || opts.channel === "phone") && (!opts.source || opts.source === "network")) {
    const latestConsents = await sql<{ e164: string; state: string; source: string; at: Date | string }[]>`
      select distinct on (e164) e164, state, source, at
      from platform.consent_events
      order by e164, at desc, id desc
    `.catch(() => [] as Array<{ e164: string; state: string; source: string; at: Date | string }>);
    for (const row of latestConsents) {
      if (row.state !== "opted_out") continue;
      const computed = bridgeContactDigest("phone", row.e164, hmacKey, { allowUnsaltedSha256: allowUnsalted });
      if (!computed) continue;
      addRecord({
        digest: computed.digest,
        channel: "phone",
        reason: row.source === "carrier_stop" ? "stopped" : "opted_out",
        permanent: true,
        source: "network",
        at: new Date(row.at).toISOString(),
      });
    }

    const bannedOrSuppressedPhones = await sql<{ e164: string; reason: string; at: Date | string }[]>`
      select pi.e164, s.reason, s.at
      from platform.phone_identities pi
      join platform.people p on p.id = pi.person_id
      join platform.suppression s on s.phone_hash = p.phone_hash
      union all
      select pi.e164, 'banned' as reason, b.at
      from platform.phone_identities pi
      join platform.people p on p.id = pi.person_id
      join platform.bans b on b.phone_hash = p.phone_hash or (b.scope = 'person' and b.person_id = p.id)
    `.catch(() => [] as Array<{ e164: string; reason: string; at: Date | string }>);
    for (const row of bannedOrSuppressedPhones) {
      const computed = bridgeContactDigest("phone", row.e164, hmacKey, { allowUnsaltedSha256: allowUnsalted });
      if (!computed) continue;
      addRecord({
        digest: computed.digest,
        channel: "phone",
        reason: row.reason || "stopped",
        permanent: true,
        source: "network",
        at: new Date(row.at).toISOString(),
      });
    }
  }

  const ties = new Map<string, string>();
  const orderKey = (item: GtmSuppressionRecord) => {
    const cached = ties.get(item.digest);
    if (cached) return cached;
    const key = createHash("sha256").update("gtm-page:" + item.digest).digest("hex");
    ties.set(item.digest, key);
    return key;
  };
  const sorted = [...byDigest.values()]
    .filter(item => {
      if (!cursor) return true;
      const at = Date.parse(item.at);
      return at > cursor.at || (at === cursor.at && cursor.tie !== undefined && orderKey(item).localeCompare(cursor.tie) > 0);
    })
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || orderKey(a).localeCompare(orderKey(b)));

  const hasMore = sorted.length > limit;
  const page = sorted.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = !last ? opts.since ?? null : sorted[limit]?.at === last.at
    ? last.at + "~" + orderKey(last)
    : last.at;

  return {
    ok: true,
    digestScheme,
    items: page,
    nextCursor,
    hasMore,
  };
}

export async function ingestGtmSuppressions(
  sql: SQL,
  env: Env,
  input: {
    readonly digestScheme: GtmDigestScheme;
    readonly items: readonly GtmSuppressionIngestItem[];
  },
  opts: {
    readonly nowMs?: number;
    readonly phoneHash?: (e164: string) => string;
  } = {},
): Promise<GtmSuppressionIngestResponse | { ok: false; status: number; error: string }> {
  const hmacKey = env.GTM_SUPPRESSION_HMAC_KEY;
  const allowUnsalted = allowUnsaltedGtmDigests(env);
  const expectedScheme = activeGtmDigestScheme(hmacKey, { allowUnsaltedSha256: allowUnsalted });
  if (!expectedScheme) {
    return { ok: false, status: 503, error: "gtm_suppression_key_not_configured" };
  }
  if (input.digestScheme !== expectedScheme) {
    return { ok: false, status: 409, error: "digest_scheme_mismatch" };
  }
  if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > GTM_SUPPRESSIONS_MAX_BATCH) {
    return { ok: false, status: 400, error: "invalid_suppression_batch" };
  }

  const nowMs = opts.nowMs ?? Date.now();
  const normalized: Array<{
    digest: string;
    channel: GtmSuppressionChannel;
    reason: string;
    permanent: boolean;
    atDate: Date;
  }> = [];

  for (const raw of input.items) {
    if (!raw || typeof raw !== "object") return { ok: false, status: 400, error: "invalid_suppression_item" };
    if (!isValidGtmDigestHex(raw.digest)) return { ok: false, status: 400, error: "invalid_digest" };
    if (raw.channel !== "phone" && raw.channel !== "email") return { ok: false, status: 400, error: "invalid_channel" };
    const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
    if (!reason || reason.length > 64 || /[\r\n\0]/.test(reason) || piiLike(reason)) {
      return { ok: false, status: 400, error: "invalid_reason" };
    }
    const atDate = parseIsoOrNull(raw.at) ?? new Date(nowMs);
    normalized.push({
      digest: raw.digest,
      channel: raw.channel,
      reason,
      permanent: raw.permanent !== false,
      atDate,
    });
  }

  // Deduplicate within the incoming batch (preserving permanence).
  const deduped = new Map<string, (typeof normalized)[number]>();
  for (const item of normalized) {
    const prev = deduped.get(item.digest);
    if (!prev) {
      deduped.set(item.digest, item);
    } else {
      deduped.set(item.digest, {
        ...prev,
        permanent: prev.permanent || item.permanent,
        reason: prev.permanent && !item.permanent ? prev.reason : item.reason,
        atDate: item.atDate.getTime() >= prev.atDate.getTime() ? item.atDate : prev.atDate,
      });
    }
  }

  let inserted = 0;
  let retained = 0;
  let matchedPlatformPhones = 0;

  await withGtmBridgeScope(sql, async tx => {
    const incomingPhoneDigests = new Set(
      [...deduped.values()].filter(i => i.channel === "phone").map(i => i.digest),
    );
    const digestToPlatformPhoneHash = new Map<string, string>();
    if (incomingPhoneDigests.size > 0 && opts.phoneHash) {
      const knownPhones = await tx<{ e164: string }[]>`
        select e164 from platform.phone_identities
      `.catch(() => [] as Array<{ e164: string }>);
      for (const row of knownPhones) {
        const computed = bridgeContactDigest("phone", row.e164, hmacKey, { allowUnsaltedSha256: allowUnsalted });
        if (computed && incomingPhoneDigests.has(computed.digest)) {
          digestToPlatformPhoneHash.set(computed.digest, opts.phoneHash(row.e164));
        }
      }
    }

    for (const item of deduped.values()) {
      const platformPhoneHash = digestToPlatformPhoneHash.get(item.digest) ?? null;
      const [existing] = await tx<{ contact_digest: string }[]>`
        select contact_digest from platform.gtm_suppression_digests where contact_digest = ${item.digest}
      `;
      await tx`
        insert into platform.gtm_suppression_digests (
          contact_digest, digest_scheme, channel, source, reason, permanent, suppress_until, phone_hash, created_at, updated_at
        ) values (
          ${item.digest}, ${expectedScheme}, ${item.channel}, 'autogtm', ${item.reason},
          ${item.permanent}, null, ${platformPhoneHash}, ${item.atDate}, ${item.atDate}
        )
        on conflict (contact_digest) do update set
          permanent = platform.gtm_suppression_digests.permanent or excluded.permanent,
          suppress_until = case
            when platform.gtm_suppression_digests.permanent or excluded.permanent then null
            else platform.gtm_suppression_digests.suppress_until
          end,
          phone_hash = coalesce(platform.gtm_suppression_digests.phone_hash, excluded.phone_hash),
          updated_at = greatest(platform.gtm_suppression_digests.updated_at, excluded.updated_at)
      `;
      if (existing) retained++;
      else inserted++;

      if (platformPhoneHash) {
        matchedPlatformPhones++;
        await tx`
          insert into platform.suppression (phone_hash, reason, at)
          values (${platformPhoneHash}, 'autogtm_stop', ${item.atDate})
          on conflict (phone_hash) do nothing
        `;
      }
    }
  });

  return {
    ok: true,
    digestScheme: expectedScheme,
    accepted: deduped.size,
    inserted,
    retained,
    matchedPlatformPhones,
  };
}

export interface QueryAttributionSummaryOptions {
  readonly since?: string | null;
  readonly until?: string | null;
  readonly app?: AppId;
  readonly minK?: number;
  readonly nowMs?: number;
}

export async function queryGtmAttributionSummary(
  sql: SQL,
  opts: QueryAttributionSummaryOptions = {},
): Promise<GtmAttributionSummaryResponse> {
  const kFloor = Math.max(GTM_K_ANONYMITY_FLOOR, Math.floor(opts.minK ?? GTM_K_ANONYMITY_FLOOR));
  const nowMs = opts.nowMs ?? Date.now();
  const sinceDate = parseIsoOrNull(opts.since);
  const untilDate = parseIsoOrNull(opts.until) ?? new Date(nowMs);
  const sinceDay = sinceDate ? sinceDate.toISOString().slice(0, 10) : null;
  const untilDay = untilDate.toISOString().slice(0, 10);

  const signupRows = await sql<{
    app_id: string;
    entry_surface: string;
    utm_source: string | null;
    utm_medium: string | null;
    utm_campaign: string | null;
    utm_content: string | null;
    qr_code: string | null;
    mc_code: string | null;
    signups: number;
    adult_verified_signups: number;
    first_at: Date | string;
    last_at: Date | string;
  }[]>`
    select
      app_id,
      entry_surface,
      utm_source,
      utm_medium,
      utm_campaign,
      utm_content,
      qr_code,
      mc_code,
      count(*)::int as signups,
      count(*) filter (where is_adult_verified)::int as adult_verified_signups,
      min(attributed_at) as first_at,
      max(attributed_at) as last_at
    from platform.signup_attribution
    where (${opts.app ?? null}::text is null or app_id = ${opts.app ?? null})
      and (${sinceDate}::timestamptz is null or attributed_at >= ${sinceDate})
      and attributed_at <= ${untilDate}
    group by app_id, entry_surface, utm_source, utm_medium, utm_campaign, utm_content, qr_code, mc_code
    having count(*) >= ${kFloor}
    order by signups desc, last_at desc, app_id asc
    limit 200
  `.catch(() => []);

  const signups: GtmAttributionSignupBucket[] = [];
  for (const row of signupRows) {
    const appId = toAppId(row.app_id);
    if (!appId) continue;
    const total = Number(row.signups);
    const verified = Number(row.adult_verified_signups);
    if (total < kFloor) continue;
    signups.push({
      appId,
      entrySurface: row.entry_surface,
      utmSource: row.utm_source ?? null,
      utmMedium: row.utm_medium ?? null,
      utmCampaign: row.utm_campaign ?? null,
      utmContent: row.utm_content ?? null,
      qrCode: row.qr_code ?? null,
      mcCode: row.mc_code ?? null,
      signups: total,
      adultVerifiedSignups: verified >= kFloor ? verified : 0,
      firstAt: new Date(row.first_at).toISOString(),
      lastAt: new Date(row.last_at).toISOString(),
    });
  }

  const funnelRows = await withGtmBridgeScope(sql, tx => tx<{
    app_id: string;
    event: string;
    utm_source: string;
    utm_medium: string;
    utm_campaign: string;
    utm_content: string;
    qr_batch: string;
    ref: string;
    cta: string;
    total_count: number;
    first_day: Date | string;
    last_day: Date | string;
  }[]>`
    select
      app_id,
      event,
      utm_source,
      utm_medium,
      utm_campaign,
      utm_content,
      qr_batch,
      ref,
      cta,
      sum(event_count)::int as total_count,
      min(day)::text as first_day,
      max(day)::text as last_day
    from platform.site_telemetry_daily
    where (${opts.app ?? null}::text is null or app_id = ${opts.app ?? null})
      and (${sinceDay}::date is null or day >= ${sinceDay}::date)
      and day <= ${untilDay}::date
    group by app_id, event, utm_source, utm_medium, utm_campaign, utm_content, qr_batch, ref, cta
    having sum(event_count) >= ${kFloor}
    order by total_count desc, last_day desc, app_id asc
    limit 200
  `).catch(() => []);

  const funnelEvents: GtmAttributionFunnelBucket[] = [];
  for (const row of funnelRows) {
    const appId = toAppId(row.app_id);
    if (!appId) continue;
    const count = Number(row.total_count);
    if (count < kFloor) continue;
    funnelEvents.push({
      appId,
      event: row.event,
      utmSource: row.utm_source || null,
      utmMedium: row.utm_medium || null,
      utmCampaign: row.utm_campaign || null,
      utmContent: row.utm_content || null,
      qrBatch: row.qr_batch || null,
      ref: row.ref || null,
      cta: row.cta || null,
      count,
      firstDay: String(row.first_day).slice(0, 10),
      lastDay: String(row.last_day).slice(0, 10),
    });
  }

  return {
    ok: true,
    kFloor,
    since: sinceDate ? sinceDate.toISOString() : null,
    until: untilDate.toISOString(),
    signups,
    funnelEvents,
  };
}

export async function ingestGtmTelemetryEvent(
  sql: SQL,
  payload: unknown,
  nowMs = Date.now(),
  opts: { maxDailyBuckets?: number } = {},
): Promise<{ ok: true; overflowed?: boolean } | { ok: false; error: string }> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: "invalid_telemetry" };
  }
  const input = payload as Record<string, unknown>;
  const event = typeof input.event === "string" ? input.event.trim() : "";
  const appId = toAppId(input.app);
  if (!event || !ALLOWED_TELEMETRY_EVENTS.has(event) || !appId) {
    return { ok: false, error: "invalid_telemetry" };
  }
  const rawTs = typeof input.ts === "number" && Number.isFinite(input.ts) && input.ts > 0 ? input.ts : nowMs;
  // Clamp event timestamps to a bounded window around `nowMs` so attackers cannot spray arbitrary dates to bloat rows.
  const tsMs = Math.max(nowMs - 7 * DAY, Math.min(nowMs + DAY, rawTs));
  const day = new Date(tsMs).toISOString().slice(0, 10);
  const utmSource = cleanTelemetryField(input.utmSource);
  const utmMedium = cleanTelemetryField(input.utmMedium);
  const utmCampaign = cleanTelemetryField(input.utmCampaign);
  let utmContent = cleanTelemetryField(input.utmContent);
  let qrBatch = cleanTelemetryField(input.qrBatch);
  let ref = cleanTelemetryField(input.ref);
  let cta = cleanTelemetryField(input.cta, 48);
  const maxDailyBuckets = Math.max(1, Math.floor(opts.maxDailyBuckets ?? GTM_TELEMETRY_MAX_DAILY_BUCKETS));

  return withGtmBridgeScope(sql, async tx => {
    // Hot path: increment an already-existing bucket without scanning/counting daily cardinality.
    const updated = await tx<{ day: string }[]>`
      update platform.site_telemetry_daily
      set event_count = event_count + 1,
          updated_at = greatest(updated_at, ${new Date(nowMs)})
      where day = ${day}::date
        and app_id = ${appId}
        and event = ${event}
        and utm_source = ${utmSource}
        and utm_medium = ${utmMedium}
        and utm_campaign = ${utmCampaign}
        and utm_content = ${utmContent}
        and qr_batch = ${qrBatch}
        and ref = ${ref}
        and cta = ${cta}
      returning day::text as day
    `;
    if (updated.length > 0) return { ok: true };

    // New bucket: enforce daily per-(day, app_id) cardinality cap to prevent PK table bloat.
    let overflowed = false;
    const [bucketCount] = await tx<{ n: number }[]>`
      select count(*)::int as n
      from platform.site_telemetry_daily
      where day = ${day}::date and app_id = ${appId}
    `;
    if (Number(bucketCount?.n ?? 0) >= maxDailyBuckets) {
      overflowed = true;
      utmContent = "__overflow__";
      qrBatch = "";
      ref = "";
      cta = "";
    }

    await tx`
      insert into platform.site_telemetry_daily (
        day, app_id, event, utm_source, utm_medium, utm_campaign, utm_content, qr_batch, ref, cta, event_count, updated_at
      ) values (
        ${day}::date, ${appId}, ${event}, ${utmSource}, ${utmMedium}, ${utmCampaign}, ${utmContent},
        ${qrBatch}, ${ref}, ${cta}, 1, ${new Date(nowMs)}
      )
      on conflict (day, app_id, event, utm_source, utm_medium, utm_campaign, utm_content, qr_batch, ref, cta)
      do update set
        event_count = platform.site_telemetry_daily.event_count + 1,
        updated_at = greatest(platform.site_telemetry_daily.updated_at, excluded.updated_at)
    `;
    return overflowed ? { ok: true, overflowed: true } : { ok: true };
  });
}

export interface GtmBridgeDeps {
  readonly sql: SQL;
  readonly env: Env;
  readonly now: () => number;
  readonly phoneHash?: (e164: string) => string;
  readonly recentSupplyGapSignals?: () => readonly SupplyGapPocketSignal[];
  readonly maxTelemetryDailyBuckets?: number;
  readonly replayCache?: Map<string, number>;
}

export function isGtmBridgePath(pathname: string): boolean {
  return pathname === GTM_BRIDGE_PATHS.supplyDeficits
    || pathname === GTM_BRIDGE_PATHS.suppressions
    || pathname === GTM_BRIDGE_PATHS.attributionSummary
    || pathname === GTM_BRIDGE_PATHS.telemetry;
}

export async function handleGtmBridgeRequest(deps: GtmBridgeDeps, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const pathWithQuery = url.pathname + url.search;
  const nowMs = deps.now();
  const nowS = Math.floor(nowMs / 1000);

  const cap = path === GTM_BRIDGE_PATHS.suppressions
    ? GTM_BRIDGE_SUPPRESSIONS_MAX_BODY
    : path === GTM_BRIDGE_PATHS.telemetry
      ? GTM_BRIDGE_TELEMETRY_MAX_BODY
      : 64 * 1024;

  let rawBody = "";
  if (req.method !== "GET" && req.method !== "HEAD") {
    const bytes = await readCapped(req, cap);
    if (bytes === "too_large") return noStoreJson({ ok: false, error: "payload_too_large" }, 413);
    try {
      rawBody = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return noStoreJson({ ok: false, error: "invalid_utf8" }, 400);
    }
  }

  // Telemetry sink accepts either the Pages Worker proxy signature (PLATFORM_PROXY_SECRET)
  // or dedicated GTM_BRIDGE_SECRET HMAC auth.
  if (path === GTM_BRIDGE_PATHS.telemetry) {
    if (req.method !== "POST") return noStoreJson({ ok: false, error: "method_not_allowed" }, 405);
    const proxySecret = deps.env.PLATFORM_PROXY_SECRET;
    const proxyPrev = deps.env.PLATFORM_PROXY_SECRET_PREVIOUS;
    const proxyOk = Boolean(
      (proxySecret && await verifyProxyHeaders(req, proxySecret, nowS))
      || (proxyPrev && await verifyProxyHeaders(req, proxyPrev, nowS)),
    );
    if (!proxyOk) {
      const bridgeAuth = verifyGtmBridgeAuth(deps.env.GTM_BRIDGE_SECRET, {
        method: req.method,
        path: pathWithQuery,
        headers: req.headers,
        body: rawBody,
        nowS,
        allowStaticBearer: allowStaticGtmBearer(deps.env),
      });
      if (!bridgeAuth.ok) {
        return noStoreJson(
          { ok: false, error: bridgeAuth.reason === "no_secret" && !proxySecret ? "gtm_bridge_not_configured" : bridgeAuth.reason },
          bridgeAuth.reason === "no_secret" && !proxySecret ? 503 : 401,
        );
      }
      if (bridgeAuth.mode === "hmac") {
        const cache = deps.replayCache ?? gtmReplayCache;
        if (!recordBridgeReplayId(cache, `${req.method}:${path}:${bridgeAuth.id}`, nowS)) {
          return noStoreJson({ ok: false, error: "replayed" }, 401);
        }
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return noStoreJson({ ok: false, error: "invalid_json" }, 400);
    }
    const ingested = await ingestGtmTelemetryEvent(deps.sql, parsed, nowMs, {
      ...(deps.maxTelemetryDailyBuckets !== undefined ? { maxDailyBuckets: deps.maxTelemetryDailyBuckets } : {}),
    });
    if (!ingested.ok) return noStoreJson({ ok: false, error: ingested.error }, 400);
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }

  // All other /internal/gtm/* routes strictly require GTM_BRIDGE_SECRET HMAC auth (never staff tokens!).
  const auth = verifyGtmBridgeAuth(deps.env.GTM_BRIDGE_SECRET, {
    method: req.method,
    path: pathWithQuery,
    headers: req.headers,
    body: rawBody,
    nowS,
    allowStaticBearer: allowStaticGtmBearer(deps.env),
  });
  if (!auth.ok) {
    return noStoreJson(
      { ok: false, error: auth.reason === "no_secret" ? "gtm_bridge_not_configured" : auth.reason },
      auth.reason === "no_secret" ? 503 : 401,
    );
  }
  if (auth.mode === "hmac") {
    const cache = deps.replayCache ?? gtmReplayCache;
    if (!recordBridgeReplayId(cache, `${req.method}:${path}:${auth.id}`, nowS)) {
      return noStoreJson({ ok: false, error: "replayed" }, 401);
    }
  }

  if (path === GTM_BRIDGE_PATHS.supplyDeficits) {
    if (req.method !== "GET") return noStoreJson({ ok: false, error: "method_not_allowed" }, 405);
    const rawCity = url.searchParams.get("city")?.trim().toLowerCase() || undefined;
    if (rawCity && !isCity(rawCity)) return noStoreJson({ ok: false, error: "invalid_city" }, 400);
    const rawApp = url.searchParams.get("app")?.trim().toLowerCase() || undefined;
    const app = rawApp ? toAppId(rawApp) : undefined;
    if (rawApp && (!app || !isAppId(app))) return noStoreJson({ ok: false, error: "invalid_app" }, 400);
    const minK = clampKFloor(url.searchParams.get("minK"));
    const data = await queryGtmSupplyDeficits(deps.sql, {
      city: rawCity,
      app,
      minK,
      nowMs,
      recentSupplyGapSignals: deps.recentSupplyGapSignals?.(),
    });
    return noStoreJson(data, 200);
  }

  if (path === GTM_BRIDGE_PATHS.suppressions) {
    if (req.method === "GET") {
      const since = url.searchParams.get("since");
      if (since && !suppressionCursor(since)) return noStoreJson({ ok: false, error: "invalid_since" }, 400);
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit ? Number(rawLimit) : GTM_SUPPRESSIONS_DEFAULT_LIMIT;
      if (!Number.isInteger(limit) || limit < 1 || limit > GTM_SUPPRESSIONS_MAX_BATCH) {
        return noStoreJson({ ok: false, error: "invalid_limit" }, 400);
      }
      const rawChannel = url.searchParams.get("channel")?.trim().toLowerCase() || undefined;
      if (rawChannel && rawChannel !== "phone" && rawChannel !== "email") {
        return noStoreJson({ ok: false, error: "invalid_channel" }, 400);
      }
      const rawSource = url.searchParams.get("source")?.trim().toLowerCase() || undefined;
      if (rawSource && rawSource !== "network" && rawSource !== "autogtm") {
        return noStoreJson({ ok: false, error: "invalid_source" }, 400);
      }
      const data = await listGtmSuppressions(deps.sql, deps.env, {
        since,
        limit,
        channel: rawChannel as GtmSuppressionChannel | undefined,
        source: rawSource as GtmSuppressionSource | undefined,
        nowMs,
      });
      if (!data.ok) return noStoreJson({ ok: false, error: data.error }, data.status);
      return noStoreJson(data, 200);
    }
    if (req.method === "POST") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return noStoreJson({ ok: false, error: "invalid_json" }, 400);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return noStoreJson({ ok: false, error: "invalid_payload" }, 400);
      }
      const body = parsed as Record<string, unknown>;
      const digestScheme = body.digestScheme;
      if (digestScheme !== "sha256" && digestScheme !== "hmac-sha256") {
        return noStoreJson({ ok: false, error: "invalid_digest_scheme" }, 400);
      }
      const res = await ingestGtmSuppressions(
        deps.sql,
        deps.env,
        { digestScheme, items: body.items as GtmSuppressionIngestItem[] },
        { nowMs, phoneHash: deps.phoneHash },
      );
      if (!res.ok) return noStoreJson({ ok: false, error: res.error }, res.status);
      return noStoreJson(res, 200);
    }
    return noStoreJson({ ok: false, error: "method_not_allowed" }, 405);
  }

  if (path === GTM_BRIDGE_PATHS.attributionSummary) {
    if (req.method !== "GET") return noStoreJson({ ok: false, error: "method_not_allowed" }, 405);
    const since = url.searchParams.get("since");
    const until = url.searchParams.get("until");
    if (since && !parseIsoOrNull(since)) return noStoreJson({ ok: false, error: "invalid_since" }, 400);
    if (until && !parseIsoOrNull(until)) return noStoreJson({ ok: false, error: "invalid_until" }, 400);
    const rawApp = url.searchParams.get("app")?.trim().toLowerCase() || undefined;
    const app = rawApp ? toAppId(rawApp) : undefined;
    if (rawApp && (!app || !isAppId(app))) return noStoreJson({ ok: false, error: "invalid_app" }, 400);
    const minK = clampKFloor(url.searchParams.get("minK"));
    const data = await queryGtmAttributionSummary(deps.sql, { since, until, app, minK, nowMs });
    return noStoreJson(data, 200);
  }

  return noStoreJson({ ok: false, error: "not_found" }, 404);
}
