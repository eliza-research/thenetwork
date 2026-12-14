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
  signedBdContract,
} from "./policy.ts";
import type { MarketingStore } from "./store.ts";
import type {
  BdDeal,
  BdVenueCandidate,
  BrandAppId,
  CityAppDemandSignal,
  ContactFenceVerdict,
  FetchFn,
  HumanPartner,
  NetworkSupplyDemandSnapshot,
} from "./types.ts";

export type CostLedgerKind =
  | "llm"
  | "photo_rating"
  | "otp_verify"
  | "blooio_line"
  | "sms_fallback"
  | "video_avatar"
  | "meeting_bot"
  | "gpu_cluster"
  | "channel_rcs"
  | "ts_human_escalation"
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
  handle?: string | null;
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
  readonly deficit?: SupplyDeficitSignal;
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
    const prevLane = byCityLane.get(`${c}:${d.appId}:${l}`);
    if (!prevLane || d.urgencyScore > prevLane.urgencyScore) byCityLane.set(`${c}:${d.appId}:${l}`, d);
  }
  const ranked: DeficitRankedProspect<T>[] = [];
  for (const prospect of prospects) {
    const mk = matchKey(prospect);
    const c = mk.city.trim().toLowerCase();
    const laneKey = mk.desireLane?.trim().toLowerCase();
    const deficit = laneKey ? byCityLane.get(`${c}:${mk.appId}:${laneKey}`) : byCityApp.get(`${c}:${mk.appId}`);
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
      ranked.push({ prospect, pps, deficit });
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
  if (!deal.phoneCallbackVerified || !deal.contractHash || !signedBdContract(deal)) {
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
  private readonly activeMemberKeys = new Set<string>();
  protected readonly env: Record<string, string | undefined>;

  constructor(clock: Clock = new RealClock(), env: Record<string, string | undefined> = process.env) {
    this.clock = clock;
    this.env = env;
  }

  registerActiveMember(identifier: string): void {
    const clean = identifier.trim().toLowerCase();
    if (!clean) return;
    this.activeMemberKeys.add(clean);
    const e164 = normalizeE164Phone(identifier);
    if (e164) {
      this.activeMemberKeys.add(e164);
      const ph = keyedContactHash("phone", e164, this.env);
      if (ph) this.activeMemberKeys.add(ph);
    }
    if (clean.includes("@")) {
      const eh = keyedContactHash("email", clean, this.env);
      if (eh) this.activeMemberKeys.add(eh);
    } else {
      const hh = keyedContactHash("handle", clean, this.env);
      if (hh) this.activeMemberKeys.add(hh);
    }
  }

  checkContactFence(input?: ContactFenceInput): Promise<ContactFenceVerdict> {
    if (input && this.activeMemberKeys.size > 0) {
      const candidates = [
        input.phone ? normalizeE164Phone(input.phone) : null,
        input.phone ? keyedContactHash("phone", input.phone, this.env) : null,
        input.phoneHash?.trim() ?? null,
        input.email?.trim().toLowerCase() ?? null,
        input.email ? keyedContactHash("email", input.email, this.env) : null,
        input.handleHash?.trim() ?? null,
        input.contactHash?.trim() ?? null,
      ].filter((v): v is string => Boolean(v));
      if (candidates.some((c) => this.activeMemberKeys.has(c))) {
        return Promise.resolve({
          allowed: false,
          banned: false,
          globallyStopped: false,
          knownMinor: false,
          recycledHold: false,
          alreadyMember: true,
          reason: "already_network_member",
          source: "standalone_fallback",
        });
      }
    }
    return Promise.resolve({
      allowed: true,
      banned: false,
      globallyStopped: false,
      knownMinor: false,
      recycledHold: false,
      source: "standalone_fallback",
    });
  }

  forwardPlatformStop(_input?: PlatformStopForwardInput): Promise<boolean> {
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

export interface MockNetworkCoreBridgeOptions {
  readonly clock?: Clock;
  readonly env?: Record<string, string | undefined>;
  readonly mockBaseUrl?: string | null;
  readonly fetchFn?: FetchFn;
  readonly alreadyMembers?: readonly string[];
  readonly stoppedContacts?: readonly string[];
  readonly minorContacts?: readonly string[];
}

export class MockNetworkCoreBridge extends NullNetworkCoreBridge {
  private readonly mockBaseUrl: string | null;
  private readonly fetchFn: FetchFn;
  private readonly alreadyMembers = new Set<string>();
  private readonly stoppedContacts = new Set<string>();
  private readonly minorContacts = new Set<string>();

  constructor(opts: MockNetworkCoreBridgeOptions = {}) {
    super(opts.clock, opts.env ?? process.env);
    this.mockBaseUrl = opts.mockBaseUrl ? opts.mockBaseUrl.replace(/\/+$/, "") : null;
    this.fetchFn = opts.fetchFn ?? fetch;
    for (const v of opts.alreadyMembers ?? []) this.addIdentifier(this.alreadyMembers, v);
    for (const v of opts.stoppedContacts ?? []) this.addIdentifier(this.stoppedContacts, v);
    for (const v of opts.minorContacts ?? []) this.addIdentifier(this.minorContacts, v);
  }

  private addIdentifier(target: Set<string>, raw: string): void {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return;
    target.add(trimmed);
    const bare = trimmed.replace(/^@+/, "");
    target.add(bare);
    const e164 = normalizeE164Phone(raw);
    if (e164) {
      target.add(e164);
      const pfHash = platformPhoneHash(e164, this.env.PLATFORM_HASH_KEY);
      if (pfHash) target.add(pfHash);
      const pHash = keyedContactHash("phone", e164, this.env);
      if (pHash) target.add(pHash);
    }
    if (trimmed.includes("@")) {
      const eHash = keyedContactHash("email", trimmed, this.env);
      if (eHash) target.add(eHash);
    } else {
      const hHash = keyedContactHash("handle", bare, this.env);
      if (hHash) target.add(hHash);
    }
  }

  markAlreadyMember(identifier: string): void {
    this.addIdentifier(this.alreadyMembers, identifier);
  }

  markStopped(identifier: string): void {
    this.addIdentifier(this.stoppedContacts, identifier);
  }

  markMinor(identifier: string): void {
    this.addIdentifier(this.minorContacts, identifier);
  }

  override forwardPlatformStop(input?: PlatformStopForwardInput): Promise<boolean> {
    if (!input) return Promise.resolve(false);
    if ("phone" in input) this.markStopped(input.phone);
    if ("platformPhoneHash" in input) this.stoppedContacts.add(input.platformPhoneHash);
    return Promise.resolve(true);
  }

  private candidateKeys(input: ContactFenceInput): string[] {
    const keys = new Set<string>();
    const addRaw = (v?: string | null) => {
      if (!v) return;
      const trimmed = v.trim().toLowerCase();
      if (!trimmed) return;
      keys.add(trimmed);
      keys.add(trimmed.replace(/^@+/, ""));
    };
    addRaw(input.phone);
    addRaw(input.phoneHash);
    addRaw(input.email);
    addRaw(input.handle);
    addRaw(input.handleHash);
    addRaw(input.contactHash);
    if (input.phone) {
      const e164 = normalizeE164Phone(input.phone);
      if (e164) {
        keys.add(e164);
        const pfHash = platformPhoneHash(e164, this.env.PLATFORM_HASH_KEY);
        if (pfHash) keys.add(pfHash);
        const pHash = keyedContactHash("phone", e164, this.env);
        if (pHash) keys.add(pHash);
      }
    }
    if (input.email) {
      const eHash = keyedContactHash("email", input.email.trim().toLowerCase(), this.env);
      if (eHash) keys.add(eHash);
    }
    if (input.handle) {
      const hHash = keyedContactHash("handle", input.handle.trim().toLowerCase().replace(/^@+/, ""), this.env);
      if (hHash) keys.add(hHash);
    }
    return [...keys];
  }

  override async checkContactFence(input: ContactFenceInput = {}): Promise<ContactFenceVerdict> {
    const keys = this.candidateKeys(input);
    for (const k of keys) {
      if (this.minorContacts.has(k)) {
        return {
          allowed: false,
          banned: false,
          globallyStopped: false,
          knownMinor: true,
          recycledHold: false,
          reason: "mock_fence_minor",
          source: "standalone_fallback",
        };
      }
      if (this.stoppedContacts.has(k)) {
        return {
          allowed: false,
          banned: false,
          globallyStopped: true,
          knownMinor: false,
          recycledHold: false,
          reason: "mock_fence_stopped",
          source: "standalone_fallback",
        };
      }
      if (this.alreadyMembers.has(k)) {
        return {
          allowed: false,
          banned: true,
          globallyStopped: false,
          knownMinor: false,
          recycledHold: false,
          reason: "already_network_member",
          source: "standalone_fallback",
        };
      }
    }

    if (this.mockBaseUrl) {
      const lookup =
        input.email?.trim() ||
        input.handle?.trim().replace(/^@+/, "") ||
        input.phone?.trim() ||
        "";
      if (lookup) {
        try {
          const res = await this.fetchFn(
            `${this.mockBaseUrl}/__control/citizens/${encodeURIComponent(lookup)}`,
            { method: "GET", headers: { accept: "application/json" } },
          );
          if (res.ok) {
            const body = (await res.json()) as {
              citizen?: {
                isMinor?: boolean;
                age?: number;
                archetype?: string;
                state?: { stopped?: boolean; convertedMemberId?: string | null };
              };
            };
            const c = body.citizen;
            if (c) {
              if (c.isMinor || (typeof c.age === "number" && c.age < 18)) {
                return {
                  allowed: false,
                  banned: false,
                  globallyStopped: false,
                  knownMinor: true,
                  recycledHold: false,
                  reason: "mock_citizen_minor",
                  source: "standalone_fallback",
                };
              }
              if (c.state?.stopped) {
                return {
                  allowed: false,
                  banned: false,
                  globallyStopped: true,
                  knownMinor: false,
                  recycledHold: false,
                  reason: "mock_citizen_stopped",
                  source: "standalone_fallback",
                };
              }
              if (c.archetype === "already_member_or_stopped" || c.state?.convertedMemberId) {
                return {
                  allowed: false,
                  banned: true,
                  globallyStopped: false,
                  knownMinor: false,
                  recycledHold: false,
                  reason: "already_network_member",
                  source: "standalone_fallback",
                };
              }
            }
          }
        } catch {
          return {
            allowed: true,
            banned: false,
            globallyStopped: false,
            knownMinor: false,
            recycledHold: false,
            source: "standalone_fallback",
          };
        }
      }
    }

    return {
      allowed: true,
      banned: false,
      globallyStopped: false,
      knownMinor: false,
      recycledHold: false,
      source: "standalone_fallback",
    };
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

    if (!phoneHash && !e164 && !contactHash && !emailHash) {
      if (input.email || input.handle) {
        const emailLower = input.email?.trim().toLowerCase() ?? null;
        const handleLower = input.handle?.trim().toLowerCase().replace(/^@+/, "") ?? null;
        const lookupHashes = [
          emailLower ? keyedContactHash("email", emailLower, this.env) : null,
          handleLower ? keyedContactHash("handle", handleLower, this.env) : null,
        ].filter((h): h is string => Boolean(h));
        if (lookupHashes.length > 0) {
          try {
            const supRows = (await this.sql`
              select reason, is_minor
              from marketing.contact_suppression
              where contact_hash = any(${lookupHashes})
              limit 1
            `) as Array<{ reason: string; is_minor: boolean }>;
            if (supRows[0]) {
              return {
                allowed: false,
                banned: !supRows[0].is_minor && !supRows[0].reason.includes("stop"),
                globallyStopped: supRows[0].reason.includes("stop"),
                knownMinor: Boolean(supRows[0].is_minor),
                recycledHold: false,
                reason: supRows[0].reason,
                source: "platform_pg",
              };
            }
          } catch (err) {
            if (!isPgUndefinedObjectError(err)) {
              return {
                allowed: false,
                banned: false,
                globallyStopped: false,
                knownMinor: false,
                recycledHold: false,
                reason: "bridge_error_fail_closed",
                source: "platform_pg",
              };
            }
          }
        }
      }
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
        from marketing.contact_fence(${phoneHash ?? contactHash ?? emailHash}, ${e164}, ${today}::date)
      `) as ContactFenceRow[];
      const row = rows[0];
      if (row) {
        const alreadyMember = row.reason === "already_network_member";
        const allowed =
          !row.banned &&
          !row.globally_stopped &&
          !row.known_minor &&
          !row.recycled_hold &&
          !alreadyMember;
        if (!allowed) {
          return {
            allowed: false,
            banned: Boolean(row.banned),
            globallyStopped: Boolean(row.globally_stopped),
            knownMinor: Boolean(row.known_minor),
            recycledHold: Boolean(row.recycled_hold),
            ...(alreadyMember ? { alreadyMember: true } : {}),
            reason: row.reason ?? undefined,
            source: "platform_pg",
          };
        }
      }
      const normEmail = input.email?.trim().toLowerCase() || null;
      if (normEmail || e164) {
        const netReg = (await this.sql`
          select
            to_regclass('network.members') as members_rel,
            to_regclass('network.channel_identities') as ci_rel
        `) as Array<{ members_rel: string | null; ci_rel: string | null }>;
        if (netReg[0]?.members_rel && netReg[0]?.ci_rel) {
          const addresses = [normEmail, e164].filter((v): v is string => Boolean(v));
          const activeRows = (await this.sql`
            select nm.id
            from network.channel_identities ci
            join network.members nm on nm.id = ci.member_id
            where lower(btrim(ci.address)) = any(${addresses})
              and nm.account_status in ('onboarding', 'active', 'paused')
              and nm.opted_out = false
            limit 1
          `) as Array<{ id: string }>;
          if (activeRows.length > 0) {
            return {
              allowed: false,
              banned: false,
              globallyStopped: false,
              knownMinor: false,
              recycledHold: false,
              alreadyMember: true,
              reason: "already_network_member",
              source: "platform_pg",
            };
          }
        }
      }
      return {
        allowed: true,
        banned: false,
        globallyStopped: false,
        knownMinor: false,
        recycledHold: false,
        reason: row?.reason ?? undefined,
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
          to_regprocedure('marketing.supply_demand_k5(text)') as supply_fn,
          to_regprocedure('marketing.supply_deficit_k5(text)') as deficit_fn
      `) as Array<{ fence_fn: string | null; supply_fn: string | null; deficit_fn: string | null }>;
      return Boolean(rows[0]?.fence_fn && rows[0]?.supply_fn && rows[0]?.deficit_fn);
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

// ============================================================================
// Network Service HTTP Bridge Helpers (BD venues, hosted events, dogfooding,
// and anonymized sourcing demand)
// ============================================================================

export interface CoreBridgeHttpOptions {
  baseUrl?: string;
  adminToken?: string;
  internalToken?: string;
  fetchFn?: FetchFn;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export interface CoreBridgeHttpResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  skipped?: boolean;
  data?: T;
  error?: string;
}

export interface RegisterHostedEventCoreInput {
  id?: string;
  appId: BrandAppId;
  provider?: string;
  externalEventId: string;
  title: string;
  city: string;
  neighborhood?: string | null;
  venueName?: string | null;
  url: string;
  startsAt: string | number;
  endsAt?: string | number | null;
  tags?: readonly string[];
  capacity?: number | null;
  allAges?: boolean;
  hostedByNetwork?: boolean;
  status?: "pending_review" | "approved" | "published";
}

export interface DogfoodPeonRoleInput {
  kind?: "job" | "gig";
  seniority?: number;
  ownerId: string;
  title: string;
  city: string;
  area?: string;
  mode?: "onsite" | "hybrid" | "remote";
  skills?: readonly string[];
  niceSkills?: readonly string[];
  payMin?: number;
  payMax?: number;
  rateUnit?: string;
  rateMinCents?: number;
  rateMaxCents?: number;
  category?: string;
  jobType?: string;
  slots?: number;
  openings?: number;
  family?: string;
}

export interface DogfoodExchangeTaskInput {
  memberId: string;
  city: string;
  neighborhood?: string | null;
  side?: "offering" | "seeking";
  category?: "housing" | "items" | "services" | "rentals" | "community_adult";
  subCategory: string;
  mode?: "free" | "swap" | "paid_in_person" | "split_cost" | "iso";
  title: string;
  summary: string;
  priceCents?: number | null;
  tags?: readonly string[];
}

export interface AnonymizedSourcingDemandRow {
  city: string;
  appId: string;
  lane: string;
  openTicketCount: number;
  topTags: readonly string[];
}

function resolveCoreServiceBaseUrl(opts: CoreBridgeHttpOptions): string | null {
  const env = opts.env ?? process.env;
  const raw = (opts.baseUrl ?? env.NETWORK_SERVICE_URL ?? env.NETWORK_INTERNAL_URL ?? "").trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

function resolveCoreAuthHeaders(
  opts: CoreBridgeHttpOptions,
  kind: "admin" | "internal",
): Record<string, string> {
  const env = opts.env ?? process.env;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (kind === "internal") {
    const token = (
      opts.internalToken
      ?? env.NETWORK_INTERNAL_TOKEN
      ?? opts.adminToken
      ?? env.NETWORK_ADMIN_TOKEN
      ?? env.NETWORK_STAFF_TOKEN
      ?? ""
    ).trim();
    if (token) headers.authorization = `Bearer ${token}`;
  } else {
    const token = (
      opts.adminToken
      ?? env.NETWORK_ADMIN_TOKEN
      ?? env.NETWORK_STAFF_TOKEN
      ?? env.NETWORK_INTERNAL_TOKEN
      ?? ""
    ).trim();
    if (token) headers.authorization = `Bearer ${token}`;
  }
  return headers;
}

async function callCoreServiceJson<T>(
  method: "GET" | "POST",
  path: string,
  body: unknown,
  opts: CoreBridgeHttpOptions,
  authKind: "admin" | "internal" = "admin",
): Promise<CoreBridgeHttpResult<T>> {
  const baseUrl = resolveCoreServiceBaseUrl(opts);
  if (!baseUrl) {
    return { ok: false, status: 0, skipped: true, error: "network_service_url_unconfigured" };
  }
  const fetchFn = opts.fetchFn ?? fetch;
  const controller = new AbortController();
  const timeoutMs = Math.max(1000, Math.min(30_000, opts.timeoutMs ?? 8_000));
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${baseUrl}${path}`, {
      method,
      headers: resolveCoreAuthHeaders(opts, authKind),
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!res.ok) {
      const errMsg =
        typeof parsed?.error === "string"
          ? parsed.error
          : typeof parsed?.reason === "string"
            ? parsed.reason
            : `http_${res.status}`;
      return { ok: false, status: res.status, data: parsed as T | undefined, error: errMsg };
    }
    return { ok: true, status: res.status, data: parsed as T | undefined };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function syncVerifiedBdVenueToCore(
  deal: BdDeal,
  opts: BdVenueCandidateOptions & CoreBridgeHttpOptions = {},
): Promise<CoreBridgeHttpResult<{ venue?: Record<string, unknown>; candidate?: BdVenueCandidate }>> {
  const candidate = buildBdVenueCandidate(deal, opts);
  if (!candidate) {
    return { ok: false, status: 400, error: "bd_deal_not_eligible_for_venue_sync" };
  }
  const res = await callCoreServiceJson<{ venue?: Record<string, unknown> }>(
    "POST",
    "/venues",
    {
      id: candidate.id,
      city: candidate.city,
      neighborhood: candidate.neighborhood,
      name: candidate.name,
      address: candidate.address,
      category: candidate.category,
      isPublic: candidate.isPublic,
      allAges: candidate.allAges,
      ageMin: candidate.ageMin,
      isBarOnly: candidate.isBarOnly,
      isAlcoholCentric: candidate.isAlcoholCentric,
      alcoholOptional: candidate.alcoholOptional,
      groupScore: candidate.groupScore,
      dateScore: candidate.dateScore,
      source: candidate.source,
      status: "active",
    },
    opts,
    "admin",
  );
  return {
    ...res,
    data: { ...(res.data ?? {}), candidate },
  };
}

export async function registerHostedEventInCore(
  input: RegisterHostedEventCoreInput,
  opts: CoreBridgeHttpOptions = {},
): Promise<CoreBridgeHttpResult<{ event?: Record<string, unknown> }>> {
  if (!VALID_BRAND_APPS.has(input.appId)) {
    return { ok: false, status: 400, error: "invalid_app_id" };
  }
  const startsAtMs = typeof input.startsAt === "number" ? input.startsAt : Date.parse(input.startsAt);
  if (!Number.isFinite(startsAtMs)) {
    return { ok: false, status: 400, error: "invalid_starts_at" };
  }
  const endsAtMs =
    input.endsAt == null
      ? undefined
      : typeof input.endsAt === "number"
        ? input.endsAt
        : Date.parse(input.endsAt);
  const tags = [...new Set([...(input.tags ?? []), "official_network_event", "adult_18plus"])];
  return callCoreServiceJson<{ event?: Record<string, unknown> }>(
    "POST",
    `/apps/${encodeURIComponent(input.appId)}/external-events`,
    {
      ...(input.id ? { id: input.id } : {}),
      provider: input.provider ?? "luma",
      externalEventId: input.externalEventId,
      title: input.title,
      city: input.city.trim().toLowerCase(),
      neighborhood: input.neighborhood ?? undefined,
      venueName: input.venueName ?? undefined,
      url: input.url,
      startsAt: startsAtMs,
      ...(endsAtMs && Number.isFinite(endsAtMs) ? { endsAt: endsAtMs } : {}),
      tags,
      capacity: input.capacity ?? undefined,
      allAges: input.allAges === true ? true : false,
      adultOnly: true,
      hostedByNetwork: input.hostedByNetwork ?? true,
      status: input.status ?? "approved",
    },
    opts,
    "admin",
  );
}

export async function postDogfoodPeonRole(
  input: DogfoodPeonRoleInput,
  opts: CoreBridgeHttpOptions = {},
): Promise<CoreBridgeHttpResult<{ posting?: Record<string, unknown>; gig?: Record<string, unknown> }>> {
  const kind = input.kind ?? "gig";
  const city = input.city.trim().toLowerCase();
  if (!input.ownerId.trim() || !input.title.trim() || !city) {
    return { ok: false, status: 400, error: "invalid_dogfood_peon_role" };
  }
  const skills = [...new Set(input.skills ?? [kind === "job" ? "growth_ops" : "field_marketing"])]
    .filter(skill => skill.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_") !== "official_network_role").slice(0, 8);
  if (kind === "job") {
    return callCoreServiceJson<{ posting?: Record<string, unknown> }>(
      "POST",
      "/apps/peon/postings",
      {
        managerId: input.ownerId,
        officialRole: true,
        city,
        seniority: input.seniority,
        title: input.title,
        family: input.family ?? "growth_operations",
        jobType: input.jobType ?? "contract",
        mode: input.mode ?? "hybrid",
        area: input.area ?? city,
        openings: input.openings ?? 1,
        payMin: input.payMin ?? 45,
        payMax: input.payMax ?? Math.max(input.payMin ?? 45, 75),
        must: skills,
        nice: [...(input.niceSkills ?? [])],
      },
      opts,
      "admin",
    );
  }
  return callCoreServiceJson<{ gig?: Record<string, unknown> }>(
    "POST",
    "/apps/peon/gigs",
    {
      ownerId: input.ownerId,
      officialRole: true,
      title: input.title,
      category: input.category ?? "event_staff",
      rateUnit: input.rateUnit ?? "hourly",
      rateMinCents: input.rateMinCents ?? 2500,
      rateMaxCents: input.rateMaxCents ?? Math.max(input.rateMinCents ?? 2500, 4000),
      mode: input.mode ?? "onsite",
      city,
      area: input.area ?? city,
      skills,
      slots: input.slots ?? 1,
    },
    opts,
    "admin",
  );
}

export async function postDogfoodExchangeTask(
  input: DogfoodExchangeTaskInput,
  opts: CoreBridgeHttpOptions = {},
): Promise<CoreBridgeHttpResult<{ item?: Record<string, unknown>; wakeupCandidateCount?: number }>> {
  const city = input.city.trim().toLowerCase();
  if (!input.memberId.trim() || !input.title.trim() || !input.summary.trim() || !city) {
    return { ok: false, status: 400, error: "invalid_dogfood_exchange_task" };
  }
  const tags = [...new Set([...(input.tags ?? []), "official_network_task"])].slice(0, 8);
  return callCoreServiceJson<{ item?: Record<string, unknown>; wakeupCandidateCount?: number }>(
    "POST",
    "/apps/ntwrk/exchange",
    {
      memberId: input.memberId,
      city,
      neighborhood: input.neighborhood ?? undefined,
      side: input.side ?? "seeking",
      category: input.category ?? "services",
      subCategory: input.subCategory,
      mode: input.mode ?? "paid_in_person",
      title: input.title,
      summary: input.summary,
      priceCents: input.priceCents ?? undefined,
      tags,
    },
    opts,
    "admin",
  );
}

export async function fetchAnonymizedSourcingDemand(
  city?: string | null,
  opts: CoreBridgeHttpOptions = {},
): Promise<CoreBridgeHttpResult<{ demand: AnonymizedSourcingDemandRow[] }>> {
  const qs = city?.trim() ? `?city=${encodeURIComponent(city.trim().toLowerCase())}` : "";
  return callCoreServiceJson<{ demand: AnonymizedSourcingDemandRow[] }>(
    "GET",
    `/internal/sourcing-demand${qs}`,
    undefined,
    opts,
    "internal",
  );
}
