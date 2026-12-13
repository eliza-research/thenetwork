import { createHash, createHmac } from "node:crypto";
import { BlooioClient } from "../../../../packages/blooio/src/blooio/client.ts";
import { RealClock } from "../../../../packages/core/src/clock.ts";
import { resolveDevLoopbackUrl } from "../../../../packages/core/src/dev-loopback.ts";
import { buildLumaEventPayload, LUMA_CREATE_EVENT_URL, LUMA_CREATE_OUTCOME_UNKNOWN, parseLumaCreatedEvent } from "../../../../packages/core/src/externalEvents.ts";
import { canAuthorizeSpend } from "../../../../packages/core/src/generated/marketingPolicy.ts";
import { getCityPack, requireCityPack } from "../city-registry.ts";
import {
  checkLiveSendAllowlist,
  isDeployedEnvironment,
  isExplicitDevOrTestEnvironment,
  isLoopbackHttpUrl,
  resolveMockBaseUrl,
  type MarketingComplianceRuntime,
} from "../compliance-runtime.ts";
import {
  DEFAULT_APOLLO_CENTS_PER_CREDIT,
  marketingLeakAllowlist,
  RENTAHUMAN_BUYER_FEE_RATE,
  RENTAHUMAN_MCP_ENDPOINT,
} from "../constants.ts";
import { createMarketingLeakGuard } from "../policy.ts";
import type { Campaign, Clock, FetchFn, ImplementationTier } from "../types.ts";
import { validatePublicHttpsUrl } from "../validation.ts";
import { GmailLocalAdapter, isGmailMailbox, type GmailLocalMode } from "./gmail-draft.ts";

export type { FetchFn };

export interface SpendAuthInput {
  tier: number;
  amountCents: number;
  perTaskCapCents: number;
  dailySpentCents: number;
  dailyCapCents: number;
  monthlySpentCents: number;
  monthlyCapCents: number;
  billingArmed: boolean;
  lockdown: boolean;
  useSlopCash: boolean;
  slopCashEnabled: boolean;
}

export type PaidAdapterId =
  | "email"
  | "sms_voice"
  | "rentahuman"
  | "print_fliers"
  | "qr_links"
  | "events"
  | "media_video"
  | "payouts"
  | "enrichment";

export type AdapterReadiness = "ready" | "dry_run" | "missing_credentials" | "blocked";

export type AdapterExecutionMode = "live" | "dry_run" | "blocked_policy";

export type PaidExecutionMode = "dry_run" | "mock_twin" | "live_billing";

export interface BlooioOutboundBridge {
  sendSms(input: {
    toE164: string;
    fromE164?: string;
    body: string;
    idempotencyKey: string;
  }): Promise<{ externalRef: string | null; data: Record<string, unknown> }>;
}

export interface ProviderSpec {
  readonly id: string;
  readonly label: string;
  readonly requiredEnv: readonly string[];
  readonly endpoint: string;
}

export interface ProviderStatus {
  id: string;
  label: string;
  requiredEnv: readonly string[];
  configured: boolean;
  missingEnv: string[];
  endpoint: string;
}

export interface AdapterStatus {
  id: PaidAdapterId;
  label: string;
  tier: 3 | 4;
  readiness: AdapterReadiness;
  executionMode?: PaidExecutionMode;
  activeProvider: string | null;
  liveBillingEnabled: boolean;
  providers: ProviderStatus[];
}

export interface AdapterReceipt<TResult = Record<string, unknown>> {
  ok: boolean;
  adapterId: PaidAdapterId;
  provider: string;
  mode: AdapterExecutionMode;
  executionMode?: PaidExecutionMode;
  authorized: boolean;
  amountCents: number;
  idempotencyKey: string;
  externalRef: string | null;
  reason: string;
  data: TResult | null;
  executedAt: string;
}

export interface AdapterExecuteContext {
  spend: SpendAuthInput;
  idempotencyKey: string;
  campaignId?: string;
  taskId?: string | null;
  preferredProvider?: string;
  targetStopped?: boolean;
  forceDryRun?: boolean;
}

export interface SpendRecorderStore {
  authorizeSpend(input: {
    campaignId: string;
    taskId?: string | null;
    adapterId: string;
    tier: ImplementationTier;
    amountCents: number;
    entryType: "dry_run" | "reserve" | "commit" | "release" | "refund";
    adjustsEntryId?: string;
    fromReserve?: boolean;
    idempotencyKey: string;
    externalRef?: string | null;
    useSlopCash?: boolean;
    slopCashEnvEnabled?: boolean;
  }): Promise<unknown>;
  getSql?(): unknown;
}

const NUMERIC_LEDGER_ID_RE = /^[1-9]\d{0,17}$/;

export async function releaseSpendReservation(
  store: SpendRecorderStore,
  input: {
    campaignId: string;
    taskId?: string | null;
    adapterId: string;
    tier: ImplementationTier;
    amountCents: number;
    idempotencyKey: string;
    reserveEntryId?: string | null;
    useSlopCash?: boolean;
    slopCashEnvEnabled?: boolean;
  },
): Promise<void> {
  const adjustsEntryId =
    input.reserveEntryId && NUMERIC_LEDGER_ID_RE.test(input.reserveEntryId)
      ? input.reserveEntryId
      : undefined;
  const base = {
    campaignId: input.campaignId,
    taskId: input.taskId ?? null,
    adapterId: input.adapterId,
    tier: input.tier,
    amountCents: input.amountCents,
    entryType: "release" as const,
    idempotencyKey: input.idempotencyKey,
    useSlopCash: input.useSlopCash,
    slopCashEnvEnabled: input.slopCashEnvEnabled,
  };
  if (!adjustsEntryId) {
    await store.authorizeSpend(base);
    return;
  }
  try {
    await store.authorizeSpend({ ...base, adjustsEntryId });
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err && typeof err.code === "string"
        ? err.code
        : "";
    if (code === "INVALID_BUDGET_ADJUSTMENT" || code === "DURABLE_BUDGET_STORE_REQUIRED") {
      await store.authorizeSpend(base);
      return;
    }
    throw err;
  }
}

export interface SpendAuthorizedEvent {
  campaignId?: string;
  taskId?: string | null;
  adapterId: PaidAdapterId;
  provider: string;
  tier: 3 | 4;
  amountCents: number;
  mode: AdapterExecutionMode;
  idempotencyKey: string;
  externalRef: string | null;
}

export type OnSpendAuthorizedHook = (event: SpendAuthorizedEvent) => Promise<void> | void;

export interface EmailSendInput {
  to: string;
  from?: string;
  account?: string;
  subject: string;
  text: string;
  html?: string;
  inboxId?: string;
  headers?: Record<string, string>;
  mode?: string;
  attachments?: readonly string[];
  isCommercial?: boolean;
  isCold?: boolean;
  city?: string;
  humanId?: string;
}

export interface SmsVoiceInput {
  toE164: string;
  body?: string;
  fromE164?: string;
  twimlUrl?: string;
  gatherActionUrl?: string;
  action?: "sms" | "lookup" | "voice";
  optedIn: boolean;
}

export interface RentAHumanInput {
  city: string;
  title: string;
  brief: string;
  neighborhood: string;
  shiftHours: number;
  budgetCents: number;
  qrBatchCode?: string;
  requiredProofs?: string[];
}

export interface StructuredPostalAddress {
  name: string;
  addressLine1: string;
  city: string;
  stateCode: string;
  zip: string;
  countryCode?: string;
}

export interface PrintFliersInput {
  quantity: number;
  productType: "fliers" | "postcards" | "tabletop_cards";
  qrBatchCode: string;
  destinationAddress: string;
  recipient?: StructuredPostalAddress;
  recipients?: StructuredPostalAddress[];
  fromAddress?: StructuredPostalAddress;
  variantId?: number;
  size?: "4x6" | "6x9" | "6x11";
  artworkUrl: string;
  backArtworkUrl?: string;
  rush?: boolean;
  productUuid?: string;
  runsizeUuid?: string;
  turnaroundtimeUuid?: string;
  colorspecUuid?: string;
  optionUuids?: string[];
}

export interface QrLinksInput {
  destinationUrl: string;
  linkId?: string;
  domain?: string;
  slug?: string;
  externalId?: string;
  qrBatchCode: string;
  tags?: string[];
  tagIds?: string[];
}

export interface EventsInput {
  name: string;
  startIso: string;
  endIso: string;
  city: string;
  venueName: string;
  description: string;
  capacity?: number;
  visibility?: "private";
}

export interface MediaVideoInput {
  kind: "voiceover" | "avatar_video" | "short_clip";
  promptOrScript: string;
  durationSec: number;
  voiceId?: string;
  avatarId?: string;
  promptImage?: string;
  startKeyframeId?: string;
  aspectRatio?: "9:16" | "16:9" | "1:1";
  audioId?: string;
  modelName?: string;
}

export interface PayoutInput {
  recipientId: string;
  recipientEmail?: string;
  recipientName: string;
  amountCents: number;
  memo: string;
  rail: "stripe_connect" | "tremendous";
  fundingSourceId?: string;
  products?: string[];
}

export interface ApolloEnrichmentInput {
  apolloPersonId?: string;
  firstName?: string;
  lastName?: string;
  organizationName?: string;
  domain?: string;
  linkedinUrl?: string;
  email?: string;
  creditsRequested?: number;
}

export interface PaidAdapterInputMap {
  email: EmailSendInput;
  sms_voice: SmsVoiceInput;
  rentahuman: RentAHumanInput;
  print_fliers: PrintFliersInput;
  qr_links: QrLinksInput;
  events: EventsInput;
  media_video: MediaVideoInput;
  payouts: PayoutInput;
  enrichment: ApolloEnrichmentInput;
}

export interface PaidAdapter<TInput, TResult = Record<string, unknown>> {
  readonly id: PaidAdapterId;
  readonly label: string;
  readonly tier: 3 | 4;
  readonly providers: readonly ProviderSpec[];
  getStatus(env: Record<string, string | undefined>): AdapterStatus;
  estimateCostCents(input: TInput): number;
  dryRun(
    input: TInput,
    idempotencyKey: string,
    env: Record<string, string | undefined>,
    preferredProvider?: string,
  ): Promise<AdapterReceipt<TResult>>;
  execute(
    input: TInput,
    context: AdapterExecuteContext,
  ): Promise<AdapterReceipt<TResult>>;
}

export interface PaidAdapterRegistryOptions {
  env?: Record<string, string | undefined>;
  fetchFn?: FetchFn;
  clock?: Clock;
  store?: SpendRecorderStore;
  onSpendAuthorized?: OnSpendAuthorizedHook;
  endpointOverrides?: Partial<Record<string, string>>;
  compliance?: MarketingComplianceRuntime;
  gmailLocal?: GmailLocalAdapter;
  blooioOutbound?: BlooioOutboundBridge;
  payoutTransportWired?: boolean;
}

const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const RENTAHUMAN_MIN_ESCROW_CENTS = 100 + Math.round(100 * RENTAHUMAN_BUYER_FEE_RATE);
const DEFAULT_TREMENDOUS_PRODUCTS = ["Q24BD9EZ332JT"];
const E164_RE = /^\+[1-9]\d{6,14}$/;

function createDefaultClock(): Clock {
  return new RealClock();
}

function isValidHttpsUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Helper to construct a `SpendAuthInput` from a Campaign and estimated task spend. */
export function spendAuthFromCampaign(
  campaign: Campaign,
  amountCents: number,
  opts?: {
    tier?: 3 | 4;
    useSlopCash?: boolean;
    env?: Record<string, string | undefined>;
  },
): SpendAuthInput {
  const envFlag = (opts?.env ?? process.env)["MARKETING_SLOP_CASH_ENABLED"] === "1";
  return {
    tier: opts?.tier ?? 3,
    amountCents: Math.round(amountCents),
    perTaskCapCents: campaign.maxTaskCents,
    dailySpentCents: campaign.dailySpentCents,
    dailyCapCents: campaign.dailyCapCents,
    monthlySpentCents: campaign.spentCents + campaign.reservedCents,
    monthlyCapCents: campaign.monthlyBudgetCents,
    billingArmed: campaign.billingArmed,
    lockdown: campaign.riskDial === "lockdown",
    useSlopCash: opts?.useSlopCash ?? false,
    slopCashEnabled: campaign.slopCashEnabled && envFlag,
  };
}

function hasEnv(
  env: Record<string, string | undefined>,
  key: string,
): boolean {
  const val = env[key];
  return typeof val === "string" && val.trim().length > 0;
}

const MOCK_PROVIDER_PATHS: Readonly<Record<string, string>> = {
  resend: "/email/resend/emails",
  sendgrid: "/email/sendgrid/v3/mail/send",
  postmark: "/email/postmark/email",
  agentmail: "/email/agentmail/v0/inboxes",
  smtp: "/email/smtp/send",
  twilio: "/twilio/2010-04-01",
  blooio: "/blooio/v4",
  rentahuman_mcp: "/ops/rentahuman/api/mcp",
  printful: "/ops/printful/orders",
  fourover: "/ops/fourover/orders",
  lob: "/ops/lob/v1/postcards",
  dub: "/ops/dub/links",
  luma: "/ops/luma/public/v1/event/create",
  elevenlabs: "/ops/elevenlabs/v1/text-to-speech",
  hedra: "/ops/hedra/web-app/public/generations",
  kling: "/ops/kling/v1/videos/text2video",
  runway: "/ops/runway/v1/image_to_video",
  heygen: "/ops/heygen/v2/video/generate",
  stripe_connect: "/ops/stripe/v1/transfers",
  tremendous: "/ops/tremendous/api/v2/orders",
  apollo: "/ops/apollo/v1/people/match",
};

function resolveProviderEndpoint(
  spec: ProviderSpec,
  env: Record<string, string | undefined>,
  endpointOverrides?: Partial<Record<string, string>>,
): { endpoint: string; mockActive: boolean } {
  const override = endpointOverrides?.[spec.id];
  if (override) return { endpoint: override, mockActive: true };
  const mockBase = resolveMockBaseUrl(env);
  if (mockBase && spec.id === "apollo") {
    const customApollo = env["APOLLO_MOCK_PATH"]?.trim();
    const apolloPrefix =
      customApollo === "/apollo/api/v1" || customApollo === "/ops/apollo/v1"
        ? customApollo
        : "/ops/apollo/v1";
    return { endpoint: `${mockBase}${apolloPrefix}/people/match`, mockActive: true };
  }
  const mockPath = MOCK_PROVIDER_PATHS[spec.id];
  if (mockBase && mockPath) {
    return { endpoint: `${mockBase}${mockPath}`, mockActive: true };
  }
  return { endpoint: spec.endpoint, mockActive: false };
}

function evaluateProviders(
  providers: readonly ProviderSpec[],
  env: Record<string, string | undefined>,
  endpointOverrides?: Partial<Record<string, string>>,
  gmailLocal?: GmailLocalAdapter,
): ProviderStatus[] {
  return providers.map((spec) => {
    if (spec.id === "gmail_local") {
      const configured =
        !isDeployedEnvironment(env) &&
        Boolean(gmailLocal?.isConfigured() || isGmailMailbox(env["MARKETING_GMAIL_ACCOUNT"]?.trim()));
      const mockBase = resolveMockBaseUrl(env);
      const gmailEndpoint =
        env["MARKETING_GMAIL_BASE_URL"]?.trim() ||
        env["MARKETING_GMAIL_ORIGIN"]?.trim() ||
        (mockBase ? `${mockBase}/gmail` : spec.endpoint);
      return {
        id: spec.id,
        label: spec.label,
        requiredEnv: spec.requiredEnv,
        configured,
        missingEnv: configured ? [] : [...spec.requiredEnv],
        endpoint: gmailEndpoint,
      };
    }
    const resolved = resolveProviderEndpoint(spec, env, endpointOverrides);
    let missingEnv: string[];
    if (resolved.mockActive) {
      missingEnv = [];
    } else if (spec.id === "kling") {
      const hasJwtPair = hasEnv(env, "KLING_ACCESS_KEY") && hasEnv(env, "KLING_SECRET_KEY");
      const hasLegacyKey = hasEnv(env, "KLING_API_KEY");
      missingEnv = hasJwtPair || hasLegacyKey ? [] : ["KLING_ACCESS_KEY", "KLING_SECRET_KEY"];
    } else if (spec.id === "fourover") {
      const hasHmacPair = hasEnv(env, "FOUROVER_PUBLIC_KEY") && hasEnv(env, "FOUROVER_PRIVATE_KEY");
      const hasLegacyKey = hasEnv(env, "FOUROVER_API_KEY");
      missingEnv = hasHmacPair || hasLegacyKey ? [] : ["FOUROVER_PUBLIC_KEY", "FOUROVER_PRIVATE_KEY"];
    } else {
      missingEnv = spec.requiredEnv.filter((k) => !hasEnv(env, k));
    }
    return {
      id: spec.id,
      label: spec.label,
      requiredEnv: spec.requiredEnv,
      configured: missingEnv.length === 0,
      missingEnv,
      endpoint: resolved.endpoint,
    };
  });
}

function selectActiveProvider(
  providers: readonly ProviderStatus[],
  preferredProvider?: string,
  strictPreferred = false,
): ProviderStatus | null {
  if (preferredProvider) {
    const preferred = providers.find(
      (p) => p.id === preferredProvider && p.configured,
    );
    if (preferred) return preferred;
    if (strictPreferred) return null;
  }
  return providers.find((p) => p.configured) ?? null;
}

export function resolvePaidExecutionMode(
  active: ProviderStatus | null,
  env: Record<string, string | undefined>,
  forceDryRun?: boolean,
): PaidExecutionMode {
  if (forceDryRun || !active) return "dry_run";
  if (isLoopbackHttpUrl(active.endpoint)) return "mock_twin";
  return env["MARKETING_LIVE_BILLING"] === "1" ? "live_billing" : "dry_run";
}

function computeReadiness(
  providers: readonly ProviderStatus[],
  env: Record<string, string | undefined>,
): AdapterReadiness {
  const hasAnyConfigured = providers.some((p) => p.configured);
  if (!hasAnyConfigured) return "missing_credentials";
  const localGmailConfigured = providers.some((p) => p.id === "gmail_local" && p.configured);
  if (localGmailConfigured) return "ready";
  const hasLoopbackMock = providers.some((p) => p.configured && isLoopbackHttpUrl(p.endpoint));
  if (hasLoopbackMock) return "ready";
  return env["MARKETING_LIVE_BILLING"] === "1" ? "ready" : "dry_run";
}

function describeSpendBlock(input: SpendAuthInput): string {
  const reasons: string[] = [];
  if (input.amountCents <= 0) reasons.push("amountCents must be > 0");
  if (input.amountCents > input.perTaskCapCents) {
    reasons.push(
      `amount ${input.amountCents}c exceeds per-task cap ${input.perTaskCapCents}c`,
    );
  }
  if (
    input.dailySpentCents < 0 ||
    input.dailySpentCents + input.amountCents > input.dailyCapCents
  ) {
    reasons.push(
      `daily cap exceeded (${input.dailySpentCents}c + ${input.amountCents}c > ${input.dailyCapCents}c)`,
    );
  }
  if (
    input.monthlySpentCents < 0 ||
    input.monthlySpentCents + input.amountCents > input.monthlyCapCents
  ) {
    reasons.push(
      `monthly cap exceeded (${input.monthlySpentCents}c + ${input.amountCents}c > ${input.monthlyCapCents}c)`,
    );
  }
  if (input.tier > 2 && (!input.billingArmed || input.lockdown)) {
    reasons.push(
      !input.billingArmed
        ? "campaign billingArmed is false"
        : "campaign is in lockdown",
    );
  }
  if (input.useSlopCash && !input.slopCashEnabled) {
    reasons.push("slop_cash is disabled by inv_slop_cash_disabled");
  }
  return reasons.length > 0 ? reasons.join("; ") : "blocked by marketingPolicy.canAuthorizeSpend";
}

async function parseJsonSafe(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  if (!text) return {};
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    for (let i = dataLines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed: unknown = JSON.parse(dataLines[i]);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // continue scanning SSE frames
      }
    }
    return { raw: text.slice(0, 512) };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { raw: text.slice(0, 512) };
  } catch {
    return { raw: text.slice(0, 512) };
  }
}

async function requestJson(
  fetchFn: FetchFn,
  method: "POST" | "PATCH",
  url: string,
  headers: Record<string, string>,
  body: unknown,
  opts?: { readonly redirect?: RequestRedirect },
): Promise<{ status: number; ok: boolean; json: Record<string, unknown>; headers: Headers }> {
  const res = await fetchFn(url, {
    method,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
    redirect: opts?.redirect ?? "error",
    signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
  });
  const json = await parseJsonSafe(res);
  return { status: res.status, ok: res.ok, json, headers: res.headers };
}

function mockOrEnvKey(
  env: Record<string, string | undefined>,
  envKey: string,
  endpoint: string,
  fallbackMockKey: string,
): string {
  const configured = env[envKey]?.trim();
  if (configured) return configured;
  return isLoopbackHttpUrl(endpoint) ? fallbackMockKey : "";
}

function signKlingJwt(accessKey: string, secretKey: string, nowMs: number): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const nowSec = Math.floor(nowMs / 1000);
  const payloadB64 = Buffer.from(
    JSON.stringify({ iss: accessKey, exp: nowSec + 1800, nbf: nowSec - 5 }),
  ).toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = createHmac("sha256", secretKey).update(signingInput, "utf8").digest("base64url");
  return `${signingInput}.${sigB64}`;
}

function normalizePrintfulExternalId(idempotencyKey: string): string {
  const clean = idempotencyKey.trim();
  if (clean.length <= 32) return clean;
  const hash = createHash("sha256").update(clean, "utf8").digest("hex").slice(0, 12);
  return `${clean.slice(0, 19)}-${hash}`;
}

class UnsettledPaidDispatchError extends Error {
  constructor(message: string, readonly externalRef: string) {
    super(message);
  }
}

class PreSettlementPaidDispatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreSettlementPaidDispatchError";
  }
}

function throwProviderHttpError(providerLabel: string, status: number): never {
  const message = `${providerLabel} HTTP ${status}`;
  if ((status >= 400 && status < 500 && status !== 408) || status === 501 || status === 503) {
    throw new PreSettlementPaidDispatchError(message);
  }
  throw new Error(message);
}

function isDefinitivePreSettlementFailure(err: unknown): boolean {
  if (err instanceof UnsettledPaidDispatchError) return false;
  if (err instanceof PreSettlementPaidDispatchError) return true;
  if (err instanceof Error && err.name === "HttpValidationError") return true;
  return false;
}

interface LiveDispatchRuntime {
  readonly blooioOutbound?: BlooioOutboundBridge;
  readonly clock?: Clock;
  readonly campaignId?: string;
  readonly taskId?: string | null;
}

interface LiveDispatchFn<TInput> {
  (
    provider: ProviderStatus,
    input: TInput,
    authorizedAmountCents: number,
    idempotencyKey: string,
    env: Record<string, string | undefined>,
    fetchFn: FetchFn,
    runtime?: LiveDispatchRuntime,
  ): Promise<{ externalRef: string | null; data: Record<string, unknown> }>;
}

interface AdapterDefinition<TInput> {
  readonly id: PaidAdapterId;
  readonly label: string;
  readonly tier: 3 | 4;
  readonly providers: readonly ProviderSpec[];
  estimateCostCents(input: TInput): number;
  explicitChargeCents?(input: TInput): number | undefined;
  requiredProviderId?(input: TInput): string | undefined;
  buildDryRunPayload(
    providerId: string,
    input: TInput,
    amountCents: number,
  ): Record<string, unknown>;
  validateInput?(input: TInput): string | null;
  dispatchLive: LiveDispatchFn<TInput>;
}

function buildAdapter<TInput>(
  def: AdapterDefinition<TInput>,
  opts: {
    env: Record<string, string | undefined>;
    fetchFn: FetchFn;
    clock: Clock;
    store?: SpendRecorderStore;
    onSpendAuthorized?: OnSpendAuthorizedHook;
    endpointOverrides?: Partial<Record<string, string>>;
    compliance?: MarketingComplianceRuntime;
    gmailLocal?: GmailLocalAdapter;
    blooioOutbound?: BlooioOutboundBridge;
    payoutTransportWired?: boolean;
    inFlightSpendByCampaign?: Map<string, number>;
  },
): PaidAdapter<TInput, Record<string, unknown>> {
  const getStatus = (
    env: Record<string, string | undefined>,
  ): AdapterStatus => {
    const providerStatuses = evaluateProviders(def.providers, env, opts.endpointOverrides, opts.gmailLocal);
    const active = selectActiveProvider(providerStatuses);
    const readiness = computeReadiness(providerStatuses, env);
    const executionMode = resolvePaidExecutionMode(active, env);
    const needsPayoutBinding =
      def.id === "payouts" &&
      !(opts.payoutTransportWired && (executionMode === "mock_twin" || executionMode === "live_billing"));
    return {
      id: def.id,
      label: def.label,
      tier: def.tier,
      readiness: needsPayoutBinding && readiness === "ready" ? "blocked" : readiness,
      executionMode,
      activeProvider: needsPayoutBinding ? null : active?.id ?? null,
      liveBillingEnabled: env["MARKETING_LIVE_BILLING"] === "1" || active?.id === "gmail_local",
      providers: providerStatuses,
    };
  };

  const dryRun = async (
    input: TInput,
    idempotencyKey: string,
    env: Record<string, string | undefined>,
    preferredProvider?: string,
  ): Promise<AdapterReceipt<Record<string, unknown>>> => {
    const executedAt = new Date(opts.clock.now()).toISOString();
    const requiredProvider = def.requiredProviderId?.(input);
    const desiredProvider = requiredProvider ?? preferredProvider;
    const providerStatuses = evaluateProviders(def.providers, env, opts.endpointOverrides, opts.gmailLocal);
    const active = selectActiveProvider(
      providerStatuses,
      desiredProvider,
      Boolean(requiredProvider),
    );
    const fallbackId =
      desiredProvider ?? active?.id ?? def.providers[0]?.id ?? def.id;
    const amountCents = def.estimateCostCents(input);

    const inputError = def.validateInput?.(input) ?? null;
    if (inputError) {
      return Promise.resolve({
        ok: false,
        adapterId: def.id,
        provider: active?.id ?? fallbackId,
        mode: "blocked_policy",
        authorized: false,
        amountCents,
        idempotencyKey,
        externalRef: null,
        reason: inputError,
        data: null,
        executedAt,
      });
    }

    const readiness = computeReadiness(
      requiredProvider ? providerStatuses.filter(p => p.id === requiredProvider) : providerStatuses,
      env,
    );
    const reason =
      readiness === "missing_credentials"
        ? `Dry-run receipt: no credentials configured for '${requiredProvider ?? def.id}' (no network call made).`
        : env["MARKETING_LIVE_BILLING"] !== "1"
          ? "Dry-run receipt: MARKETING_LIVE_BILLING is not '1' (no paid network call made)."
          : "Dry-run receipt requested by caller (no paid network call made).";

    return Promise.resolve({
      ok: true,
      adapterId: def.id,
      provider: active?.id ?? fallbackId,
      mode: "dry_run",
      authorized: true,
      amountCents,
      idempotencyKey,
      externalRef: `dryrun:${def.id}:${idempotencyKey}`,
      reason,
      data: def.buildDryRunPayload(active?.id ?? fallbackId, input, amountCents),
      executedAt,
    });
  };

  const recordLedger = async (
    receipt: AdapterReceipt<Record<string, unknown>>,
    context: AdapterExecuteContext,
    slopCashEnvEnabled: boolean,
    fromReserve = false,
    allowUnarmedMockTwin = false,
  ): Promise<void> => {
    if (!receipt.ok) return;
    if (opts.store && context.campaignId) {
      await opts.store.authorizeSpend({
        campaignId: context.campaignId,
        taskId: context.taskId ?? null,
        adapterId: `${def.id}:${receipt.provider}`,
        tier: (context.spend.tier || def.tier) as ImplementationTier,
        amountCents: receipt.amountCents,
        entryType: receipt.mode === "live" ? "commit" : "dry_run",
        ...(fromReserve && receipt.mode === "live" ? { fromReserve: true } : {}),
        idempotencyKey: context.idempotencyKey,
        externalRef: receipt.externalRef,
        useSlopCash: context.spend.useSlopCash,
        slopCashEnvEnabled,
        ...(allowUnarmedMockTwin ? { allowUnarmedMockTwin: true } : {}),
      });
    }
    if (opts.onSpendAuthorized) {
      await opts.onSpendAuthorized({
        campaignId: context.campaignId,
        taskId: context.taskId ?? null,
        adapterId: def.id,
        provider: receipt.provider,
        tier: def.tier,
        amountCents: receipt.amountCents,
        mode: receipt.mode,
        idempotencyKey: context.idempotencyKey,
        externalRef: receipt.externalRef,
      });
    }
  };

  const execute = async (
    input: TInput,
    context: AdapterExecuteContext,
  ): Promise<AdapterReceipt<Record<string, unknown>>> => {
    const executedAt = new Date(opts.clock.now()).toISOString();
    const estimatedCents = def.estimateCostCents(input);
    const explicitChargeCents = def.explicitChargeCents?.(input);
    const requiredProvider = def.requiredProviderId?.(input);
    const desiredProvider = requiredProvider ?? context.preferredProvider;

    const providerStatuses = evaluateProviders(def.providers, opts.env, opts.endpointOverrides, opts.gmailLocal);
    const active = selectActiveProvider(
      providerStatuses,
      desiredProvider,
      Boolean(requiredProvider),
    );
    const providerId =
      active?.id ?? desiredProvider ?? def.providers[0]?.id ?? def.id;

    if (def.id === "email" && active?.id === "gmail_local") {
      if (context.targetStopped) {
        return {
          ok: false,
          adapterId: def.id,
          provider: "gmail_local",
          mode: "blocked_policy",
          authorized: false,
          amountCents: 0,
          idempotencyKey: context.idempotencyKey,
          externalRef: null,
          reason: "Blocked by inv_stop_fence_respected: target contact is marked STOP.",
          data: null,
          executedAt,
        };
      }
      if (context.spend.lockdown) {
        return {
          ok: false,
          adapterId: def.id,
          provider: "gmail_local",
          mode: "blocked_policy",
          authorized: false,
          amountCents: 0,
          idempotencyKey: context.idempotencyKey,
          externalRef: null,
          reason: "Campaign is in lockdown.",
          data: null,
          executedAt,
        };
      }
      const inputError = def.validateInput?.(input) ?? null;
      if (inputError) {
        return {
          ok: false,
          adapterId: def.id,
          provider: "gmail_local",
          mode: "blocked_policy",
          authorized: false,
          amountCents: 0,
          idempotencyKey: context.idempotencyKey,
          externalRef: null,
          reason: inputError,
          data: null,
          executedAt,
        };
      }
      const emailInput = input as unknown as EmailSendInput;
      const gmailAdapter =
        opts.gmailLocal ??
        new GmailLocalAdapter({
          env: opts.env,
          clock: opts.clock,
          compliance: opts.compliance,
        });
      const resolvedMode: GmailLocalMode =
        emailInput.mode === "send"
          ? "send"
          : emailInput.mode === "draft"
            ? "draft"
            : gmailAdapter.isSendEnabled()
              ? "send"
              : "draft";
      const res = await gmailAdapter.dispatch({
        account: emailInput.account ?? emailInput.from,
        to: emailInput.to,
        subject: emailInput.subject,
        text: emailInput.text,
        attachments: emailInput.attachments,
        mode: resolvedMode,
        isCommercial: emailInput.isCommercial,
        isCold: emailInput.isCold,
        city: emailInput.city,
        humanId: emailInput.humanId,
        campaignId: context.campaignId,
        idempotencyKey: context.idempotencyKey,
        targetStopped: context.targetStopped,
        forceDryRun: context.forceDryRun,
      });
      return {
        ok: res.ok,
        adapterId: def.id,
        provider: "gmail_local",
        mode: res.mode === "dry_run" ? "dry_run" : res.ok ? "live" : "blocked_policy",
        authorized: res.ok,
        amountCents: 0,
        idempotencyKey: context.idempotencyKey,
        externalRef: res.externalRef,
        reason: res.reason,
        data: {
          status: res.status,
          gmailMode: res.mode,
          account: res.account,
          threadId: res.threadId,
          ...(res.violations ? { violations: res.violations } : {}),
        },
        executedAt: res.executedAt,
      };
    }

    // C-03: Strictly bind outbound charge to authorized context.spend.amountCents.
    if (
      explicitChargeCents !== undefined &&
      (!Number.isSafeInteger(explicitChargeCents) || explicitChargeCents <= 0)
    ) {
      return {
        ok: false,
        adapterId: def.id,
        provider: providerId,
        mode: "blocked_policy",
        authorized: false,
        amountCents: 0,
        idempotencyKey: context.idempotencyKey,
        externalRef: null,
        reason: "Explicit adapter charge must be a positive whole number of cents.",
        data: null,
        executedAt,
      };
    }

    if (
      explicitChargeCents !== undefined &&
      explicitChargeCents !== context.spend.amountCents
    ) {
      return {
        ok: false,
        adapterId: def.id,
        provider: providerId,
        mode: "blocked_policy",
        authorized: false,
        amountCents: explicitChargeCents,
        idempotencyKey: context.idempotencyKey,
        externalRef: null,
        reason: `Charge mismatch blocked (C-03): input charge ${explicitChargeCents}c does not equal authorized spend ${context.spend.amountCents}c.`,
        data: null,
        executedAt,
      };
    }

    const amountCents =
      explicitChargeCents !== undefined
        ? explicitChargeCents
        : context.spend.amountCents > 0
          ? Math.max(Math.round(context.spend.amountCents), estimatedCents)
          : estimatedCents;

    const slopCashEnvEnabled = opts.env["MARKETING_SLOP_CASH_ENABLED"] === "1";
    const spendInput: SpendAuthInput = {
      ...context.spend,
      tier: context.spend.tier || def.tier,
      amountCents,
      slopCashEnabled: Boolean(context.spend.slopCashEnabled && slopCashEnvEnabled),
    };

    if (context.targetStopped) {
      return {
        ok: false,
        adapterId: def.id,
        provider: providerId,
        mode: "blocked_policy",
        authorized: false,
        amountCents,
        idempotencyKey: context.idempotencyKey,
        externalRef: null,
        reason: "Blocked by inv_stop_fence_respected: target contact is marked STOP.",
        data: null,
        executedAt,
      };
    }

    const inputError = def.validateInput?.(input) ?? null;
    if (inputError) {
      return {
        ok: false,
        adapterId: def.id,
        provider: providerId,
        mode: "blocked_policy",
        authorized: false,
        amountCents,
        idempotencyKey: context.idempotencyKey,
        externalRef: null,
        reason: inputError,
        data: null,
        executedAt,
      };
    }

    const executionMode = resolvePaidExecutionMode(active, opts.env, context.forceDryRun);
    const mockActive = executionMode === "mock_twin";
    const allowUnarmedMock =
      mockActive && opts.env["MARKETING_LIVE_BILLING"] !== "1" && !isDeployedEnvironment(opts.env);
    const effectiveBillingArmed = spendInput.billingArmed || allowUnarmedMock;

    const authorized = canAuthorizeSpend(
      spendInput.tier,
      spendInput.amountCents,
      spendInput.perTaskCapCents,
      spendInput.dailySpentCents,
      spendInput.dailyCapCents,
      spendInput.monthlySpentCents,
      spendInput.monthlyCapCents,
      effectiveBillingArmed,
      spendInput.lockdown,
      spendInput.useSlopCash,
      spendInput.slopCashEnabled,
    );
    if (!authorized) {
      return {
        ok: false,
        adapterId: def.id,
        provider: providerId,
        mode: "blocked_policy",
        authorized: false,
        amountCents,
        idempotencyKey: context.idempotencyKey,
        externalRef: null,
        reason: describeSpendBlock({ ...spendInput, billingArmed: effectiveBillingArmed }),
        data: null,
        executedAt,
      };
    }

    if (def.id === "email" && opts.compliance) {
      const recipientEmail = (input as { to?: string }).to;
      if (
        recipientEmail &&
        opts.compliance.isContactSuppressedValue({ kind: "email", value: recipientEmail }).suppressed
      ) {
        return {
          ok: false,
          adapterId: def.id,
          provider: providerId,
          mode: "blocked_policy",
          authorized: false,
          amountCents,
          idempotencyKey: context.idempotencyKey,
          externalRef: null,
          reason: "Blocked by inv_stop_fence_respected: recipient email is suppressed.",
          data: null,
          executedAt,
        };
      }
    }

    if (!active || executionMode === "dry_run") {
      const receipt = await dryRun(
        input,
        context.idempotencyKey,
        opts.env,
        desiredProvider,
      );
      const boundedReceipt = { ...receipt, amountCents, executionMode: "dry_run" as const };
      await recordLedger(boundedReceipt, context, slopCashEnvEnabled, false, allowUnarmedMock);
      return boundedReceipt;
    }

    if (!mockActive) {
      if (def.id === "email") {
        const allow = checkLiveSendAllowlist("email", (input as { to?: string }).to, opts.env);
        if (!allow.allowed) {
          return {
            ok: false,
            adapterId: def.id,
            provider: active.id,
            mode: "blocked_policy",
            authorized: false,
            amountCents,
            idempotencyKey: context.idempotencyKey,
            externalRef: null,
            reason: allow.reason ?? "live_allowlist_blocked",
            data: null,
            executedAt,
          };
        }
      } else if (def.id === "sms_voice") {
        const allow = checkLiveSendAllowlist("phone", (input as SmsVoiceInput).toE164, opts.env);
        if (!allow.allowed) {
          return {
            ok: false,
            adapterId: def.id,
            provider: active.id,
            mode: "blocked_policy",
            authorized: false,
            amountCents,
            idempotencyKey: context.idempotencyKey,
            externalRef: null,
            reason: allow.reason ?? "live_allowlist_blocked",
            data: null,
            executedAt,
          };
        }
      }
    }

    const scopeKey = `paid:${def.id}:${active.id}`;
    using breakerCheck = opts.compliance?.acquireDispatch(scopeKey);
    if (opts.compliance && breakerCheck) {
      if (!breakerCheck.allowed) {
        return {
          ok: false,
          adapterId: def.id,
          provider: active.id,
          mode: "blocked_policy",
          authorized: false,
          amountCents,
          idempotencyKey: context.idempotencyKey,
          externalRef: null,
          reason: `Circuit breaker open for '${scopeKey}': ${breakerCheck.reason ?? "breaker_open"}`,
          data: null,
          executedAt,
        };
      }
      const aimdWindow = opts.compliance.getAimd(scopeKey).canDispatch();
      if (!aimdWindow.allowed) {
        return {
          ok: false,
          adapterId: def.id,
          provider: active.id,
          mode: "blocked_policy",
          authorized: false,
          amountCents,
          idempotencyKey: context.idempotencyKey,
          externalRef: null,
          reason: `AIMD backoff active for '${scopeKey}' (${aimdWindow.waitMs}ms).`,
          data: null,
          executedAt,
        };
      }
      const gcra = opts.compliance.checkRateBudget({
        provider: scopeKey,
        campaignId: context.campaignId,
      });
      if (!gcra.allowed) {
        return {
          ok: false,
          adapterId: def.id,
          provider: active.id,
          mode: "blocked_policy",
          authorized: false,
          amountCents,
          idempotencyKey: context.idempotencyKey,
          externalRef: null,
          reason: `GCRA rate limit exceeded for '${scopeKey}' (${gcra.retryAfterMs}ms).`,
          data: null,
          executedAt,
        };
      }
    }

    // Reserve in-flight spend synchronously per campaign BEFORE awaiting DB or external dispatch
    // so concurrent in-process requests fail immediately, and back it with a durable DB reservation
    // so cross-process requests cannot race past daily/monthly budget caps.
    const inFlightMap = opts.inFlightSpendByCampaign;
    const inFlightKey = context.campaignId && amountCents > 0 ? context.campaignId : null;
    if (inFlightMap && inFlightKey) {
      const currentInFlight = inFlightMap.get(inFlightKey) ?? 0;
      const inFlightAuthorized = canAuthorizeSpend(
        spendInput.tier,
        spendInput.amountCents,
        spendInput.perTaskCapCents,
        spendInput.dailySpentCents + currentInFlight,
        spendInput.dailyCapCents,
        spendInput.monthlySpentCents + currentInFlight,
        spendInput.monthlyCapCents,
        effectiveBillingArmed,
        spendInput.lockdown,
        spendInput.useSlopCash,
        spendInput.slopCashEnabled,
      );
      if (!inFlightAuthorized) {
        return {
          ok: false,
          adapterId: def.id,
          provider: active.id,
          mode: "blocked_policy",
          executionMode,
          authorized: false,
          amountCents,
          idempotencyKey: context.idempotencyKey,
          externalRef: null,
          reason: `Concurrent in-flight spend (${currentInFlight}c) plus ${amountCents}c exceeds campaign budget cap.`,
          data: null,
          executedAt,
        };
      }
      inFlightMap.set(inFlightKey, currentInFlight + amountCents);
    }

    let reserved = false;
    let reserveEntryId: string | null = null;
    const startMs = opts.clock.now();
    let liveRes: { externalRef: string | null; data: Record<string, unknown> };
    try {
      if (opts.store && context.campaignId && amountCents > 0) {
        try {
          const reserveOut = (await opts.store.authorizeSpend({
            campaignId: context.campaignId,
            taskId: context.taskId ?? null,
            adapterId: `${def.id}:${active.id}`,
            tier: spendInput.tier as ImplementationTier,
            amountCents,
            entryType: "reserve",
            idempotencyKey: `${context.idempotencyKey}:reserve`,
            useSlopCash: spendInput.useSlopCash,
            slopCashEnvEnabled,
            ...(allowUnarmedMock ? { allowUnarmedMockTwin: true } : {}),
          })) as { entry?: { id?: string }; replayed?: boolean } | undefined;
          if (reserveOut?.replayed === true) {
            return {
              ok: false,
              adapterId: def.id,
              provider: active.id,
              mode: "blocked_policy",
              executionMode,
              authorized: false,
              amountCents,
              idempotencyKey: context.idempotencyKey,
              externalRef: null,
              reason: `Idempotency key '${context.idempotencyKey}' already reserved; refusing duplicate live dispatch.`,
              data: null,
              executedAt,
            };
          }
          reserved = true;
          reserveEntryId = typeof reserveOut?.entry?.id === "string" ? reserveOut.entry.id : null;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            adapterId: def.id,
            provider: active.id,
            mode: "blocked_policy",
            executionMode,
            authorized: false,
            amountCents,
            idempotencyKey: context.idempotencyKey,
            externalRef: null,
            reason: message,
            data: null,
            executedAt,
          };
        }
      }

      const wrappedFetch: FetchFn = breakerCheck
        ? async (url, init) => {
            let res: Response;
            try {
              res = await opts.fetchFn(url, init);
            } catch (error) {
              breakerCheck.recordHttpOutcome({ ok: false, status: 503, latencyMs: Math.max(0, opts.clock.now() - startMs) });
              throw error;
            }
            const remRaw = res.headers.get("x-rate-limit-remaining");
            const limRaw = res.headers.get("x-rate-limit-limit");
            breakerCheck.recordHttpOutcome({
              ok: res.ok,
              status: res.status,
              latencyMs: Math.max(0, opts.clock.now() - startMs),
              retryAfterHeader: res.headers.get("retry-after"),
              rateLimitRemaining: remRaw !== null ? Number(remRaw) : undefined,
              rateLimitLimit: limRaw !== null ? Number(limRaw) : undefined,
            });
            return res;
          }
        : opts.fetchFn;

      liveRes = await def.dispatchLive(
        active,
        input,
        amountCents,
        context.idempotencyKey,
        opts.env,
        wrappedFetch,
        {
          blooioOutbound: opts.blooioOutbound,
          clock: opts.clock,
          campaignId: context.campaignId,
          taskId: context.taskId ?? null,
        },
      );
    } catch (err) {
      if (reserved && opts.store && context.campaignId && isDefinitivePreSettlementFailure(err)) {
        await releaseSpendReservation(opts.store, {
          campaignId: context.campaignId,
          taskId: context.taskId ?? null,
          adapterId: `${def.id}:${active.id}`,
          tier: spendInput.tier as ImplementationTier,
          amountCents,
          idempotencyKey: `${context.idempotencyKey}:release`,
          reserveEntryId,
          useSlopCash: spendInput.useSlopCash,
          slopCashEnvEnabled,
        }).catch(() => undefined);
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        adapterId: def.id,
        provider: active.id,
        mode: "live",
        executionMode,
        authorized: true,
        amountCents,
        idempotencyKey: context.idempotencyKey,
        externalRef: err instanceof UnsettledPaidDispatchError ? err.externalRef : null,
        reason: `Live provider '${active.id}' error: ${message}`,
        data: null,
        executedAt,
      };
    } finally {
      if (inFlightMap && inFlightKey) {
        const remaining = (inFlightMap.get(inFlightKey) ?? 0) - amountCents;
        if (remaining > 0) inFlightMap.set(inFlightKey, remaining);
        else inFlightMap.delete(inFlightKey);
      }
    }

    const receipt: AdapterReceipt<Record<string, unknown>> = {
      ok: true,
      adapterId: def.id,
      provider: active.id,
      mode: "live",
      executionMode,
      authorized: true,
      amountCents,
      idempotencyKey: context.idempotencyKey,
      externalRef: liveRes.externalRef,
      reason:
        executionMode === "mock_twin"
          ? `Executed via mock twin (${active.label}).`
          : `Executed live via ${active.label}.`,
      data: liveRes.data,
      executedAt,
    };
    try {
      await recordLedger(receipt, context, slopCashEnvEnabled, reserved, allowUnarmedMock);
      return receipt;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ...receipt,
        ok: false,
        reason: `Live provider '${active.id}' error: ${message}`,
        data: null,
      };
    }
  };

  return {
    id: def.id,
    label: def.label,
    tier: def.tier,
    providers: def.providers,
    getStatus,
    estimateCostCents: (input) => def.estimateCostCents(input),
    dryRun,
    execute,
  };
}

// ---------------------------------------------------------------------------
// 8 Tier-3/4 Credit-Card Plug-and-Play Adapter Definitions
// ---------------------------------------------------------------------------

const EMAIL_DEF: AdapterDefinition<EmailSendInput> = {
  id: "email",
  label: "Email Outreach & Transactional (Local Gmail primary; legacy Resend / AgentMail / SMTP)",
  tier: 3,
  providers: [
    {
      id: "gmail_local",
      label: "Local-Device Gmail (Browser Use / Chrome CDP)",
      requiredEnv: ["MARKETING_GMAIL_ACCOUNT"],
      endpoint: "local://chrome/gmail",
    },
    {
      id: "resend",
      label: "Resend (Legacy Fallback)",
      requiredEnv: ["RESEND_API_KEY"],
      endpoint: "https://api.resend.com/emails",
    },
    {
      id: "sendgrid",
      label: "SendGrid (Transactional / Outreach)",
      requiredEnv: ["SENDGRID_API_KEY"],
      endpoint: "https://api.sendgrid.com/v3/mail/send",
    },
    {
      id: "postmark",
      label: "Postmark (Transactional / Outreach)",
      requiredEnv: ["POSTMARK_SERVER_TOKEN"],
      endpoint: "https://api.postmarkapp.com/email",
    },
    {
      id: "agentmail",
      label: "AgentMail (Legacy Fallback)",
      requiredEnv: ["AGENTMAIL_API_KEY", "AGENTMAIL_INBOX_ID"],
      endpoint: "https://api.agentmail.to/v0/inboxes",
    },
    {
      id: "smtp",
      label: "SMTP Relay (Legacy Fallback)",
      requiredEnv: ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "SMTP_RELAY_URL"],
      endpoint: "smtp://configured-host",
    },
  ],
  estimateCostCents: () => 1,
  validateInput: (input) => {
    if (!input.to || !input.to.includes("@")) return "Valid recipient email 'to' is required.";
    if (!input.subject?.trim()) return "Email 'subject' is required.";
    if (!input.text?.trim() && !input.html?.trim()) return "Email 'text' or 'html' body is required.";
    return null;
  },
  buildDryRunPayload: (providerId, input, amountCents) => ({
    provider: providerId,
    to: input.to,
    subject: input.subject,
    estimatedCents: amountCents,
  }),
  async dispatchLive(provider, input, _amountCents, idempotencyKey, env, fetchFn) {
    if (input.mode === "draft") {
      return {
        externalRef: `draft:email:${idempotencyKey}`,
        data: { mode: "draft", to: input.to, subject: input.subject },
      };
    }
    const postalAddress =
      env["MARKETING_POSTAL_ADDRESS"]?.trim() ||
      "The Network Ops, 228 Park Ave S Suite 49120, New York, NY 10003";
    const escapedPostal = postalAddress.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const canonicalFooterRe = new RegExp(
      `\\n+---\\nSent by [^\\n]{1,80} AI assistant on behalf of [^\\n]{1,80}\\.\\n${escapedPostal}\\n(?:Unsubscribe instantly: https?:\\/\\/[^\\s]+\\/api\\/unsubscribe\\?token=[A-Za-z0-9_~.%-]+ or reply STOP\\.|Reply STOP at any time or unsubscribe: https?:\\/\\/[^\\s]+\\/api\\/unsubscribe\\?token=[A-Za-z0-9_~.%-]+)\\s*$`,
    );
    const bodyForLeakCheck = input.text.replace(canonicalFooterRe, "");
    const leakGuard = createMarketingLeakGuard(env, {
      allow: [...marketingLeakAllowlist(input.from ? [input.from] : [], env)],
    });
    const leakReasons = leakGuard.check(`${input.subject}\n${bodyForLeakCheck}\n${input.html ?? ""}`);
    if (leakReasons.length > 0) {
      throw new Error(`leak_guard_blocked:${leakReasons.join(",")}`);
    }
    if (provider.id === "resend") {
      const res = await requestJson(
        fetchFn,
        "POST",
        provider.endpoint,
        {
          authorization: `Bearer ${mockOrEnvKey(env, "RESEND_API_KEY", provider.endpoint, "mock-resend-key")}`,
          "user-agent": "thenetwork/1.0",
          "idempotency-key": idempotencyKey,
        },
        {
          from: input.from ?? env["MARKETING_FROM_EMAIL"] ?? "ops@ntwrk.party",
          to: [input.to],
          subject: input.subject,
          text: input.text,
          ...(input.html ? { html: input.html } : {}),
          ...(input.headers ? { headers: input.headers } : {}),
        },
      );
      if (!res.ok) throwProviderHttpError("Resend", res.status);
      const id = typeof res.json["id"] === "string" ? res.json["id"] : null;
      return { externalRef: id, data: res.json };
    }

    if (provider.id === "sendgrid") {
      const fromEmail = input.from ?? env["MARKETING_FROM_EMAIL"] ?? "ops@ntwrk.party";
      const content: Array<{ type: string; value: string }> = [
        { type: "text/plain", value: input.text },
      ];
      if (input.html) {
        content.push({ type: "text/html", value: input.html });
      }
      const res = await requestJson(
        fetchFn,
        "POST",
        provider.endpoint,
        {
          authorization: `Bearer ${mockOrEnvKey(env, "SENDGRID_API_KEY", provider.endpoint, "mock-sendgrid-key")}`,
          "idempotency-key": idempotencyKey,
        },
        {
          personalizations: [{ to: [{ email: input.to }], subject: input.subject }],
          from: { email: fromEmail },
          subject: input.subject,
          content,
          ...(input.headers ? { headers: input.headers } : {}),
        },
      );
      if (!res.ok) throwProviderHttpError("SendGrid", res.status);
      const headerMsgId = res.headers.get("x-message-id")?.trim();
      const id =
        headerMsgId ||
        (typeof res.json["message_id"] === "string" && res.json["message_id"].trim()
          ? res.json["message_id"].trim()
          : typeof res.json["id"] === "string" && res.json["id"].trim()
            ? res.json["id"].trim()
            : `sg:${idempotencyKey}`);
      return { externalRef: id, data: headerMsgId ? { ...res.json, message_id: headerMsgId } : res.json };
    }

    if (provider.id === "postmark") {
      const fromEmail = input.from ?? env["MARKETING_FROM_EMAIL"] ?? "ops@ntwrk.party";
      const res = await requestJson(
        fetchFn,
        "POST",
        provider.endpoint,
        {
          accept: "application/json",
          "x-postmark-server-token": mockOrEnvKey(env, "POSTMARK_SERVER_TOKEN", provider.endpoint, "mock-postmark-token"),
          "idempotency-key": idempotencyKey,
        },
        {
          From: fromEmail,
          To: input.to,
          Subject: input.subject,
          TextBody: input.text,
          ...(input.html ? { HtmlBody: input.html } : {}),
          ...(input.headers
            ? {
                Headers: Object.entries(input.headers).map(([Name, Value]) => ({ Name, Value })),
              }
            : {}),
        },
      );
      if (!res.ok) throwProviderHttpError("Postmark", res.status);
      if (typeof res.json["ErrorCode"] === "number" && res.json["ErrorCode"] !== 0) {
        const msg = typeof res.json["Message"] === "string" ? res.json["Message"] : "Postmark API error";
        throw new PreSettlementPaidDispatchError(`Postmark ErrorCode ${res.json["ErrorCode"]}: ${msg}`);
      }
      const id =
        typeof res.json["MessageID"] === "string"
          ? res.json["MessageID"]
          : typeof res.json["id"] === "string"
            ? res.json["id"]
            : `pm:${idempotencyKey}`;
      return { externalRef: id, data: res.json };
    }

    if (provider.id === "agentmail") {
      const rawInbox =
        input.inboxId?.trim() ||
        env["AGENTMAIL_INBOX_ID"]?.trim() ||
        (isLoopbackHttpUrl(provider.endpoint) ? "ops@agentmail.to" : "");
      if (!rawInbox) {
        throw new PreSettlementPaidDispatchError(
          "AgentMail live dispatch requires AGENTMAIL_INBOX_ID (or input.inboxId).",
        );
      }
      const inbox = encodeURIComponent(rawInbox);
      const res = await requestJson(
        fetchFn,
        "POST",
        `${provider.endpoint}/${inbox}/messages/send`,
        {
          authorization: `Bearer ${mockOrEnvKey(env, "AGENTMAIL_API_KEY", provider.endpoint, "mock-agentmail-key")}`,
          "idempotency-key": idempotencyKey,
        },
        {
          to: input.to,
          subject: input.subject,
          text: input.text,
          ...(input.html ? { html: input.html } : {}),
          ...(input.headers ? { headers: input.headers } : {}),
        },
      );
      if (!res.ok) throwProviderHttpError("AgentMail", res.status);
      const id =
        typeof res.json["message_id"] === "string"
          ? res.json["message_id"]
          : typeof res.json["id"] === "string"
            ? res.json["id"]
            : null;
      return { externalRef: id, data: res.json };
    }

    const rawRelayUrl = isLoopbackHttpUrl(provider.endpoint)
      ? provider.endpoint
      : env["SMTP_RELAY_URL"]?.trim();
    if (!rawRelayUrl) {
      throw new PreSettlementPaidDispatchError(
        "SMTP live dispatch requires SMTP_RELAY_URL (HTTPS relay); configure MARKETING_GMAIL_ACCOUNT for local Gmail or RESEND_API_KEY/AGENTMAIL_API_KEY for API fallback.",
      );
    }
    const relayUrl =
      isExplicitDevOrTestEnvironment(env) && isLoopbackHttpUrl(rawRelayUrl)
        ? rawRelayUrl
        : validatePublicHttpsUrl(rawRelayUrl, "SMTP_RELAY_URL");
    const relayAuth = `Basic ${Buffer.from(`${env["SMTP_USER"] ?? ""}:${env["SMTP_PASS"] ?? ""}`).toString("base64")}`;
    const res = await requestJson(
      fetchFn,
      "POST",
      relayUrl,
      {
        authorization: relayAuth,
        "idempotency-key": idempotencyKey,
      },
      {
        host: env["SMTP_HOST"],
        from: input.from ?? env["MARKETING_FROM_EMAIL"] ?? "ops@ntwrk.party",
        to: input.to,
        subject: input.subject,
        text: input.text,
        ...(input.html ? { html: input.html } : {}),
      },
    );
    if (!res.ok) throwProviderHttpError("SMTP Relay", res.status);
    const ref =
      typeof res.json["messageId"] === "string"
        ? res.json["messageId"]
        : typeof res.json["id"] === "string"
          ? res.json["id"]
          : `smtp:${idempotencyKey}`;
    return { externalRef: ref, data: res.json };
  },
};

const SMS_VOICE_DEF: AdapterDefinition<SmsVoiceInput> = {
  id: "sms_voice",
  label: "SMS, Lookup & Voice (Twilio / Blooio)",
  tier: 3,
  providers: [
    {
      id: "twilio",
      label: "Twilio",
      requiredEnv: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"],
      endpoint: "https://api.twilio.com/2010-04-01",
    },
    {
      id: "blooio",
      label: "Blooio",
      requiredEnv: ["BLOOIO_API_KEY"],
      endpoint: "https://api.blooio.com/v4",
    },
  ],
  estimateCostCents: (input) =>
    input.action === "lookup" ? 2 : input.action === "voice" ? 15 : 5,
  requiredProviderId: (input) => input.action === "lookup" ? "twilio" : undefined,
  validateInput: (input) => {
    if (!E164_RE.test(input.toE164)) {
      return `Phone number 'toE164' must be E.164 format (got '${input.toE164}').`;
    }
    if (input.action !== "lookup" && !input.optedIn) {
      return "Cold SMS/voice is prohibited: recipient must be opted-in.";
    }
    if (input.action === "voice" && !input.twimlUrl && !input.body?.trim()) {
      return "Voice call requires either 'twimlUrl' or spoken 'body'.";
    }
    if (input.twimlUrl && !isValidHttpsUrl(input.twimlUrl)) {
      return "Voice 'twimlUrl' must be a valid http(s) URL.";
    }
    return null;
  },
  buildDryRunPayload: (providerId, input, amountCents) => ({
    provider: providerId,
    action: input.action ?? "sms",
    toE164: input.toE164,
    optedIn: input.optedIn,
    estimatedCents: amountCents,
  }),
  async dispatchLive(provider, input, _amountCents, idempotencyKey, env, fetchFn, runtime) {
    if (provider.id === "twilio") {
      const loopback = isLoopbackHttpUrl(provider.endpoint);
      const sid = env["TWILIO_ACCOUNT_SID"]?.trim() || (loopback ? "AC_MOCK" : "");
      const token = env["TWILIO_AUTH_TOKEN"]?.trim() || (loopback ? "mock-token" : "");
      const authHeader = `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`;

      if (input.action === "lookup") {
        const url = new URL(loopback ? provider.endpoint : "https://lookups.twilio.com");
        const pathPrefix = loopback
          ? `${url.pathname.replace(/\/2010-04-01\/?$/, "").replace(/\/lookups\/v2\/?$/, "").replace(/\/+$/, "")}/lookups`
          : "";
        url.pathname = `${pathPrefix}/v2/PhoneNumbers/${encodeURIComponent(input.toE164)}`;
        url.search = "";
        url.searchParams.set("Fields", "line_type_intelligence,sms_pumping_risk");
        const res = await fetchFn(url.href, {
          method: "GET",
          headers: { authorization: authHeader },
          redirect: "error",
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        });
        const json = await parseJsonSafe(res);
        if (!res.ok) throwProviderHttpError("Twilio Lookup", res.status);
        return { externalRef: `twilio-lookup:${idempotencyKey}`, data: json };
      }

      const fromNumber =
        input.fromE164 ?? env["TWILIO_FROM_NUMBER"] ?? (loopback ? "+14155550100" : "");
      if (!fromNumber) {
        throw new PreSettlementPaidDispatchError("Twilio requires fromE164 or TWILIO_FROM_NUMBER.");
      }

      if (input.action === "voice") {
        const twimlBody = input.gatherActionUrl
          ? `<Response><Gather input="dtmf" numDigits="6" timeout="15" action="${escapeXml(input.gatherActionUrl)}" method="POST"><Say>${escapeXml(input.body ?? "")}</Say></Gather><Say>We did not receive your code. Goodbye.</Say></Response>`
          : `<Response><Say>${escapeXml(input.body ?? "")}</Say></Response>`;
        const form = new URLSearchParams({
          To: input.toE164,
          From: fromNumber,
          ...(input.twimlUrl ? { Url: input.twimlUrl } : { Twiml: twimlBody }),
        });
        const res = await fetchFn(
          `${provider.endpoint}/Accounts/${encodeURIComponent(sid)}/Calls.json`,
          {
            method: "POST",
            headers: {
              authorization: authHeader,
              "content-type": "application/x-www-form-urlencoded",
            },
            body: form.toString(),
            redirect: "error",
            signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
          },
        );
        const json = await parseJsonSafe(res);
        if (!res.ok) throwProviderHttpError("Twilio Voice", res.status);
        const ref = typeof json["sid"] === "string" ? json["sid"] : null;
        return { externalRef: ref, data: json };
      }

      const form = new URLSearchParams({
        To: input.toE164,
        From: fromNumber,
        Body: input.body ?? "",
      });
      const res = await fetchFn(
        `${provider.endpoint}/Accounts/${encodeURIComponent(sid)}/Messages.json`,
        {
          method: "POST",
          headers: {
            authorization: authHeader,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
          redirect: "error",
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        },
      );
      const json = await parseJsonSafe(res);
      if (!res.ok) throwProviderHttpError("Twilio SMS", res.status);
      const ref = typeof json["sid"] === "string" ? json["sid"] : null;
      return { externalRef: ref, data: json };
    }

    if (input.action === "lookup" || input.action === "voice") {
      throw new PreSettlementPaidDispatchError(
        `Blooio does not support action '${input.action}'; configure Twilio for lookup/voice.`,
      );
    }

    if (runtime?.blooioOutbound) {
      return runtime.blooioOutbound.sendSms({
        toE164: input.toE164,
        fromE164: input.fromE164 ?? env["BLOOIO_FROM_NUMBER"],
        body: input.body ?? "",
        idempotencyKey,
      });
    }

    if (!isLoopbackHttpUrl(provider.endpoint)) {
      throw new PreSettlementPaidDispatchError(
        "Direct Blooio v1 send is disabled; route SMS through the verified OutboundQueue boundary.",
      );
    }

    const blooioKey = env["BLOOIO_API_KEY"]?.trim() || (resolveMockBaseUrl(env) ? "mock-blooio-key" : "");
    if (provider.endpoint.includes("/v1/api/send-message")) {
      const res = await requestJson(
        fetchFn,
        "POST",
        provider.endpoint,
        {
          authorization: `Bearer ${blooioKey}`,
          "idempotency-key": idempotencyKey,
        },
        {
          identifier: input.toE164,
          message: input.body ?? "",
        },
      );
      if (!res.ok) throwProviderHttpError("Blooio", res.status);
      const ref =
        typeof res.json["message_id"] === "string"
          ? res.json["message_id"]
          : typeof res.json["id"] === "string"
            ? res.json["id"]
            : null;
      return { externalRef: ref, data: res.json };
    }

    const v4Base = provider.endpoint.replace(/\/messages\/?$/, "");
    const client = new BlooioClient({
      apiKey: blooioKey,
      baseUrl: v4Base,
      fetch: (u, init) => fetchFn(u, init),
      timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
    });
    const receipt = await client.send({
      to: input.toE164,
      from: input.fromE164 ?? env["BLOOIO_FROM_NUMBER"]?.trim() ?? undefined,
      text: input.body ?? "",
      idempotencyKey,
    });
    return {
      externalRef: receipt.providerMessageId ?? null,
      data: {
        providerMessageId: receipt.providerMessageId ?? null,
        chatId: receipt.chatId ?? null,
        status: receipt.status,
        transport: receipt.transport ?? null,
      },
    };
  },
};

function rentAHumanObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function rentAHumanToolPayload(result: Record<string, unknown>): Record<string, unknown> | undefined {
  if ("structuredContent" in result) return rentAHumanObject(result.structuredContent);
  const content: unknown = result.content;
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const block = rentAHumanObject(content[0]);
  if (block?.type !== "text" || typeof block.text !== "string") return undefined;
  try {
    return rentAHumanObject(JSON.parse(block.text));
  } catch {
    return undefined;
  }
}

function readRentAHumanReceipt(
  rpc: Record<string, unknown>,
  requestId: string,
  authorizedAmountCents: number,
): { externalRef: string; data: Record<string, unknown> } {
  if (rpc.jsonrpc !== "2.0" || rpc.id !== requestId) {
    throw new Error("RentAHuman MCP did not return a matching JSON-RPC reply.");
  }
  if (rpc.error != null) throw new PreSettlementPaidDispatchError("RentAHuman MCP JSON-RPC refusal.");
  const result = rentAHumanObject(rpc.result);
  if (!result) throw new Error("RentAHuman MCP reply has no tool result.");
  if (result.isError === true) throw new PreSettlementPaidDispatchError("RentAHuman MCP tool refused the bounty.");
  if (result.isError !== undefined && result.isError !== false) {
    throw new Error("RentAHuman MCP returned an invalid tool result.");
  }

  const body = rentAHumanToolPayload(result);
  if (!body || body.error != null || body.dryRun != null) {
    throw new Error("RentAHuman MCP reply does not confirm a bounty.");
  }
  const externalRef = body.bountyId;
  if (typeof externalRef !== "string" || !externalRef || externalRef.trim() !== externalRef) {
    throw new Error("RentAHuman MCP reply has no valid bounty ID.");
  }

  const status = body.status;
  if (status === "draft" && body.charge == null && body.isChargeUnread !== true) {
    throw new UnsettledPaidDispatchError("RentAHuman returned an unfunded draft.", externalRef);
  }
  const charge = rentAHumanObject(body.charge);
  if (
    (status !== "open" &&
      status !== "under_review" &&
      status !== "paused" &&
      status !== "completed" &&
      status !== "closed") ||
    (body.isChargeUnread !== undefined && body.isChargeUnread !== false) ||
    charge?.currency !== "usd" ||
    charge.amount !== authorizedAmountCents
  ) {
    throw new UnsettledPaidDispatchError(
      "RentAHuman did not confirm the authorized wallet charge. Reconcile the bounty before retrying.",
      externalRef,
    );
  }

  return {
    externalRef,
    data: { bountyId: externalRef, status, charge: { amount: charge.amount, currency: charge.currency } },
  };
}

const RENTAHUMAN_DEF: AdapterDefinition<RentAHumanInput> = {
  id: "rentahuman",
  label: "RentAHuman MCP Street-Team & Activator Hiring",
  tier: 4,
  providers: [
    {
      id: "rentahuman_mcp",
      label: "RentAHuman MCP",
      requiredEnv: ["RENTAHUMAN_API_KEY"],
      endpoint: RENTAHUMAN_MCP_ENDPOINT,
    },
  ],
  estimateCostCents: (input) => Math.max(0, Math.round(input.budgetCents)),
  explicitChargeCents: (input) => input.budgetCents,
  validateInput: (input) => {
    if (!input.title?.trim() || !input.brief?.trim()) {
      return "RentAHuman bounty requires title and brief.";
    }
    if (!Number.isSafeInteger(input.budgetCents) || input.budgetCents < RENTAHUMAN_MIN_ESCROW_CENTS) {
      return `RentAHuman bounty budget must cover at least ${RENTAHUMAN_MIN_ESCROW_CENTS} cents for worker pay and fee.`;
    }
    return null;
  },
  buildDryRunPayload: (providerId, input, amountCents) => ({
    provider: providerId,
    endpoint: RENTAHUMAN_MCP_ENDPOINT,
    tool: "create_bounty",
    city: input.city,
    neighborhood: input.neighborhood,
    title: input.title,
    shiftHours: input.shiftHours,
    qrBatchCode: input.qrBatchCode ?? null,
    estimatedCents: amountCents,
  }),
  async dispatchLive(provider, input, authorizedAmountCents, idempotencyKey, env, fetchFn) {
    let payoutCents = Math.round(authorizedAmountCents / (1 + RENTAHUMAN_BUYER_FEE_RATE));
    if (payoutCents + Math.round(payoutCents * RENTAHUMAN_BUYER_FEE_RATE) > authorizedAmountCents) {
      payoutCents -= 1;
    }
    const buyerFeeCents = authorizedAmountCents - payoutCents;
    const cityPack = getCityPack(input.city);
    const proofTypes =
      input.requiredProofs && input.requiredProofs.length > 0
        ? Array.from(
            new Set(
              input.requiredProofs.map((p) => {
                const lower = p.toLowerCase();
                if (lower.includes("video")) return "video";
                if (lower.includes("link") || lower.includes("url")) return "link";
                return "photo";
              }),
            ),
          )
        : ["photo"];
    const proofCriteria =
      input.requiredProofs && input.requiredProofs.length > 0
        ? input.requiredProofs.join("; ")
        : "Submit timestamped photo proof on completion.";
    const isMock = isLoopbackHttpUrl(provider.endpoint);
    const bountyArguments: Record<string, unknown> = {
      title: input.title,
      description: input.brief,
      category: "field_activation",
      location: {
        city: cityPack?.label ?? input.city,
        state: cityPack?.stateCode ?? "NY",
        country: cityPack?.country ?? "US",
        isRemoteAllowed: false,
        neighborhood: input.neighborhood,
      },
      pay: {
        type: "fixed",
        amount: payoutCents,
        estimatedHours: input.shiftHours,
      },
      proof: {
        criteria: proofCriteria,
        types: proofTypes,
      },
      dryRun: false,
      idempotencyKey,
      ...(input.qrBatchCode ? { qrBatchCode: input.qrBatchCode } : {}),
      ...(isMock
        ? {
            city: input.city,
            neighborhood: input.neighborhood,
            shift_hours: input.shiftHours,
            payout_usd: Number((payoutCents / 100).toFixed(2)),
            buyer_fee_usd: Number((buyerFeeCents / 100).toFixed(2)),
            total_escrow_usd: Number((authorizedAmountCents / 100).toFixed(2)),
            qr_batch_code: input.qrBatchCode,
            required_proofs: input.requiredProofs ?? [],
          }
        : {}),
    };
    const rahKey = mockOrEnvKey(env, "RENTAHUMAN_API_KEY", provider.endpoint, "mock-rentahuman-key");
    const res = await requestJson(
      fetchFn,
      "POST",
      provider.endpoint,
      {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${rahKey}`,
        "x-api-key": rahKey,
        "idempotency-key": idempotencyKey,
      },
      {
        jsonrpc: "2.0",
        id: idempotencyKey,
        method: "tools/call",
        params: {
          name: "create_bounty",
          arguments: bountyArguments,
        },
      },
    );
    if (!res.ok) throwProviderHttpError("RentAHuman MCP", res.status);
    return readRentAHumanReceipt(res.json, idempotencyKey, authorizedAmountCents);
  },
};

const PRINT_FLIERS_DEF: AdapterDefinition<PrintFliersInput> = {
  id: "print_fliers",
  label: "Serialized QR Fliers & Postcards (Printful / 4over / Lob)",
  tier: 3,
  providers: [
    {
      id: "printful",
      label: "Printful",
      requiredEnv: ["PRINTFUL_API_KEY"],
      endpoint: "https://api.printful.com/orders",
    },
    {
      id: "fourover",
      label: "4over",
      requiredEnv: ["FOUROVER_API_KEY"],
      endpoint: "https://api.4over.com/orders",
    },
    {
      id: "lob",
      label: "Lob",
      requiredEnv: ["LOB_API_KEY"],
      endpoint: "https://api.lob.com/v1/postcards",
    },
  ],
  estimateCostCents: (input) => {
    const unitCents =
      input.productType === "postcards"
        ? 65
        : input.productType === "tabletop_cards"
          ? 25
          : 8;
    const base = Math.max(1, Math.round(input.quantity)) * unitCents;
    return input.rush ? Math.round(base * 1.35) : base;
  },
  validateInput: (input) => {
    if (!Number.isInteger(input.quantity) || input.quantity <= 0) {
      return "Print order requires a positive integer quantity.";
    }
    if (!input.artworkUrl || !isValidHttpsUrl(input.artworkUrl)) {
      return "Print order requires a valid http(s) artworkUrl.";
    }
    if (!input.destinationAddress?.trim() && !input.recipient) {
      return "Print order requires destinationAddress or structured recipient.";
    }
    return null;
  },
  buildDryRunPayload: (providerId, input, amountCents) => ({
    provider: providerId,
    productType: input.productType,
    quantity: input.quantity,
    qrBatchCode: input.qrBatchCode,
    rush: Boolean(input.rush),
    estimatedCents: amountCents,
  }),
  async dispatchLive(provider, input, authorizedAmountCents, idempotencyKey, env, fetchFn, runtime) {
    const recipient: StructuredPostalAddress = input.recipient ?? {
      name: "The Network NYC Field Ops",
      addressLine1: input.destinationAddress,
      city: "New York",
      stateCode: "NY",
      zip: "10012",
      countryCode: "US",
    };

    if (provider.id === "printful") {
      const variantId = input.variantId ?? Number(env["PRINTFUL_DEFAULT_VARIANT_ID"] || 13490);
      if (!Number.isInteger(variantId) || variantId <= 0) {
        throw new PreSettlementPaidDispatchError("Printful requires a positive integer variantId.");
      }
      const storeId = env["PRINTFUL_STORE_ID"]?.trim();
      const confirmUrl = provider.endpoint.includes("?")
        ? `${provider.endpoint}&confirm=1`
        : `${provider.endpoint}?confirm=1`;
      const res = await requestJson(
        fetchFn,
        "POST",
        confirmUrl,
        {
          authorization: `Bearer ${mockOrEnvKey(env, "PRINTFUL_API_KEY", provider.endpoint, "mock-printful-key")}`,
          ...(storeId ? { "x-pf-store-id": storeId } : {}),
          "idempotency-key": idempotencyKey,
        },
        {
          external_id: normalizePrintfulExternalId(idempotencyKey),
          recipient: {
            name: recipient.name,
            address1: recipient.addressLine1,
            city: recipient.city,
            state_code: recipient.stateCode,
            country_code: recipient.countryCode ?? "US",
            zip: recipient.zip,
          },
          items: [
            {
              variant_id: variantId,
              quantity: input.quantity,
              name: `${input.productType} (${input.qrBatchCode})`,
              files: [{ type: "default", url: input.artworkUrl }],
            },
          ],
          retail_costs: {
            currency: "USD",
            total: (authorizedAmountCents / 100).toFixed(2),
          },
        },
      );
      if (!res.ok) throwProviderHttpError("Printful", res.status);
      const resultObj =
        res.json["result"] && typeof res.json["result"] === "object"
          ? (res.json["result"] as Record<string, unknown>)
          : res.json;
      const ref =
        typeof resultObj["id"] === "string" || typeof resultObj["id"] === "number"
          ? String(resultObj["id"])
          : `printful:${idempotencyKey}`;
      return { externalRef: ref, data: res.json };
    }

    if (provider.id === "fourover") {
      const endpoint = resolveDevLoopbackUrl(env["FOUROVER_ENDPOINT"], provider.endpoint, env);
      const publicKey = env["FOUROVER_PUBLIC_KEY"]?.trim() ?? "";
      const privateKey = env["FOUROVER_PRIVATE_KEY"]?.trim() ?? "";
      const fromAddr: StructuredPostalAddress = input.fromAddress ?? {
        name: "The Network Marketing Ops",
        addressLine1: env["LOB_FROM_ADDRESS1"] ?? "142 Bleecker St",
        city: env["LOB_FROM_CITY"] ?? "New York",
        stateCode: env["LOB_FROM_STATE"] ?? "NY",
        zip: env["LOB_FROM_ZIP"] ?? "10012",
        countryCode: "US",
      };
      const payload = {
        external_id: idempotencyKey,
        order_id: idempotencyKey,
        product_type: input.productType,
        quantity: input.quantity,
        qr_batch_code: input.qrBatchCode,
        artwork_url: input.artworkUrl,
        authorized_amount_cents: authorizedAmountCents,
        shipping_recipient: recipient,
        rush: Boolean(input.rush),
        jobs: [
          {
            job_name: `${input.productType}-${input.qrBatchCode}`,
            product_uuid: input.productUuid ?? env["FOUROVER_PRODUCT_UUID"] ?? "default-product-uuid",
            runsize_uuid: input.runsizeUuid ?? env["FOUROVER_RUNSIZE_UUID"] ?? `qty-${input.quantity}`,
            turnaroundtime_uuid:
              input.turnaroundtimeUuid ??
              env["FOUROVER_TURNAROUND_UUID"] ??
              (input.rush ? "rush-2day" : "standard-4day"),
            colorspec_uuid: input.colorspecUuid ?? env["FOUROVER_COLORSPEC_UUID"] ?? "4-4-cmyk",
            option_uuids: input.optionUuids ?? [],
            quantity: input.quantity,
            files: {
              fr: input.artworkUrl,
              bk: input.backArtworkUrl ?? input.artworkUrl,
            },
            shipTo: {
              company: recipient.name,
              address: recipient.addressLine1,
              city: recipient.city,
              state: recipient.stateCode,
              zipcode: recipient.zip,
              country: recipient.countryCode ?? "US",
            },
            shipFrom: {
              company: fromAddr.name,
              address: fromAddr.addressLine1,
              city: fromAddr.city,
              state: fromAddr.stateCode,
              zipcode: fromAddr.zip,
              country: fromAddr.countryCode ?? "US",
            },
          },
        ],
      };
      const headers: Record<string, string> = {
        "idempotency-key": idempotencyKey,
      };
      if (publicKey && privateKey) {
        const nowSec = String(Math.floor((runtime?.clock?.now() ?? 0) / 1000));
        const bodySha = createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
        const parsedPath = URL.parse(endpoint)?.pathname ?? "/orders";
        const signature = createHmac("sha256", privateKey)
          .update(`POST\n${parsedPath}\n${nowSec}\n${bodySha}`, "utf8")
          .digest("hex");
        headers["x-4over-public-key"] = publicKey;
        headers["x-4over-timestamp"] = nowSec;
        headers["x-4over-signature"] = signature;
        headers["authorization"] = `HMAC-SHA256 Credential=${publicKey}, Signature=${signature}`;
      } else {
        headers["authorization"] = `Bearer ${env["FOUROVER_API_KEY"] ?? ""}`;
      }
      const res = await requestJson(
        fetchFn,
        "POST",
        endpoint,
        headers,
        payload,
        { redirect: "error" },
      );
      if (!res.ok) throwProviderHttpError("4over", res.status);
      const ref =
        typeof res.json["order_id"] === "string"
          ? res.json["order_id"]
          : typeof res.json["id"] === "string"
            ? res.json["id"]
            : `fourover:${idempotencyKey}`;
      return { externalRef: ref, data: res.json };
    }

    const isMockLob = isLoopbackHttpUrl(provider.endpoint);
    if (!isMockLob && !input.recipient && (!input.recipients || input.recipients.length === 0)) {
      throw new PreSettlementPaidDispatchError(
        "Lob live postcard dispatch requires a structured USPS recipient (or recipients array).",
      );
    }
    const lobRecipients: StructuredPostalAddress[] =
      input.recipients && input.recipients.length > 0 ? input.recipients : [recipient];
    if (!isMockLob && input.quantity > 1 && lobRecipients.length !== input.quantity) {
      throw new PreSettlementPaidDispatchError(
        `Lob mails one postcard per API call: quantity (${input.quantity}) must equal recipients.length (${lobRecipients.length}).`,
      );
    }
    const fromAddr: StructuredPostalAddress = input.fromAddress ?? {
      name: "The Network Marketing Ops",
      addressLine1: env["LOB_FROM_ADDRESS1"] ?? "142 Bleecker St",
      city: env["LOB_FROM_CITY"] ?? "New York",
      stateCode: env["LOB_FROM_STATE"] ?? "NY",
      zip: env["LOB_FROM_ZIP"] ?? "10012",
      countryCode: "US",
    };
    const lobKey = mockOrEnvKey(env, "LOB_API_KEY", provider.endpoint, "mock-lob-key");
    const lobAuth = `Basic ${Buffer.from(`${lobKey}:`).toString("base64")}`;
    const dispatchedIds: string[] = [];
    let lastJson: Record<string, unknown> = {};
    for (let idx = 0; idx < lobRecipients.length; idx += 1) {
      const target = lobRecipients[idx];
      const itemIdem = lobRecipients.length === 1 ? idempotencyKey : `${idempotencyKey}:${idx}`;
      const res = await requestJson(
        fetchFn,
        "POST",
        provider.endpoint,
        {
          authorization: lobAuth,
          "idempotency-key": itemIdem,
        },
        {
          description: `${input.productType} batch ${input.qrBatchCode}`,
          size: input.size ?? "4x6",
          use_type: "marketing",
          to: {
            name: target.name,
            address_line1: target.addressLine1,
            address_city: target.city,
            address_state: target.stateCode,
            address_zip: target.zip,
            address_country: target.countryCode ?? "US",
          },
          from: {
            name: fromAddr.name,
            address_line1: fromAddr.addressLine1,
            address_city: fromAddr.city,
            address_state: fromAddr.stateCode,
            address_zip: fromAddr.zip,
            address_country: fromAddr.countryCode ?? "US",
          },
          front: input.artworkUrl,
          back: input.backArtworkUrl ?? input.artworkUrl,
        },
      );
      if (!res.ok) throwProviderHttpError("Lob", res.status);
      lastJson = res.json;
      dispatchedIds.push(typeof res.json["id"] === "string" ? res.json["id"] : `lob:${itemIdem}`);
    }
    const ref = dispatchedIds[0] ?? `lob:${idempotencyKey}`;
    return {
      externalRef: ref,
      data:
        dispatchedIds.length > 1
          ? { ...lastJson, postcardIds: dispatchedIds, dispatchedCount: dispatchedIds.length }
          : lastJson,
    };
  },
};

const QR_LINKS_DEF: AdapterDefinition<QrLinksInput> = {
  id: "qr_links",
  label: "Batch QR & Short Links (Dub.co)",
  tier: 3,
  providers: [
    {
      id: "dub",
      label: "Dub.co",
      requiredEnv: ["DUB_API_KEY"],
      endpoint: "https://api.dub.co/links",
    },
  ],
  estimateCostCents: () => 5,
  validateInput: (input) => {
    if (!input.destinationUrl || !isValidHttpsUrl(input.destinationUrl)) {
      return "QR link requires a valid http(s) destinationUrl.";
    }
    return null;
  },
  buildDryRunPayload: (providerId, input, amountCents) => ({
    provider: providerId,
    method: input.linkId ? "PATCH" : "POST",
    linkId: input.linkId ?? null,
    shortLink: `https://${input.domain ?? "go.ntwrk.party"}/${input.slug ?? input.qrBatchCode}`,
    destinationUrl: input.destinationUrl,
    qrBatchCode: input.qrBatchCode,
    estimatedCents: amountCents,
  }),
  async dispatchLive(provider, input, _amountCents, idempotencyKey, env, fetchFn) {
    const workspaceId = env["DUB_WORKSPACE_ID"];
    const baseUrl = input.linkId
      ? `${provider.endpoint}/${encodeURIComponent(input.linkId)}`
      : provider.endpoint;
    const url = workspaceId
      ? `${baseUrl}?workspaceId=${encodeURIComponent(workspaceId)}`
      : baseUrl;
    const method = input.linkId ? "PATCH" : "POST";
    const res = await requestJson(
      fetchFn,
      method,
      url,
      {
        authorization: `Bearer ${mockOrEnvKey(env, "DUB_API_KEY", provider.endpoint, "mock-dub-key")}`,
        "idempotency-key": idempotencyKey,
      },
      {
        url: input.destinationUrl,
        ...(input.domain ? { domain: input.domain } : {}),
        ...(input.linkId
          ? {}
          : { key: input.slug ?? input.qrBatchCode, externalId: input.externalId ?? idempotencyKey }),
        ...(input.tagIds && input.tagIds.length > 0 ? { tagIds: input.tagIds } : {}),
        ...(input.tags && input.tags.length > 0 ? { tagNames: input.tags } : {}),
      },
    );
    if (!res.ok) throwProviderHttpError("Dub.co", res.status);
    const id = res.json["id"];
    const shortLink = typeof res.json["shortLink"] === "string" ? res.json["shortLink"] : "";
    const shortUrl = URL.parse(shortLink);
    if (
      typeof id !== "string" || !id.trim() || !shortUrl || shortUrl.username || shortUrl.password ||
      (shortUrl.protocol !== "https:" &&
       !(isLoopbackHttpUrl(provider.endpoint) && isLoopbackHttpUrl(shortLink)))
    ) {
      throw new Error("Dub.co link outcome is unknown. Check the link in Dub before retrying.");
    }
    return { externalRef: shortLink, data: res.json };
  },
};

const EVENTS_DEF: AdapterDefinition<EventsInput> = {
  id: "events",
  label: "Event Pages & RSVP Lists (Luma Plus)",
  tier: 3,
  providers: [
    {
      id: "luma",
      label: "Luma Plus",
      requiredEnv: ["LUMA_API_KEY"],
      endpoint: LUMA_CREATE_EVENT_URL,
    },
  ],
  estimateCostCents: () => 250,
  validateInput: (input) => {
    if (!input.name?.trim()) return "Event name is required.";
    if (!input.startIso || !input.endIso) return "Event startIso and endIso are required.";
    if (typeof input.city !== "string" || !getCityPack(input.city)) return "Luma requires a registered event city.";
    return null;
  },
  buildDryRunPayload: (providerId, input, amountCents) => ({
    provider: providerId,
    name: input.name,
    city: input.city,
    venueName: input.venueName,
    startIso: input.startIso,
    estimatedCents: amountCents,
  }),
  async dispatchLive(provider, input, _amountCents, idempotencyKey, env, fetchFn) {
    const city = requireCityPack(input.city);
    const res = await requestJson(
      fetchFn,
      "POST",
      provider.endpoint,
      {
        "x-luma-api-key": mockOrEnvKey(env, "LUMA_API_KEY", provider.endpoint, "mock-luma-key"),
        "idempotency-key": idempotencyKey,
      },
      buildLumaEventPayload({
        name: input.name,
        startIso: input.startIso,
        endIso: input.endIso,
        timezone: city.timezone,
        description: input.description,
        location: { type: "lookup", query: `${input.venueName}, ${city.label}` },
        capacity: input.capacity,
        visibility: input.visibility,
      }),
    );
    if (!res.ok) throwProviderHttpError("Luma", res.status);
    const event = parseLumaCreatedEvent(res.json);
    if (!event) throw new Error(`${LUMA_CREATE_OUTCOME_UNKNOWN}. Check the calendar before retrying.`);
    return { externalRef: event.id, data: res.json };
  },
};

const MEDIA_VIDEO_DEF: AdapterDefinition<MediaVideoInput> = {
  id: "media_video",
  label: "Voice & Short-Form Video (ElevenLabs / Hedra / Kling / Runway / HeyGen)",
  tier: 3,
  providers: [
    {
      id: "elevenlabs",
      label: "ElevenLabs",
      requiredEnv: ["ELEVENLABS_API_KEY"],
      endpoint: "https://api.elevenlabs.io/v1/text-to-speech",
    },
    {
      id: "hedra",
      label: "Hedra",
      requiredEnv: ["HEDRA_API_KEY"],
      endpoint: "https://api.hedra.com/web-app/public/generations",
    },
    {
      id: "kling",
      label: "Kling",
      requiredEnv: ["KLING_API_KEY"],
      endpoint: "https://api.klingai.com/v1/videos/text2video",
    },
    {
      id: "runway",
      label: "Runway",
      requiredEnv: ["RUNWAY_API_KEY"],
      endpoint: "https://api.dev.runwayml.com/v1/image_to_video",
    },
    {
      id: "heygen",
      label: "HeyGen",
      requiredEnv: ["HEYGEN_API_KEY"],
      endpoint: "https://api.heygen.com/v2/video/generate",
    },
  ],
  estimateCostCents: (input) => {
    const secs = Math.max(5, Math.round(input.durationSec));
    if (input.kind === "voiceover") return Math.max(10, secs * 2);
    if (input.kind === "avatar_video") return Math.max(150, secs * 12);
    return Math.max(200, secs * 15);
  },
  validateInput: (input) => {
    if (!input.promptOrScript?.trim()) return "Media generation requires promptOrScript.";
    if (!Number.isFinite(input.durationSec) || input.durationSec <= 0 || input.durationSec > 180) {
      return "Media durationSec must be between 1 and 180 seconds.";
    }
    return null;
  },
  buildDryRunPayload: (providerId, input, amountCents) => ({
    provider: providerId,
    kind: input.kind,
    durationSec: input.durationSec,
    aspectRatio: input.aspectRatio ?? "9:16",
    estimatedCents: amountCents,
  }),
  async dispatchLive(provider, input, _amountCents, idempotencyKey, env, fetchFn, runtime) {
    if (provider.id === "elevenlabs") {
      const voiceId = encodeURIComponent(
        input.voiceId ?? env["ELEVENLABS_VOICE_ID"] ?? "21m00Tcm4TlvDq8ikWAM",
      );
      const res = await fetchFn(`${provider.endpoint}/${voiceId}`, {
        method: "POST",
        headers: {
          "xi-api-key": env["ELEVENLABS_API_KEY"] ?? "",
          accept: "audio/mpeg",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          text: input.promptOrScript,
          model_id: input.modelName ?? "eleven_multilingual_v2",
        }),
        redirect: "error",
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      if (!res.ok) throwProviderHttpError("ElevenLabs", res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      return {
        externalRef: `elevenlabs:${idempotencyKey}`,
        data: {
          audioBytes: buf.byteLength,
          audioBase64: buf.toString("base64"),
          mimeType: "audio/mpeg",
          voiceId,
        },
      };
    }

    if (provider.id === "hedra") {
      const startKeyframeId = input.startKeyframeId?.trim() || env["HEDRA_DEFAULT_KEYFRAME_ID"]?.trim();
      const audioId = input.audioId?.trim() || env["HEDRA_DEFAULT_AUDIO_ID"]?.trim();
      const res = await requestJson(
        fetchFn,
        "POST",
        provider.endpoint,
        {
          "x-api-key": env["HEDRA_API_KEY"] ?? "",
          "idempotency-key": idempotencyKey,
        },
        {
          type: "video",
          ai_model_id: input.modelName ?? env["HEDRA_MODEL_ID"] ?? "d1dd37a3-e39a-4854-a298-6510289f9cf2",
          ...(startKeyframeId ? { start_keyframe_id: startKeyframeId } : {}),
          ...(audioId ? { audio_id: audioId } : {}),
          generated_video_inputs: {
            text_prompt: input.promptOrScript,
            aspect_ratio: input.aspectRatio ?? "9:16",
            duration_ms: Math.round(input.durationSec * 1000),
          },
        },
      );
      if (!res.ok) throwProviderHttpError("Hedra", res.status);
      const ref =
        typeof res.json["id"] === "string"
          ? res.json["id"]
          : `hedra:${idempotencyKey}`;
      return { externalRef: ref, data: res.json };
    }

    if (provider.id === "runway") {
      const promptImage =
        input.promptImage?.trim() ||
        env["RUNWAY_DEFAULT_PROMPT_IMAGE"]?.trim() ||
        (isLoopbackHttpUrl(provider.endpoint) ? "https://ntwrk.party/assets/video-keyframe.png" : "");
      if (!promptImage) {
        throw new PreSettlementPaidDispatchError(
          "Runway image_to_video requires promptImage (or RUNWAY_DEFAULT_PROMPT_IMAGE).",
        );
      }
      const res = await requestJson(
        fetchFn,
        "POST",
        provider.endpoint,
        {
          authorization: `Bearer ${env["RUNWAY_API_KEY"] ?? env["RUNWAYML_API_SECRET"] ?? ""}`,
          "x-runway-version": "2024-11-06",
          "idempotency-key": idempotencyKey,
        },
        {
          model: input.modelName ?? "gen4_turbo",
          promptImage,
          promptText: input.promptOrScript,
          duration: input.durationSec > 5 ? 10 : 5,
          ratio: input.aspectRatio === "16:9" ? "1280:720" : "720:1280",
        },
      );
      if (!res.ok) throwProviderHttpError("Runway", res.status);
      const ref =
        typeof res.json["id"] === "string" ? res.json["id"] : `runway:${idempotencyKey}`;
      return { externalRef: ref, data: res.json };
    }

    if (provider.id === "heygen") {
      const avatarId = input.avatarId?.trim() || env["HEYGEN_AVATAR_ID"]?.trim() || "Angela-inblackskirt-20220820";
      const voiceId = input.voiceId?.trim() || env["HEYGEN_VOICE_ID"]?.trim() || "1bd001e7e50f421d891986aad5158bc8";
      const res = await requestJson(
        fetchFn,
        "POST",
        provider.endpoint,
        {
          "x-api-key": env["HEYGEN_API_KEY"] ?? "",
          "idempotency-key": idempotencyKey,
        },
        {
          video_inputs: [
            {
              character: {
                type: "avatar",
                avatar_id: avatarId,
                avatar_style: "normal",
              },
              voice: {
                type: "text",
                input_text: input.promptOrScript,
                voice_id: voiceId,
              },
            },
          ],
          dimension:
            input.aspectRatio === "16:9"
              ? { width: 1280, height: 720 }
              : { width: 720, height: 1280 },
        },
      );
      if (!res.ok) throwProviderHttpError("HeyGen", res.status);
      const dataObj =
        res.json["data"] && typeof res.json["data"] === "object"
          ? (res.json["data"] as Record<string, unknown>)
          : res.json;
      const ref =
        typeof dataObj["video_id"] === "string"
          ? dataObj["video_id"]
          : typeof res.json["video_id"] === "string"
            ? res.json["video_id"]
            : `heygen:${idempotencyKey}`;
      return { externalRef: ref, data: res.json };
    }

    const klingAccessKey = env["KLING_ACCESS_KEY"]?.trim() ?? "";
    const klingSecretKey = env["KLING_SECRET_KEY"]?.trim() ?? "";
    const klingToken =
      klingAccessKey && klingSecretKey
        ? signKlingJwt(klingAccessKey, klingSecretKey, runtime?.clock?.now() ?? 0)
        : env["KLING_API_KEY"]?.trim() ?? "";
    const res = await requestJson(
      fetchFn,
      "POST",
      provider.endpoint,
      {
        authorization: `Bearer ${klingToken}`,
        "idempotency-key": idempotencyKey,
      },
      {
        model_name: input.modelName ?? env["KLING_MODEL_NAME"] ?? "kling-v2-6",
        prompt: input.promptOrScript,
        duration: input.durationSec > 5 ? "10" : "5",
        aspect_ratio: input.aspectRatio ?? "9:16",
      },
    );
    if (!res.ok) throwProviderHttpError("Kling", res.status);
    const dataObj =
      res.json["data"] && typeof res.json["data"] === "object"
        ? (res.json["data"] as Record<string, unknown>)
        : res.json;
    const ref =
      typeof dataObj["task_id"] === "string"
        ? dataObj["task_id"]
        : typeof res.json["task_id"] === "string"
          ? res.json["task_id"]
          : `kling:${idempotencyKey}`;
    return { externalRef: ref, data: res.json };
  },
};

const PAYOUTS_DEF: AdapterDefinition<PayoutInput> = {
  id: "payouts",
  label: "Fiat Worker & Creator Payouts (Stripe Connect / Tremendous)",
  tier: 4,
  providers: [
    {
      id: "stripe_connect",
      label: "Stripe Connect",
      requiredEnv: ["STRIPE_SECRET_KEY"],
      endpoint: "https://api.stripe.com/v1/transfers",
    },
    {
      id: "tremendous",
      label: "Tremendous",
      requiredEnv: ["TREMENDOUS_API_KEY"],
      endpoint: "https://api.tremendous.com/api/v2/orders",
    },
  ],
  estimateCostCents: (input) => Math.max(0, Math.round(input.amountCents)),
  explicitChargeCents: (input) => input.amountCents,
  requiredProviderId: (input) => input.rail,
  validateInput: (input) => {
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
      return "Payout amountCents must be a positive safe integer.";
    }
    if (input.rail === "stripe_connect" && !input.recipientId?.trim()) {
      return "Stripe Connect payout requires recipientId (connected account id).";
    }
    if (input.rail === "tremendous" && (!input.recipientEmail || !input.recipientEmail.includes("@"))) {
      return "Tremendous payout requires a valid recipientEmail.";
    }
    return null;
  },
  buildDryRunPayload: (providerId, input, amountCents) => ({
    provider: providerId,
    rail: input.rail,
    recipientId: input.recipientId,
    recipientName: input.recipientName,
    amountCents,
    memo: input.memo,
    currency: "usd",
  }),
  async dispatchLive(provider, input, authorizedAmountCents, idempotencyKey, env, fetchFn, runtime) {
    if (provider.id === "stripe_connect") {
      const form = new URLSearchParams({
        amount: String(authorizedAmountCents),
        currency: "usd",
        destination: input.recipientId,
        description: input.memo,
        "metadata[idempotencyKey]": idempotencyKey,
      });
      if (runtime?.campaignId) {
        form.set("metadata[campaignId]", runtime.campaignId);
      }
      if (runtime?.taskId) {
        form.set("metadata[taskId]", runtime.taskId);
      }
      const res = await fetchFn(provider.endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${mockOrEnvKey(env, "STRIPE_SECRET_KEY", provider.endpoint, "sk_test_mock")}`,
          "idempotency-key": idempotencyKey,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      const json = await parseJsonSafe(res);
      if (!res.ok) throwProviderHttpError("Stripe Connect", res.status);
      const ref = typeof json["id"] === "string" ? json["id"].trim() : "";
      if (!ref) throw new Error("Stripe Connect payout receipt is missing a transfer ID.");
      return { externalRef: ref, data: json };
    }

    const fundingSourceId =
      input.fundingSourceId?.trim() ||
      env["TREMENDOUS_FUNDING_SOURCE_ID"]?.trim() ||
      "BALANCE";
    const campaignId = env["TREMENDOUS_CAMPAIGN_ID"]?.trim();
    const products =
      input.products && input.products.length > 0
        ? input.products
        : DEFAULT_TREMENDOUS_PRODUCTS;
    const tremendousKey = mockOrEnvKey(env, "TREMENDOUS_API_KEY", provider.endpoint, "mock-tremendous-key");
    const isSandbox =
      !isLoopbackHttpUrl(provider.endpoint) &&
      (env["TREMENDOUS_ENV"]?.trim().toLowerCase() === "sandbox" ||
        tremendousKey.trim().startsWith("TEST_"));
    const tremendousEndpoint = isSandbox
      ? provider.endpoint.replace("https://api.tremendous.com", "https://testflight.tremendous.com")
      : provider.endpoint;
    const res = await requestJson(
      fetchFn,
      "POST",
      tremendousEndpoint,
      {
        authorization: `Bearer ${tremendousKey}`,
        "idempotency-key": idempotencyKey,
      },
      {
        external_id: idempotencyKey,
        payment: {
          funding_source_id: fundingSourceId,
        },
        reward: {
          value: {
            denomination: Number((authorizedAmountCents / 100).toFixed(2)),
            currency_code: "USD",
          },
          ...(campaignId && (!input.products || input.products.length === 0)
            ? { campaign_id: campaignId }
            : { products }),
          recipient: {
            name: input.recipientName,
            email: input.recipientEmail,
          },
          delivery: { method: "EMAIL" },
        },
      },
    );
    if (!res.ok) throwProviderHttpError("Tremendous", res.status);
    const orderObj =
      res.json["order"] && typeof res.json["order"] === "object"
        ? (res.json["order"] as Record<string, unknown>)
        : res.json;
    const ref = typeof orderObj["id"] === "string" ? orderObj["id"].trim() : "";
    if (!ref) throw new Error("Tremendous payout receipt is missing an order ID.");
    return { externalRef: ref, data: res.json };
  },
};

const ENRICHMENT_DEF: AdapterDefinition<ApolloEnrichmentInput> = {
  id: "enrichment",
  label: "Apollo.io B2B Contact Enrichment (Work Email Only)",
  tier: 3,
  providers: [
    {
      id: "apollo",
      label: "Apollo.io",
      requiredEnv: ["APOLLO_API_KEY"],
      endpoint: "https://api.apollo.io/api/v1/people/match",
    },
  ],
  estimateCostCents: (input) => {
    const credits = Math.max(1, Math.min(10, Math.round(input.creditsRequested ?? 1)));
    return credits * DEFAULT_APOLLO_CENTS_PER_CREDIT;
  },
  explicitChargeCents: (input) => {
    const credits = Math.max(1, Math.min(10, Math.round(input.creditsRequested ?? 1)));
    return credits * DEFAULT_APOLLO_CENTS_PER_CREDIT;
  },
  validateInput: (input) => {
    const hasLookup = Boolean(
      input.apolloPersonId?.trim() ||
        input.linkedinUrl?.trim() ||
        input.email?.trim() ||
        (input.firstName?.trim() && (input.lastName?.trim() || input.organizationName?.trim() || input.domain?.trim())),
    );
    if (!hasLookup) {
      return "Apollo enrichment requires apolloPersonId, linkedinUrl, email, or firstName + lastName/organizationName/domain.";
    }
    if (input.linkedinUrl && !isValidHttpsUrl(input.linkedinUrl)) {
      return "Apollo enrichment linkedinUrl must be a valid HTTP(S) URL.";
    }
    return null;
  },
  buildDryRunPayload: (providerId, input, amountCents) => ({
    provider: providerId,
    operation: "people_match",
    apolloPersonId: input.apolloPersonId ?? null,
    linkedinUrl: input.linkedinUrl ?? null,
    domain: input.domain ?? null,
    reveal_personal_emails: false,
    reveal_phone_number: false,
    amountCents,
  }),
  async dispatchLive(provider, input, _authorizedAmountCents, idempotencyKey, env, fetchFn) {
    const res = await requestJson(
      fetchFn,
      "POST",
      provider.endpoint,
      {
        "x-api-key": env["APOLLO_API_KEY"]?.trim() || (resolveMockBaseUrl(env) ? "mock-apollo-key" : ""),
        "cache-control": "no-cache",
      },
      {
        id: input.apolloPersonId,
        first_name: input.firstName,
        last_name: input.lastName,
        organization_name: input.organizationName,
        domain: input.domain,
        linkedin_url: input.linkedinUrl,
        email: input.email,
        reveal_personal_emails: false,
        reveal_phone_number: false,
        run_waterfall_email: false,
        run_waterfall_phone: false,
      },
    );
    if (!res.ok) throwProviderHttpError("Apollo", res.status);
    const person =
      res.json["person"] && typeof res.json["person"] === "object"
        ? (res.json["person"] as Record<string, unknown>)
        : null;
    const ref =
      typeof person?.["id"] === "string"
        ? `apollo:${person["id"]}`
        : `apollo:${idempotencyKey}`;
    return { externalRef: ref, data: res.json };
  },
};

/**
 * Unified Tier-3/4 Credit-Card Plug-and-Play Paid Adapter Registry.
 * Safe at $0 by default: every execute() call checks `canAuthorizeSpend(...)`,
 * binds charges strictly to `context.spend.amountCents`, and never makes live
 * paid network requests unless provider credentials AND `MARKETING_LIVE_BILLING === "1"` are set.
 */
export class PaidAdapterRegistry {
  private readonly env: Record<string, string | undefined>;
  private readonly gmailLocal?: GmailLocalAdapter;
  private readonly adapters: {
    [K in PaidAdapterId]: PaidAdapter<PaidAdapterInputMap[K], Record<string, unknown>>;
  };

  constructor(opts?: PaidAdapterRegistryOptions) {
    const env = opts?.env ?? process.env;
    const fetchFn = opts?.fetchFn ?? fetch;
    const clock = opts?.clock ?? createDefaultClock();
    this.env = env;
    this.gmailLocal =
      opts?.gmailLocal ??
      (isGmailMailbox(env["MARKETING_GMAIL_ACCOUNT"]?.trim())
        ? new GmailLocalAdapter({ env, clock, compliance: opts?.compliance })
        : undefined);

    const inFlightSpendByCampaign = new Map<string, number>();
    const runtime = {
      env,
      fetchFn,
      clock,
      store: opts?.store,
      onSpendAuthorized: opts?.onSpendAuthorized,
      endpointOverrides: opts?.endpointOverrides,
      compliance: opts?.compliance,
      gmailLocal: this.gmailLocal,
      blooioOutbound: opts?.blooioOutbound,
      payoutTransportWired: opts?.payoutTransportWired,
      inFlightSpendByCampaign,
    };
    this.adapters = {
      email: buildAdapter(EMAIL_DEF, runtime),
      sms_voice: buildAdapter(SMS_VOICE_DEF, runtime),
      rentahuman: buildAdapter(RENTAHUMAN_DEF, runtime),
      print_fliers: buildAdapter(PRINT_FLIERS_DEF, runtime),
      qr_links: buildAdapter(QR_LINKS_DEF, runtime),
      events: buildAdapter(EVENTS_DEF, runtime),
      media_video: buildAdapter(MEDIA_VIDEO_DEF, runtime),
      payouts: buildAdapter(PAYOUTS_DEF, runtime),
      enrichment: buildAdapter(ENRICHMENT_DEF, runtime),
    };
  }

  isLiveBillingEnabled(): boolean {
    return this.env["MARKETING_LIVE_BILLING"] === "1";
  }

  getGmailLocal(): GmailLocalAdapter | undefined {
    return this.gmailLocal;
  }

  get<K extends PaidAdapterId>(
    id: K,
  ): PaidAdapter<PaidAdapterInputMap[K], Record<string, unknown>> {
    return this.adapters[id];
  }

  listIds(): PaidAdapterId[] {
    return Object.keys(this.adapters) as PaidAdapterId[];
  }

  listStatus(): AdapterStatus[] {
    return this.listIds().map((id) => this.adapters[id].getStatus(this.env));
  }

  estimateCostCents<K extends PaidAdapterId>(
    id: K,
    input: PaidAdapterInputMap[K],
  ): number {
    return this.adapters[id].estimateCostCents(input);
  }

  dryRun<K extends PaidAdapterId>(
    id: K,
    input: PaidAdapterInputMap[K],
    idempotencyKey: string,
    preferredProvider?: string,
  ): Promise<AdapterReceipt<Record<string, unknown>>> {
    return this.adapters[id].dryRun(
      input,
      idempotencyKey,
      this.env,
      preferredProvider,
    );
  }

  execute<K extends PaidAdapterId>(
    id: K,
    input: PaidAdapterInputMap[K],
    context: AdapterExecuteContext,
  ): Promise<AdapterReceipt<Record<string, unknown>>> {
    return this.adapters[id].execute(input, context);
  }
}

export function createPaidAdapterRegistry(
  opts?: PaidAdapterRegistryOptions,
): PaidAdapterRegistry {
  return new PaidAdapterRegistry(opts);
}
