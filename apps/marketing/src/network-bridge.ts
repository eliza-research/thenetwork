import { randomUUID } from "node:crypto";
import { getCity } from "../../../packages/core/src/cities.ts";
import { RealClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  scoreExternalProspect,
  type ExternalProspectScoreResult,
  type ExternalProspectScoringInput,
} from "../../../packages/core/src/externalMatchmaker.ts";
import { discardPendingPlatformStop, lockPlatformSuppression } from "../../../packages/core/src/runtime/platform-suppression.ts";
import type { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { isDeployedEnvironment } from "./compliance-runtime.ts";
import { APOLLO_SETTLEMENT_KEY_PREFIX, DEFAULT_OUTBOUND_BACKLOG_LIMIT, DEFAULT_REVIEW_BACKLOG_LIMIT } from "./constants.ts";
import {
  evaluateQueuePressure,
  isSupplyDemandCellReportable,
  keyedContactHash,
  normalizeE164Phone,
  platformPhoneHash,
} from "./policy.ts";
import type { MarketingStore } from "./store.ts";
import type {
  BdDeal,
  BdVenueCandidate,
  BrandAppId,
  CityAppDemandSignal,
  ContactFenceVerdict,
  HumanPartner,
  NetworkSupplyDemandSnapshot,
} from "./types.ts";

export type CostLedgerKind =
  | "llm"
  | "photo_rating"
  | "otp_verify"
  | "blooio_line"
  | "sms_fallback"
  | "other";

export interface CostLedgerWriteInput {
  id?: string;
  appId: BrandAppId;
  provider: string;
  kind: CostLedgerKind;
  quantity?: number;
  unitCostUsd?: number;
  costUsd: number;
  estimated?: boolean;
  detail?: Record<string, unknown>;
}

const VENUE_CLOSURE_STATUSES = ["suspect_closed", "closed_temporary", "closed_permanent"];

export function closureVenueNameKey(city: string, name: string): string {
  return `${city.trim().toLowerCase()}:${name.trim().normalize("NFC").toLowerCase()}`;
}

export interface VenueClosureSignal {
  venueId: string;
  city: string;
  name: string;
  status: string;
  closureReports: number;
}

export interface BdVenueCandidateOptions {
  neighborhood?: string;
  address?: string;
  category?: string;
  isBarOnly?: boolean;
  nowIso?: string;
}

export interface ContactFenceInput {
  phone?: string | null;
  phoneHash?: string | null;
  email?: string | null;
  handleHash?: string | null;
  contactHash?: string | null;
  todayIso?: string;
}

export type PlatformStopForwardInput = { reason: string } & ({ phone: string } | { platformPhoneHash: string });

export interface ThrottleIntakeResult {
  paused: boolean;
  reason?: string;
  signal?: CityAppDemandSignal;
}

export interface NetworkBridgePing {
  ok: boolean;
  mode: "platform_pg" | "standalone_fallback";
  bridgeFunctionsPresent: boolean;
}

export interface SupplyDeficitSignal {
  readonly appId: BrandAppId;
  readonly city: string;
  readonly domain: string;
  readonly desireLane: string;
  readonly activeAdultBucket: number;
  readonly unmetAdultBucket: number;
  readonly deficitRatioBps: number;
  readonly topTags: readonly string[];
  readonly signalSource: string;
  readonly urgencyScore: number;
}

export interface NetworkCoreBridge {
  checkContactFence(input: ContactFenceInput): Promise<ContactFenceVerdict>;
  forwardPlatformStop?(input: PlatformStopForwardInput, db?: SQL): Promise<boolean>;
  retryPendingPlatformStops?(): Promise<void>;
  getDemandAndPressure(city?: string | null): Promise<CityAppDemandSignal[]>;
  getSupplyDemandK5(city?: string | null): Promise<NetworkSupplyDemandSnapshot>;
  getSupplyDeficits?(city?: string | null): Promise<SupplyDeficitSignal[]>;
  shouldThrottleIntake(city: string, appId: BrandAppId): Promise<ThrottleIntakeResult>;
  getVenueClosureSignals(city?: string | null): Promise<VenueClosureSignal[]>;
  recordOperationalCost(entry: CostLedgerWriteInput): Promise<boolean>;
  projectPendingApolloCosts?(holdId?: string): Promise<void>;
  recordCostLedgerEntry(entry: CostLedgerWriteInput): Promise<boolean>;
  ping(): Promise<NetworkBridgePing>;
}

/**
 * Converts anonymized k>=5 Network supply-deficit signals into bounded bandit steering multipliers
 * keyed by `${city}:${desireLane}`, `${city}:${appId}`, and `${desireLane}` (range [0.75, 2.25]).
 */
export function computeDemandSteeringWeights(
  deficits: readonly SupplyDeficitSignal[],
): Readonly<Record<string, number>> {
  const weights: Record<string, number> = {};
  for (const d of deficits) {
    const city = d.city.trim().toLowerCase();
    const lane = d.desireLane.trim().toLowerCase();
    const app = d.appId;
    const urgency = Math.max(0, Math.min(1, Number.isFinite(d.urgencyScore) ? d.urgencyScore : 0));
    if (urgency <= 0) continue;
    const mult = Number((1 + urgency * 1.25).toFixed(4));
    const keys = [
      `${city}:${lane}`,
      `${city}:${app}`,
      lane,
    ];
    for (const k of keys) {
      weights[k] = Math.max(weights[k] ?? 1, mult);
    }
  }
  return weights;
}

export interface DeficitRankedProspect<T> {
  readonly prospect: T;
  readonly pps: ExternalProspectScoreResult;
}

/**
 * Scores and ranks external prospects using Wave 1B's deterministic 6-dimension PPS scorer
 * informed by live Network supply-deficit signals, filtering out fail-closed blocked prospects.
 */
export function rankProspectsWithDeficitPps<T>(
  prospects: readonly T[],
  deficits: readonly SupplyDeficitSignal[],
  buildInput: (prospect: T, matchedDeficit: SupplyDeficitSignal | undefined) => ExternalProspectScoringInput,
  matchKey: (prospect: T) => { city: string; appId: BrandAppId; desireLane?: string | null },
): DeficitRankedProspect<T>[] {
  const byCityApp = new Map<string, SupplyDeficitSignal>();
  const byCityLane = new Map<string, SupplyDeficitSignal>();
  for (const d of deficits) {
    const c = d.city.trim().toLowerCase();
    const prevApp = byCityApp.get(`${c}:${d.appId}`);
    if (!prevApp || d.urgencyScore > prevApp.urgencyScore) byCityApp.set(`${c}:${d.appId}`, d);
    const l = d.desireLane.trim().toLowerCase();
    const prevLane = byCityLane.get(`${c}:${l}`);
    if (!prevLane || d.urgencyScore > prevLane.urgencyScore) byCityLane.set(`${c}:${l}`, d);
  }
  const ranked: DeficitRankedProspect<T>[] = [];
  for (const prospect of prospects) {
    const mk = matchKey(prospect);
    const c = mk.city.trim().toLowerCase();
    const laneKey = mk.desireLane?.trim().toLowerCase();
    const deficit = (laneKey ? byCityLane.get(`${c}:${laneKey}`) : undefined) ?? byCityApp.get(`${c}:${mk.appId}`);
    const baseInput = buildInput(prospect, deficit);
    const mergedInput: ExternalProspectScoringInput = deficit && !baseInput.supplyGap
      ? {
          ...baseInput,
          supplyGap: {
            unmetRequests: Math.max(5, deficit.unmetAdultBucket),
            activeSupply: Math.max(1, deficit.activeAdultBucket),
            medianWaitWeeks: deficit.urgencyScore >= 0.7 ? 2.5 : 1.0,
          },
        }
      : baseInput;
    const pps = scoreExternalProspect(mergedInput);
    if (pps.eligible && pps.admitted) {
      ranked.push({ prospect, pps });
    }
  }
  ranked.sort((a, b) => b.pps.pps - a.pps.pps);
  return ranked;
}

export async function checkLinkedHumanContactFence(
  bridge: NetworkCoreBridge,
  store: Pick<MarketingStore, "getHumanPlatformPhoneHash">,
  human: Pick<HumanPartner, "id" | "handleOrEmailHmac" | "contactEmail">,
): Promise<ContactFenceVerdict> {
  const phoneHash = await store.getHumanPlatformPhoneHash(human.id);
  if (phoneHash && phoneHash !== human.handleOrEmailHmac) {
    const verdict = await bridge.checkContactFence({ phoneHash });
    if (!verdict.allowed) return verdict;
  }
  return bridge.checkContactFence({ contactHash: human.handleOrEmailHmac, email: human.contactEmail });
}

export async function checkContactEmailFence(
  bridge: NetworkCoreBridge,
  store: Pick<MarketingStore, "getHumanByHmac" | "listPlatformPhoneHashesForEmail">,
  contactHash: string,
  email: string | null,
): Promise<ContactFenceVerdict> {
  if (email) {
    const normalizedEmail = email.trim().toLowerCase();
    const phones = await store.listPlatformPhoneHashesForEmail(normalizedEmail);
    for (const phoneHash of phones) {
      const verdict = await bridge.checkContactFence({ phoneHash });
      if (!verdict.allowed) return { ...verdict, reason: "contact_fence_blocked" };
    }
    if (phones.length > 0) return bridge.checkContactFence({ email, contactHash });
    const human = await store.getHumanByHmac(contactHash);
    if (human?.contactEmail?.trim().toLowerCase() === normalizedEmail) {
      return bridge.checkContactFence({ email, contactHash });
    }
  }
  return bridge.checkContactFence({ email, handleHash: contactHash });
}

class PlatformStopWriteError extends Error {}

type StopStore = Pick<MarketingStore, "clock" | "runContactStop" | "cancelPendingOutreachForContact">;

function canonicalPlatformStop(input: PlatformStopForwardInput, hashKey?: string) {
  const phoneHash = "phone" in input ? platformPhoneHash(input.phone, hashKey) : input.platformPhoneHash;
  if (!phoneHash || !/^[0-9a-f]{64}$/.test(phoneHash)) return null;
  return { phoneHash, reason: (input.reason.trim() || "marketing_stop").slice(0, 120) };
}

function isPgDeadlock(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "40P01";
}

async function recordStop<T>(store: StopStore, record: (db?: SQL) => Promise<T>): Promise<T> {
  let retries = 0;
  for (;;) {
    try {
      return await store.runContactStop(record);
    } catch (error) {
      if (isPgDeadlock(error) && retries < 2) retries += 1;
      else throw error;
    }
  }
}

function pendingPlatformStopReason(reason: string) {
  switch (reason) {
    case "marketing_minor_stop":
    case "operator_stop":
    case "rfc8058_unsubscribe":
      return reason;
    default:
      return "marketing_stop";
  }
}

async function projectStop(
  bridge: NetworkCoreBridge | undefined,
  input: PlatformStopForwardInput | null,
  db: SQL | undefined,
  requestedAt: Date,
  hashKey?: string,
) {
  if (!input) return "phone_unavailable";
  if (!bridge?.forwardPlatformStop || bridge instanceof NullNetworkCoreBridge) return "local_only";

  const pending = canonicalPlatformStop(input, hashKey);
  if (db && !pending) return "unavailable";
  if (db && pending) await lockPlatformSuppression(db, pending.phoneHash);
  try {
    const projected = db && pending
      ? await db.begin(tx => bridge?.forwardPlatformStop?.({ platformPhoneHash: pending.phoneHash, reason: pending.reason }, tx))
      : await bridge.forwardPlatformStop(input);
    return projected ? "recorded" : "local_only";
  } catch (error) {
    if (!(error instanceof PlatformStopWriteError) && !(db && isPgDeadlock(error))) throw error;
  }
  if (!db || !pending) return "unavailable";
  await db`
    insert into marketing.pending_platform_stops (phone_hash, reason, requested_at, retry_at)
    values (${pending.phoneHash}, ${pendingPlatformStopReason(pending.reason)}, ${requestedAt}, ${requestedAt})
    on conflict (phone_hash) do nothing
  `;
  return "unavailable";
}

export async function recordHumanOptOut(
  store: StopStore & Pick<MarketingStore, "markHumanStopped">,
  input: { id: string; reason: string },
) {
  return recordStop(store, async db => {
    const { human, platformPhoneHash } = await store.markHumanStopped(input.id, input.reason, db);
    const contactHashes = platformPhoneHash ? [human.handleOrEmailHmac, platformPhoneHash] : [human.handleOrEmailHmac];
    await store.cancelPendingOutreachForContact({ humanIds: [human.id], contactHashes,
      contactEmail: human.contactEmail, reason: input.reason }, db);
    return human;
  });
}

export async function recordContactOptOut(
  store: StopStore & Pick<MarketingStore, "recordContactSuppression">,
  bridge: NetworkCoreBridge | undefined,
  input: {
    suppression: Parameters<MarketingStore["recordContactSuppression"]>[0];
    cancellation: Parameters<MarketingStore["cancelPendingOutreachForContact"]>[0];
    platform: PlatformStopForwardInput | null;
    aliases?: readonly { contactHash: string | null; minorPhoneE164?: string | null }[];
    platformHashKey?: string;
  },
) {
  const requestedAt = new Date(store.clock.now());
  return recordStop(store, async db => {
    const primary = input.suppression;
    const suppressions = new Map([[primary.contactHash, primary]]);
    for (const alias of input.aliases ?? []) {
      const { contactHash, minorPhoneE164 } = alias;
      if (contactHash && !suppressions.has(contactHash)) {
        suppressions.set(contactHash, { ...primary, contactHash, minorPhoneE164 });
      }
    }
    let suppression: Awaited<ReturnType<MarketingStore["recordContactSuppression"]>> | undefined;
    for (const entry of [...suppressions.values()].sort((a, b) => a.contactHash.localeCompare(b.contactHash))) {
      const recorded = await store.recordContactSuppression(entry, db);
      if (entry.contactHash === primary.contactHash) suppression = recorded;
    }
    if (!suppression) throw new Error("The primary contact suppression was not recorded.");
    const cancelledCount = await store.cancelPendingOutreachForContact({
      ...input.cancellation,
      contactHashes: [...(input.cancellation.contactHashes ?? []), ...suppressions.keys()],
    }, db);
    const platformSuppression = await projectStop(bridge, input.platform, db, requestedAt, input.platformHashKey);
    return { suppression, cancelledCount, platformSuppression };
  });
}
const VALID_BRAND_APPS = new Set<BrandAppId>(["slop", "peon", "friends", "ntwrk"]);
const SIGNED_DEAL_STAGES = new Set<BdDeal["stage"]>([
  "contracted",
  "kit_shipped",
  "live",
  "audited",
]);
const BAR_ONLY_CATEGORIES = new Set([
  "cocktail_bar",
  "cocktail_lounge",
  "wine_bar",
  "bar",
  "nightclub",
  "speakeasy",
]);
const ALCOHOL_CATEGORIES = new Set([
  ...BAR_ONLY_CATEGORIES,
  "brewery",
  "brewery_garden",
  "wine_beer_patio",
]);

export function normalizePhoneSafe(raw: string): string | null {
  return normalizeE164Phone(raw);
}

export function hmacContactKey(
  kind: "phone" | "email" | "handle",
  raw: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  return keyedContactHash(kind, raw, env);
}

export function buildBdVenueCandidate(
  deal: BdDeal,
  opts: BdVenueCandidateOptions = {},
): BdVenueCandidate | null {
  if (deal.vertical === "peon") return null;
  if (!SIGNED_DEAL_STAGES.has(deal.stage)) return null;
  if (!deal.phoneCallbackVerified || !deal.contractHash || !deal.contractHash.trim()) {
    return null;
  }
  const vertical: BrandAppId = deal.vertical === "all" ? "friends" : deal.vertical;
  const cityCode = deal.city.trim().toLowerCase();
  if (!cityCode || !deal.venueName.trim()) return null;
  const citySpec = getCity(cityCode);
  const category = (opts.category ?? "community_space").trim().toLowerCase();
  const isBarOnly = Boolean(opts.isBarOnly || BAR_ONLY_CATEGORIES.has(category));
  const isAlcoholCentric = isBarOnly || ALCOHOL_CATEGORIES.has(category);
  const slug = deal.venueName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);

  return {
    id: `bd-${cityCode}-${slug || deal.id.slice(0, 8)}`,
    dealId: deal.id,
    city: cityCode,
    platformActiveCity: Boolean(citySpec),
    neighborhood: opts.neighborhood?.trim() || citySpec?.neighborhoods[0]?.name || cityCode,
    name: deal.venueName.trim(),
    address: opts.address?.trim() || "",
    category,
    vertical,
    isPublic: true,
    allAges: false,
    ageMin: isBarOnly ? 21 : 18,
    isBarOnly,
    isAlcoholCentric,
    alcoholOptional: !isBarOnly,
    groupScore: 70,
    dateScore: 70,
    personaPriors: {},
    source: "marketing_bd_partner",
    contactEmail: deal.contactEmail,
    businessPhone: deal.businessPhone,
    contractHash: deal.contractHash,
    qrBatchId: deal.qrBatchId,
    createdAt: opts.nowIso ?? deal.updatedAt,
  };
}

function isPgUndefinedObjectError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return code === "42883" || code === "42P01" || code === "42501";
}

function isoDatePart(iso: string): string {
  return iso.slice(0, 10);
}

export class NullNetworkCoreBridge implements NetworkCoreBridge {
  private readonly clock: Clock;

  constructor(clock: Clock = new RealClock()) {
    this.clock = clock;
  }

  checkContactFence(): Promise<ContactFenceVerdict> {
    return Promise.resolve({
      allowed: true,
      banned: false,
      globallyStopped: false,
      knownMinor: false,
      recycledHold: false,
      source: "standalone_fallback",
    });
  }

  forwardPlatformStop(): Promise<boolean> {
    return Promise.resolve(false);
  }

  getDemandAndPressure(): Promise<CityAppDemandSignal[]> {
    return Promise.resolve([]);
  }

  getSupplyDemandK5(): Promise<NetworkSupplyDemandSnapshot> {
    return Promise.resolve({
      capturedAt: new Date(this.clock.now()).toISOString(),
      source: "standalone_fallback",
      signals: [],
      anyQueuePressurePaused: false,
      anyLineRestricted: false,
    });
  }

  getSupplyDeficits(): Promise<SupplyDeficitSignal[]> {
    return Promise.resolve([]);
  }

  shouldThrottleIntake(): Promise<ThrottleIntakeResult> {
    return Promise.resolve({ paused: false });
  }

  getVenueClosureSignals(): Promise<VenueClosureSignal[]> {
    return Promise.resolve([]);
  }

  recordOperationalCost(): Promise<boolean> {
    return Promise.resolve(false);
  }

  recordCostLedgerEntry(): Promise<boolean> {
    return Promise.resolve(false);
  }

  ping(): Promise<NetworkBridgePing> {
    return Promise.resolve({
      ok: true,
      mode: "standalone_fallback",
      bridgeFunctionsPresent: false,
    });
  }
}

export interface PgNetworkCoreBridgeOptions {
  sql: SQL;
  clock?: Clock;
  env?: Record<string, string | undefined>;
  reviewBacklogLimit?: number;
  outboundBacklogLimit?: number;
}

interface ContactFenceRow {
  banned: boolean;
  globally_stopped: boolean;
  known_minor: boolean;
  recycled_hold: boolean;
  reason: string | null;
}

interface SupplyDemandRow {
  app_id: string;
  city: string;
  active_adult_bucket: number;
  matching_enabled: boolean;
  open_review_count: number;
  overdue_review_count: number;
  outbound_waiting_count: number;
  line_restricted: boolean;
  closed_venue_count: number;
}

interface SupplyDeficitRow {
  app_id: string;
  city: string;
  domain: string;
  desire_lane: string;
  active_adult_bucket: number;
  unmet_adult_bucket: number;
  deficit_ratio_bps: number;
  top_tags: string[] | null;
  signal_source: string;
}

interface VenueClosureRow {
  id: string;
  city: string;
  name: string;
  status: string;
  closure_reports: number;
}

type VenueClosureCatalogRow = VenueClosureRow | {
  id: string;
  city: string;
  name: string;
  status: null;
  closure_reports: null;
};

export class PgNetworkCoreBridge implements NetworkCoreBridge {
  private readonly sql: SQL;
  private readonly clock: Clock;
  private readonly env: Record<string, string | undefined>;
  private readonly reviewBacklogLimit: number;
  private readonly outboundBacklogLimit: number;
  private hasCostLedgerCache: boolean | null = null;

  constructor(options: PgNetworkCoreBridgeOptions) {
    this.sql = options.sql;
    this.clock = options.clock ?? new RealClock();
    this.env = options.env ?? process.env;
    this.reviewBacklogLimit = options.reviewBacklogLimit ?? DEFAULT_REVIEW_BACKLOG_LIMIT;
    this.outboundBacklogLimit = options.outboundBacklogLimit ?? DEFAULT_OUTBOUND_BACKLOG_LIMIT;
  }

  async checkContactFence(input: ContactFenceInput): Promise<ContactFenceVerdict> {
    const e164 = input.phone ? normalizeE164Phone(input.phone) : null;
    const phoneHash =
      input.phoneHash?.trim() ||
      (e164 ? keyedContactHash("phone", e164, this.env) : null);
    const emailHash = input.email ? keyedContactHash("email", input.email, this.env) : null;
    const handleHash = input.handleHash?.trim() || null;
    const contactHash = input.contactHash?.trim() || null;

    const failClosedOnMissingBridge = isDeployedEnvironment(this.env);
    const lookupHashes = [phoneHash, emailHash, handleHash, contactHash].filter((h): h is string => Boolean(h));
    let checkedMarketingPg = false;

    if (lookupHashes.length > 0) {
      try {
        const rows = (await this.sql`
          select reason, is_minor
          from marketing.contact_suppression
          where contact_hash = any(${lookupHashes})
          limit 1
        `) as Array<{ reason: string; is_minor: boolean }>;
        checkedMarketingPg = true;
        const suppressed = rows[0];
        if (suppressed) {
          return {
            allowed: false,
            banned: !suppressed.is_minor && !suppressed.reason.includes("stop"),
            globallyStopped: suppressed.reason.includes("stop"),
            knownMinor: suppressed.is_minor,
            recycledHold: false,
            reason: suppressed.reason,
            source: "platform_pg",
          };
        }
        if (!phoneHash && !e164) {
          const extReg = (await this.sql`
            select to_regclass('platform.external_prospect_suppressions') as rel
          `) as Array<{ rel: string | null }>;
          if (extReg[0]?.rel) {
            const nowDate = new Date(this.clock.now());
            const extRows = (await this.sql`
              select reason
              from platform.external_prospect_suppressions
              where (dedupe_hash = any(${lookupHashes}) or phone_hash = any(${lookupHashes}))
                and (permanent = true or suppress_until is null or suppress_until > ${nowDate})
              limit 1
            `) as Array<{ reason: string }>;
            const ext = extRows[0];
            if (ext) {
              return {
                allowed: false,
                banned: ext.reason !== "underage" && ext.reason !== "stopped",
                globallyStopped: ext.reason === "stopped",
                knownMinor: ext.reason === "underage",
                recycledHold: false,
                reason: `external_prospect_suppressed:${ext.reason}`,
                source: "platform_pg",
              };
            }
          }
        }
      } catch (err) {
        if (!isPgUndefinedObjectError(err) || failClosedOnMissingBridge) {
          return {
            allowed: false,
            banned: false,
            globallyStopped: false,
            knownMinor: false,
            recycledHold: false,
            reason: isPgUndefinedObjectError(err)
              ? "bridge_unavailable_fail_closed"
              : "bridge_error_fail_closed",
            source: "platform_pg",
          };
        }
      }
    }

    if (!phoneHash && !e164 && !contactHash) {
      return {
        allowed: true,
        banned: false,
        globallyStopped: false,
        knownMinor: false,
        recycledHold: false,
        source: checkedMarketingPg ? "platform_pg" : "standalone_fallback",
      };
    }
    const today = isoDatePart(input.todayIso ?? new Date(this.clock.now()).toISOString());
    try {
      const rows = (await this.sql`
        select banned, globally_stopped, known_minor, recycled_hold, reason
        from marketing.contact_fence(${phoneHash ?? contactHash}, ${e164}, ${today}::date)
      `) as ContactFenceRow[];
      const row = rows[0];
      if (!row) {
        return {
          allowed: true,
          banned: false,
          globallyStopped: false,
          knownMinor: false,
          recycledHold: false,
          source: "platform_pg",
        };
      }
      const allowed =
        !row.banned && !row.globally_stopped && !row.known_minor && !row.recycled_hold;
      return {
        allowed,
        banned: Boolean(row.banned),
        globallyStopped: Boolean(row.globally_stopped),
        knownMinor: Boolean(row.known_minor),
        recycledHold: Boolean(row.recycled_hold),
        reason: row.reason ?? undefined,
        source: "platform_pg",
      };
    } catch (err) {
      if (isPgUndefinedObjectError(err) && !failClosedOnMissingBridge) {
        return {
          allowed: true,
          banned: false,
          globallyStopped: false,
          knownMinor: false,
          recycledHold: false,
          source: "standalone_fallback",
        };
      }
      return {
        allowed: false,
        banned: false,
        globallyStopped: false,
        knownMinor: false,
        recycledHold: false,
        reason: isPgUndefinedObjectError(err)
          ? "bridge_unavailable_fail_closed"
          : "bridge_error_fail_closed",
        source: "platform_pg",
      };
    }
  }

  async getDemandAndPressure(city?: string | null): Promise<CityAppDemandSignal[]> {
    const cityNorm = city?.trim().toLowerCase() || null;
    try {
      const rows = (await this.sql`
        select
          app_id,
          city,
          active_adult_bucket,
          matching_enabled,
          open_review_count,
          overdue_review_count,
          outbound_waiting_count,
          line_restricted,
          closed_venue_count
        from marketing.supply_demand_k5(${cityNorm})
      `) as SupplyDemandRow[];
      const signals: CityAppDemandSignal[] = [];
      for (const row of rows) {
        if (!VALID_BRAND_APPS.has(row.app_id as BrandAppId)) continue;
        const pressure = evaluateQueuePressure({
          lineRestricted: Boolean(row.line_restricted),
          reviewOverdue: Number(row.overdue_review_count) || 0,
          reviewOpen: Number(row.open_review_count) || 0,
          reviewBacklogLimit: this.reviewBacklogLimit,
          outboundWaiting: Number(row.outbound_waiting_count) || 0,
          outboundBacklogLimit: this.outboundBacklogLimit,
        });
        const rawBucket = Number(row.active_adult_bucket) || 0;
        signals.push({
          appId: row.app_id as BrandAppId,
          city: row.city,
          activeAdultBucket: isSupplyDemandCellReportable(rawBucket, false) ? rawBucket : 0,
          matchingEnabled: Boolean(row.matching_enabled),
          openReviewCount: Number(row.open_review_count) || 0,
          overdueReviewCount: Number(row.overdue_review_count) || 0,
          outboundWaitingCount: Number(row.outbound_waiting_count) || 0,
          lineRestricted: Boolean(row.line_restricted),
          closedVenueCount: Number(row.closed_venue_count) || 0,
          queuePressurePaused: pressure.paused,
        });
      }
      return signals;
    } catch (err) {
      if (isPgUndefinedObjectError(err)) return [];
      throw err;
    }
  }

  async getSupplyDemandK5(city?: string | null): Promise<NetworkSupplyDemandSnapshot> {
    const capturedAt = new Date(this.clock.now()).toISOString();
    try {
      const signals = await this.getDemandAndPressure(city);
      const present = await this.hasBridgeFunctions();
      return {
        capturedAt,
        source: present ? "platform_pg" : "standalone_fallback",
        signals,
        anyQueuePressurePaused: signals.some((s) => s.queuePressurePaused),
        anyLineRestricted: signals.some((s) => s.lineRestricted),
      };
    } catch (err) {
      if (isPgUndefinedObjectError(err)) {
        return {
          capturedAt,
          source: "standalone_fallback",
          signals: [],
          anyQueuePressurePaused: false,
          anyLineRestricted: false,
        };
      }
      throw err;
    }
  }

  async getSupplyDeficits(city?: string | null): Promise<SupplyDeficitSignal[]> {
    const cityNorm = city?.trim().toLowerCase() || null;
    try {
      const rows = (await this.sql`
        select
          app_id,
          city,
          domain,
          desire_lane,
          active_adult_bucket,
          unmet_adult_bucket,
          deficit_ratio_bps,
          top_tags,
          signal_source
        from marketing.supply_deficit_k5(${cityNorm})
      `) as SupplyDeficitRow[];
      const out: SupplyDeficitSignal[] = [];
      for (const row of rows) {
        if (!VALID_BRAND_APPS.has(row.app_id as BrandAppId)) continue;
        const activeBucket = Math.max(0, Number(row.active_adult_bucket) || 0);
        const unmetBucket = Math.max(0, Number(row.unmet_adult_bucket) || 0);
        const ratioBps = Math.max(0, Math.min(10_000, Number(row.deficit_ratio_bps) || 0));
        const coldStartBoost = row.signal_source === "cold_start_signal" ? 0.25 : 0;
        const urgencyScore = Number(
          Math.max(0, Math.min(1, ratioBps / 10_000 * 0.7 + Math.min(1, unmetBucket / 25) * 0.3 + coldStartBoost)).toFixed(4),
        );
        out.push({
          appId: row.app_id as BrandAppId,
          city: row.city.trim().toLowerCase(),
          domain: row.domain,
          desireLane: row.desire_lane,
          activeAdultBucket: activeBucket,
          unmetAdultBucket: unmetBucket,
          deficitRatioBps: ratioBps,
          topTags: Array.isArray(row.top_tags) ? row.top_tags.filter(t => typeof t === "string" && t.trim().length > 0) : [],
          signalSource: row.signal_source,
          urgencyScore,
        });
      }
      return out;
    } catch (err) {
      if (isPgUndefinedObjectError(err)) return [];
      throw err;
    }
  }

  async shouldThrottleIntake(city: string, appId: BrandAppId): Promise<ThrottleIntakeResult> {
    const cityNorm = city.trim().toLowerCase();
    const signals = await this.getDemandAndPressure(cityNorm);
    const match = signals.find((s) => s.appId === appId && s.city === cityNorm);
    if (!match) return { paused: false };
    const decision = evaluateQueuePressure({
      lineRestricted: match.lineRestricted,
      reviewOverdue: match.overdueReviewCount,
      reviewOpen: match.openReviewCount,
      reviewBacklogLimit: this.reviewBacklogLimit,
      outboundWaiting: match.outboundWaitingCount,
      outboundBacklogLimit: this.outboundBacklogLimit,
    });
    return {
      paused: decision.paused,
      reason: decision.reason,
      signal: match,
    };
  }

  async getVenueClosureSignals(city?: string | null): Promise<VenueClosureSignal[]> {
    const cityNorm = city?.trim().toLowerCase() || null;
    try {
      const reports: VenueClosureRow[] = [];
      const nameCounts = new Map<string, number>();
      const catalog = this.sql<VenueClosureCatalogRow[]>`
        with reports as (
          select id, city, name, status, closure_reports
          from platform.venues
          where status = any(${VENUE_CLOSURE_STATUSES}::text[])
            and (${cityNorm}::text is null or lower(city) = ${cityNorm})
          order by closure_reports desc, id asc
          limit 100
        )
        select id, city, name, status, closure_reports from reports
        union all
        select sibling.id, sibling.city, sibling.name, null, null
        from platform.venues as sibling
        where sibling.city in (select city from reports)
          and sibling.id not in (select id from reports)
        order by closure_reports desc nulls last, id asc
      `.cursor(100);
      for await (const batch of catalog) {
        for (const row of batch) {
          const key = closureVenueNameKey(row.city, row.name);
          const count = nameCounts.get(key);
          if (row.status !== null) reports.push(row);
          if (count !== undefined || row.status !== null) nameCounts.set(key, (count ?? 0) + 1);
        }
      }
      return reports.filter(row => nameCounts.get(closureVenueNameKey(row.city, row.name)) === 1).map(row => ({
        venueId: row.id,
        city: row.city,
        name: row.name,
        status: row.status,
        closureReports: Number(row.closure_reports) || 0,
      }));
    } catch (err) {
      if (isPgUndefinedObjectError(err)) return [];
      return [];
    }
  }

  async recordOperationalCost(entry: CostLedgerWriteInput): Promise<boolean> {
    if (!Number.isFinite(entry.costUsd) || entry.costUsd < 0) return false;
    if (this.hasCostLedgerCache === null) {
      try {
        const reg = (await this.sql`select to_regclass('network.cost_ledger') as rel`) as Array<{
          rel: string | null;
        }>;
        this.hasCostLedgerCache = Boolean(reg[0]?.rel);
      } catch {
        this.hasCostLedgerCache = false;
      }
    }
    if (!this.hasCostLedgerCache) return false;

    try {
      await this.insertOperationalCost(this.sql, entry, new Date(this.clock.now()).toISOString());
      return true;
    } catch (err) {
      if (isPgUndefinedObjectError(err)) {
        this.hasCostLedgerCache = false;
        return false;
      }
      return false;
    }
  }

  private async insertOperationalCost(db: SQL, entry: CostLedgerWriteInput, at: string): Promise<void> {
    const id = entry.id ?? `mkt-cost-${randomUUID()}`;
    const day = isoDatePart(at);
    const quantity = entry.quantity ?? 1;
    const unitCostUsd = entry.unitCostUsd ?? entry.costUsd;
    const detail = db.json({ source: "apps/marketing", ...(entry.detail ?? {}) });
    await db`
      insert into network.cost_ledger (
        id, app_id, day, at, kind, provider, quantity, unit_cost_usd, cost_usd, estimated, detail
      ) values (
        ${id}, ${entry.appId}, ${day}::date, ${at}::timestamptz, ${entry.kind}, ${entry.provider},
        ${quantity}, ${unitCostUsd}, ${entry.costUsd}, ${entry.estimated ?? false}, ${detail}
      )
      on conflict (id) do nothing
    `;
  }

  async projectPendingApolloCosts(holdId?: string): Promise<void> {
    const now = this.clock.now();
    const key = holdId ? `${APOLLO_SETTLEMENT_KEY_PREFIX}${holdId}` : null;
    const failed = await this.sql.begin(async db => {
      await db`set local statement_timeout = '1s'`;
      await db`set local lock_timeout = '250ms'`;
      const [relation] = await db<{ available: boolean }[]>`
        select to_regclass('network.cost_ledger') is not null as available
      `;
      if (!relation?.available) return false;
      const pending = await db<{
        idempotency_key: string;
        core_cost_app_id: BrandAppId;
        campaign_id: string | null;
        operation: "people_match" | "org_enrich";
        created_at: Date;
        credits: number;
        cost_cents: number;
      }[]>`
        select idempotency_key, core_cost_app_id, campaign_id, operation, created_at, credits, cost_cents
        from marketing.apollo_credit_ledger
        where core_cost_due_at <= ${new Date(now)}
          and (${key}::text is null or idempotency_key = ${key})
        order by core_cost_due_at, id limit ${key ? 1 : 16}
        for update skip locked
      `;
      let delayed = false;
      for (const entry of pending) {
        try {
          await db.begin(async row => {
            await this.insertOperationalCost(row, {
              id: `mkt-apollo-${entry.idempotency_key.slice(APOLLO_SETTLEMENT_KEY_PREFIX.length)}`,
              kind: "other",
              provider: "apollo",
              appId: entry.core_cost_app_id,
              quantity: entry.credits,
              unitCostUsd: entry.cost_cents / (100 * entry.credits),
              costUsd: entry.cost_cents / 100,
              estimated: true,
              detail: { campaignId: entry.campaign_id, operation: entry.operation },
            }, entry.created_at.toISOString());
            await row`
              update marketing.apollo_credit_ledger set core_cost_due_at = null
              where idempotency_key = ${entry.idempotency_key}
            `;
          });
        } catch {
          delayed = true;
          await db`
            update marketing.apollo_credit_ledger set core_cost_due_at = ${new Date(now + 60_000)}
            where idempotency_key = ${entry.idempotency_key}
          `;
        }
      }
      return delayed;
    });
    if (failed) throw new Error("Apollo cost projection was delayed.");
  }

  async recordCostLedgerEntry(entry: CostLedgerWriteInput): Promise<boolean> {
    return this.recordOperationalCost(entry);
  }

  async forwardPlatformStop(input: PlatformStopForwardInput, db?: SQL): Promise<boolean> {
    const stop = canonicalPlatformStop(input, this.env.PLATFORM_HASH_KEY);
    if (!stop) return false;

    const nowIso = new Date(this.clock.now()).toISOString();
    const write = async (tx: SQL): Promise<boolean> => {
      await lockPlatformSuppression(tx, stop.phoneHash);
      const [reg] = await tx<{ rel: string | null }[]>`select to_regclass('platform.suppression') as rel`;
      if (!reg?.rel) return false;
      await discardPendingPlatformStop(tx, stop.phoneHash);
      await tx`
        insert into platform.suppression (phone_hash, reason, at)
        values (${stop.phoneHash}, ${stop.reason}, ${nowIso}::timestamptz)
        on conflict (phone_hash) do nothing
      `;
      return true;
    };
    try {
      return db ? await write(db) : await this.sql.begin(write);
    } catch (err) {
      if (!db && isPgUndefinedObjectError(err)) return false;
      if (isPgDeadlock(err)) throw err;
      throw new PlatformStopWriteError("Platform suppression is unavailable.");
    }
  }

  async retryPendingPlatformStops(): Promise<void> {
    const now = new Date(this.clock.now());
    const candidates = await this.sql.begin(async db => {
      await db`set local statement_timeout = '1s'`;
      const [reg] = await db<{ rel: string | null }[]>`select to_regclass('platform.suppression') as rel`;
      if (!reg?.rel) return [];
      return db<{ phone_hash: string }[]>`
        select phone_hash from marketing.pending_platform_stops where retry_at <= ${now}
        order by retry_at, phone_hash limit 16
      `;
    });

    let failed = false;
    for (const { phone_hash: phoneHash } of candidates) {
      const completed = await this.sql.begin(async db => {
        await db`set local statement_timeout = '1s'`;
        await db`set local lock_timeout = '250ms'`;
        await lockPlatformSuppression(db, phoneHash);
        const [stop] = await db<{ reason: string; requested_at: Date }[]>`
          select reason, requested_at from marketing.pending_platform_stops
          where phone_hash = ${phoneHash} and retry_at <= ${now} for update
        `;
        if (!stop) return true;
        try {
          await db.begin(async item => {
            await item`
              insert into platform.suppression (phone_hash, reason, at)
              values (${phoneHash}, ${stop.reason}, ${stop.requested_at})
              on conflict (phone_hash) do nothing
            `;
            await item`delete from marketing.pending_platform_stops where phone_hash = ${phoneHash}`;
          });
          return true;
        } catch {
          const retryAt = new Date(this.clock.now() + 60_000);
          await db`update marketing.pending_platform_stops set retry_at = ${retryAt} where phone_hash = ${phoneHash}`;
          return false;
        }
      }).catch(() => false);
      if (!completed) failed = true;
    }
    if (failed) throw new PlatformStopWriteError("Platform STOP recovery deferred requests.");
  }

  private async hasBridgeFunctions(): Promise<boolean> {
    try {
      const rows = (await this.sql`
        select
          to_regprocedure('marketing.contact_fence(text,text,date)') as fence_fn,
          to_regprocedure('marketing.supply_demand_k5(text)') as supply_fn
      `) as Array<{ fence_fn: string | null; supply_fn: string | null }>;
      return Boolean(rows[0]?.fence_fn && rows[0]?.supply_fn);
    } catch {
      return false;
    }
  }

  async ping(): Promise<NetworkBridgePing> {
    try {
      await this.sql`select 1`;
      const bridgeFunctionsPresent = await this.hasBridgeFunctions();
      return {
        ok: true,
        mode: bridgeFunctionsPresent ? "platform_pg" : "standalone_fallback",
        bridgeFunctionsPresent,
      };
    } catch {
      return {
        ok: false,
        mode: "platform_pg",
        bridgeFunctionsPresent: false,
      };
    }
  }
}

export function createNetworkCoreBridge(
  options: {
    sql?: SQL | null;
    clock?: Clock;
    env?: Record<string, string | undefined>;
    reviewBacklogLimit?: number;
    outboundBacklogLimit?: number;
  } = {},
): NetworkCoreBridge {
  if (!options.sql) {
    return new NullNetworkCoreBridge(options.clock);
  }
  return new PgNetworkCoreBridge({
    sql: options.sql,
    clock: options.clock,
    env: options.env,
    reviewBacklogLimit: options.reviewBacklogLimit,
    outboundBacklogLimit: options.outboundBacklogLimit,
  });
}
