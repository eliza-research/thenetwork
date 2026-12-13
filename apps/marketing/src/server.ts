import { createHash, createHmac, createPublicKey, createVerify, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  startMockServices,
  type MockServicesServer,
} from "../../../packages/mock-services/src/index.ts";
import { installTwinFetch } from "../../../packages/mock-services/src/twin-fetch.ts";
import {
  SIGNATURE_HEADER as BLOOIO_SIGNATURE_HEADER,
  verifyBlooioSignature,
} from "../../../packages/blooio/src/blooio/webhook.ts";
import { RealClock } from "../../../packages/core/src/clock.ts";
import { adultParticipantAge, videoPublicationConfirmed } from "../../../packages/core/src/generated/marketingPolicy.ts";
import { setLeakLabelKey } from "../../../packages/core/src/guard.ts";
import { singleEmailMailbox } from "../../../packages/core/src/replies.ts";
import { serveHttp, type HttpServer } from "../../../packages/core/src/runtime/http.ts";
import { checkBackendHealth } from "../../../packages/core/src/vibe/backendHealthShell.js";
import type {
  AnalyticsFilter,
  AttributionModel,
  SliceDimension,
  SliceGranularity,
  SliceMetric,
} from "../../../packages/core/src/analytics/types.ts";
import type {
  TrajectoryApp,
  TrajectoryKind,
  TrajectoryStatus,
} from "../../../packages/core/src/trajectory/types.ts";
import {
  AdAdapterRegistry,
  normalizeAdPlatform,
} from "./adapters/ads.ts";
import {
  createApolloEnrichmentAdapter,
  type ApolloEnrichmentAdapter,
} from "./adapters/apollo.ts";
import {
  createPaidAdapterRegistry,
  releaseSpendReservation,
  spendAuthFromCampaign,
  type PaidAdapterRegistry,
} from "./adapters/paid.ts";
import {
  createLiveFiatPayoutTransport,
  type FiatPayoutTransport,
  type VerifiedFiatDestinations,
} from "./fiat-payout.ts";
import {
  SocialAdapterRegistry,
  type SocialPlatform,
} from "./adapters/social.ts";
import {
  AgentLifecycleManager,
  DEFAULT_DAILY_COST_CAP_MICROS,
  DEFAULT_DAILY_TOKEN_CAP,
  type ApiProviderRunner,
} from "./agent-lifecycle.ts";
import {
  MarketingAnalyticsRuntime,
  toCityLocalDayHour, mapAttributionToFunnelStage,
} from "./analytics-bridge.ts";
import {
  detectSybilCluster,
  verifyPhoneLineTypeViaTwilio,
  type SybilClaimNode,
} from "./antifraud.ts";
import {
  applyAttributionToBandit,
  computeBanditAllocations,
  resolveBanditArmForChannel,
  toAllocatorBanditArm,
} from "./bandit.ts";
import {
  BdPipelineEngine,
  buildBdVenuePitch,
  buildBringAFriendQrBatchPlan,
  dispatchBdEmail,
  dispatchDueBdAudits,
  prepareBdKitShipment,
  syncVenueClosuresFromBridge,
} from "./bd-engine.ts";
import {
  normalizeCityCode,
} from "./cities.ts";
import {
  seedCityLaunch,
  type CitySeedResult,
} from "./city-launch-engine.ts";
import {
  evaluateCityStageReadiness,
  getCityPack,
  listCityPacks,
  requireCityPack,
  UnknownCityError,
  type CityStageReadinessResult,
} from "./city-registry.ts";
import {
  isDeployedEnvironment,
  isLoopbackHttpUrl,
  MarketingComplianceRuntime,
  resolveMockBaseUrl,
} from "./compliance-runtime.ts";
import {
  DEFAULT_MARKETING_HOST,
  DEFAULT_MARKETING_PORT,
  detectUnderageText,
  marketingLeakAllowlist,
  matchSocialObjection,
  renderSocialPlaybookReply,
  type SocialPlaybookChannel,
} from "./constants.ts";
import {
  buildCityAmbassadorOnboardingPacket,
  buildNetworkExchangeOpsTask,
  buildPeonInternalOpsPosting,
  buildWorkerToMemberIntakeCandidate,
  CrowdsourcingEngine,
} from "./crowdsourcing.ts";
import {
  MarketingAutopilotDaemon,
} from "./daemon.ts";
import {
  listDesireLanes,
  UnknownDesireLaneError,
  type DesireLaneId,
} from "./desire-lanes.ts";
import {
  DeviceBridge,
  toDeviceNode,
  type DeviceActionContext,
  type DeviceExecutionResult,
} from "./devices/bridge.ts";
import {
  buildWeeklyCityDropDigest,
  convertDiscoveredLeadToEntityInput,
  discoverCityLeads,
  type DiscoverySource,
} from "./discovery.ts";
import {
  MarketingGameSession,
} from "./game-session.ts";
import {
  classifyInboundMessage,
  type InboundChannel,
} from "./inbound-classifier.ts";
import {
  createIntakeBridge,
  promoteAndDeliverCandidate,
  scoreLumaRsvpCandidate,
  type IntakeBridge,
} from "./intake-bridge.ts";
import {
  computeDemandSteeringWeights,
  createNetworkCoreBridge,
  fetchAnonymizedSourcingDemand,
  MockNetworkCoreBridge,
  postDogfoodExchangeTask,
  postDogfoodPeonRole,
  recordContactOptOut,
  recordHumanOptOut,
  registerHostedEventInCore,
  syncVerifiedBdVenueToCore,
  type CoreBridgeHttpResult,
  type NetworkCoreBridge,
} from "./network-bridge.ts";
import {
  NYC_ACTIVATION_CORRIDORS,
  NYC_LAUNCH_CAMPAIGN,
  NYC_LOCAL_PRINTERS,
  NYC_MONTH1_BUDGET_TRACKS,
  NYC_MONTH1_WEEKLY_ROLLOUT,
  SELF_SERVICE_PLATFORMS,
  VETTED_NYC_AGENCIES,
} from "./nyc-seed.ts";
import {
  assertNotCraigslistOutbound,
  buildPlatformDraft,
  CANONICAL_OUTREACH_PLATFORMS,
  dispatchPlatformTouch,
  evaluatePlatformHealth,
  evaluateReportRisk,
  EXTENDED_OUTREACH_PLATFORMS,
  getPlatformPlaybook,
  type OutreachPlaybookPlatform,
} from "./platform-playbooks.ts";
import {
  canonicalContactHashes,
  canonicalHandleValues,
  createMarketingLeakGuard,
  evaluateLlmBudget,
  isBareNoRefusalText,
  isGlobalOptOutText,
  isOutreachRefusalText,
  keyedContactHash,
  normalizeE164Phone,
  normalizeLinkedinSlug,
  PolicyViolationError,
  supplyDemandKFloor,
} from "./policy.ts";
import {
  runMarketingSim,
} from "./sim.ts";
import {
  SlopCashBridge,
  SlopCashDisabledError,
} from "./slop-cash-bridge.ts";
import {
  MarketingEventHub,
  type MarketingEventType,
} from "./sse.ts";
import {
  computeMarketingPhoneHash,
  MemoryMarketingStore,
  PgMarketingStore,
  type BanditArmBatchUpdate,
  type MarketingStore,
} from "./store.ts";
import type {
  AntiFraudClaim,
  BanditArm,
  BdDealStage,
  BrandAppId,
  BudgetEntryType,
  Campaign,
  Clock,
  DeviceNode,
  HumanPartner,
  IntakeCandidateStatus,
  MarketingAgent,
  MarketingTask,
  OutreachChannel,
  OutreachMessage,
  OutreachStatus,
  PersonaId,
  PhoneLineType,
  ProofSubmission,
  QrBatch,
  VideoAssetStage,
  VipProspect,
} from "./types.ts";
import {
  buildMarketingAssets,
  type PrecompressedMarketingAsset,
} from "./ui/index.ts";
import {
  HttpValidationError,
  parseAdConversion,
  parseAdsLaunch,
  parseAgentPatch,
  parseAgentProvider,
  parseAgentTick,
  parseAnalyticsSlice,
  parseAntiFraudEvaluate,
  parseAntiFraudScanSybil,
  parseApolloEnrich,
  parseApolloSearch,
  parseAutopilotDaemonToggle,
  parseAutopilotTick,
  parseBanditRebalance,
  parseBdAcceptance,
  parseBdCallback,
  parseBdContract,
  parseBdSend,
  parseBdShipKit,
  parseBdStage,
  parseBdUpdate,
  parseBudgetSpend,
  parseCanonicalPlatform,
  parseCityPackPatch,
  parseCityParam,
  parseContactSuppression,
  parseCreateAdCampaign,
  parseCreateAgent,
  parseCreateAntiFraud,
  parseCreateAttribution,
  parseCreateBdDeal,
  parseCreateBounty,
  parseCreateCampaign,
  parseCreateChannel,
  parseCreateDevice,
  parseCreateHuman,
  parseCreateLumaEvent,
  parseCreateOutreach,
  parseCreateQrBatch,
  parseCreateTask,
  parseCreateVideoAsset,
  parseCreateVipProspect,
  parseDeviceAction,
  parseDiscoveryConvert,
  parseDiscoveryRequest,
  parseDtmfPin,
  parseGmailDraftOrSend,
  parseGmailPoll,
  parseHiringPacket,
  parseHumanBan,
  parseHumanScreen,
  parseHumanStop,
  parseIntakePromote,
  parseIntakeScore,
  parseOutreachDispatch,
  parseOutreachGmailAction,
  parsePaginationQuery,
  parsePlatformInteract,
  parsePlaybookDraft,
  parsePlaybookLint,
  parsePrintFliers,
  parseProofReview,
  parseResolveDeviceTakeover,
  parseRiskDialUpdate,
  parseSeedCity,
  parseSimCommand,
  parseSimRequest,
  parseSlopCashHookRequest,
  parseSubmitProof,
  parseTaskPay,
  parseUpdateAntiFraud,
  parseW9Review,
  parseUpdateBanditArm,
  parseUpdateCampaign,
  parseUpdateQrBatch,
  parseUpdateTask,
  parseUpdateVideo,
  parseUpdateVip,
  parseUpsertBanditArm,
  validatePublicHttpsUrl,
  parseVideoLint,
  parseVideoMetrics,
  parseVideoStage,
  parseVipFollowUp,
  parseVipInvite,
  parseVipPipelineRun,
  parseVipSend,
  readJsonBody,
} from "./validation.ts";
import {
  applyVideoRetentionToBandit,
  canTransitionVideoStage,
  computeStoredWeeklyVideoPacing,
  evaluateStoredVideoRetention,
  lintVideoScript,
  PERSONA_VIDEO_BIBLES,
  storedVideoToScriptManifest,
  type VideoScriptManifest,
} from "./video-factory.ts";
import {
  classifyVipArchetype,
  dispatchVipInvite,
  gateVipOutreach,
  inferSourceAuthority,
  isWeakOrFallbackProofOfWorkHook,
  prepareVipFollowUp,
  recordVipOutreachTouch,
  resolveVipLastSentAtIso,
  scoreVipProspect,
  transitionVipStatus,
  VipDiscoveryEngine,
} from "./vip-engine.ts";

import {
  canReconcileGmailPollMessage,
  createPlaywrightGmailDriver,
  GmailComposeNotStarted,
  GmailLocalAdapter,
  type GmailLocalStatus,
  isBareNoReply,
  isGmailMailbox,
  openGmailDraft,
} from "./adapters/gmail-draft.ts";
import { openLocalChromePage } from "./adapters/chrome-settings.ts";

export interface MarketingServerOptions {
  store: MarketingStore;
  clock?: Clock;
  port?: number;
  hostname?: string;
  token?: string;
  bridge?: NetworkCoreBridge;
  deviceBridge?: DeviceBridge;
  paidAdapters?: PaidAdapterRegistry;
  fiatPayoutTransport?: FiatPayoutTransport;
  socialAdapters?: SocialAdapterRegistry;
  adAdapters?: AdAdapterRegistry;
  compliance?: MarketingComplianceRuntime;
  discoveryFetch?: typeof fetch;
  apiRunner?: ApiProviderRunner;
  openGmailDraft?: typeof openGmailDraft;
  gmailAdapter?: GmailLocalAdapter;
  gmailSetup?: {
    status: (probeBrowser: boolean) => Promise<GmailLocalStatus>;
    openChromeSettings: () => Promise<void>;
    openGmailAccount: () => Promise<void>;
  };
  env?: NodeJS.ProcessEnv;
  emulate?: boolean;
  mockBaseUrl?: string;
  daemonIntervalMs?: number;
  apiRateLimitPerMin?: number;
  apiRateLimitBurst?: number;
  slopCashConfigEnabled?: boolean;
}

export type NycSeedResult = CitySeedResult;

export async function seedNycLaunch(
  store: MarketingStore,
  env?: Record<string, string | undefined>,
): Promise<NycSeedResult> {
  return seedCityLaunch(store, "nyc", { env });
}

export function createEmulatedFiatDestinations(): VerifiedFiatDestinations {
  return ({ workerId, rail }) => ({
    workerId,
    version: "emulated-v1",
    rail,
    realm: "sandbox",
    providerAccount: rail === "fiat_stripe" ? `acct_emulated_${workerId}` : `trm_emulated_${workerId}`,
    fundingRef: rail === "fiat_stripe" ? "ba_emulated_default" : "fund_emulated_default",
    destinationRef: rail === "fiat_stripe" ? `acct_dest_${workerId}` : `${workerId}@emulated.local`,
  });
}

export function createEmulatedFiatPayoutTransport(
  mockBaseUrl: string,
  fetchFn: typeof fetch = fetch,
): FiatPayoutTransport {
  const url = URL.parse(mockBaseUrl);
  if (!url || !isLoopbackHttpUrl(url.href) || url.username || url.password || url.search || url.hash) {
    throw new Error("Emulated payouts require a loopback URL without credentials, query, or fragment.");
  }
  const base = url.origin + url.pathname.replace(/\/+$/, "");
  return createLiveFiatPayoutTransport({
    env: {
      MARKETING_ENV: "dev",
      STRIPE_SECRET_KEY: "sk_test_emulated",
      TREMENDOUS_API_KEY: "mock-tremendous-key",
    },
    stripeBaseUrl: `${base}/ops/stripe`,
    tremendousBaseUrl: `${base}/ops/tremendous`,
    fetchFn,
  });
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const clean = (s: string) => s.trim().replace(/^W\//, "");
  const target = clean(etag);
  return ifNoneMatch.split(",").some((part) => {
    const trimmed = part.trim();
    return trimmed === "*" || clean(trimmed) === target;
  });
}

function servePrecompressedAsset(request: Request, asset: PrecompressedMarketingAsset): Response {
  const headers: Record<string, string> = {
    "Content-Type": asset.contentType,
    "Cache-Control": asset.cacheControl,
    ETag: asset.etag,
    Vary: "Accept-Encoding",
    "X-Content-Type-Options": "nosniff",
  };
  if (etagMatches(request.headers.get("if-none-match"), asset.etag)) {
    return new Response(null, { status: 304, headers });
  }
  const acceptEncoding = request.headers.get("accept-encoding") ?? "";
  if (/\bgzip\b/i.test(acceptEncoding)) {
    return new Response(new Uint8Array(asset.gzipped), {
      status: 200,
      headers: { ...headers, "Content-Encoding": "gzip" },
    });
  }
  return new Response(new Uint8Array(asset.raw), { status: 200, headers });
}

function parseAnalyticsFilter(searchParams: URLSearchParams): AnalyticsFilter {
  const rawApp = searchParams.get("appId")?.trim();
  const appId =
    rawApp === "slop" || rawApp === "peon" || rawApp === "friends" || rawApp === "ntwrk" || rawApp === "all"
      ? rawApp
      : undefined;
  const city = searchParams.get("city")?.trim().toLowerCase() || undefined;
  const desireLane = searchParams.get("desireLane")?.trim() || undefined;
  const channel = searchParams.get("channel")?.trim() || undefined;
  const campaignId = searchParams.get("campaignId")?.trim() || undefined;
  const fromRaw = searchParams.get("fromMs");
  const toRaw = searchParams.get("toMs");
  const fromMs = fromRaw !== null && Number.isFinite(Number(fromRaw)) ? Number(fromRaw) : undefined;
  const toMs = toRaw !== null && Number.isFinite(Number(toRaw)) ? Number(toRaw) : undefined;
  return { appId, city, desireLane, channel, campaignId, fromMs, toMs };
}

const MAX_PUBLIC_BODY_BYTES = 65_536;
const MAX_BEACON_BATCH_SIZE = 100;
const VALID_BRAND_APPS = new Set<BrandAppId>(["slop", "peon", "friends", "ntwrk"]);
const BEACON_KINDS = {
  page_view: "site_visit",
  site_visit: "site_visit",
  cta_triggered: "cta_triggered",
  cta_click: "cta_triggered",
  cta_copy_prompt: "cta_triggered",
  cta_open_sms: "cta_triggered",
  cta_open_join: "cta_triggered",
  agent_handoff: "cta_triggered",
  oauth_start: "cta_triggered",
  join_started: "signup_started",
  signup_started: "signup_started",
  signup_verified: "signup_verified_adult",
  signup_verified_adult: "signup_verified_adult",
  join_completed: "signup_verified_adult",
  first_proposal_received: "first_proposal_received",
  first_match_accepted: "first_match_accepted",
  irl_meeting_confirmed: "irl_meeting_confirmed",
  second_meetup_retained: "second_meetup_retained",
  qr_scan: "qr_scan",
  link_click: "link_click",
} as const;
const SERVER_VERIFIED_BEACON_EVENTS = new Set([
  "first_proposal_received",
  "signup_verified_adult",
  "first_match_accepted",
  "irl_meeting_confirmed",
  "second_meetup_retained",
]);

function escapeCsvCell(value: unknown): string {
  const raw =
    value === null || value === undefined
      ? ""
      : typeof value === "string" || typeof value === "number" || typeof value === "boolean" || typeof value === "bigint"
        ? String(value)
        : JSON.stringify(value);
  const safe = /^(?:\s*[=+\-@]|[\t\r])/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function rowsToCsv(rows: readonly Record<string, unknown>[]): string {
  if (rows.length === 0) return "";
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const header = columns.map(escapeCsvCell).join(",");
  const lines = rows.map((row) => columns.map((col) => escapeCsvCell(row[col])).join(","));
  return `${header}\n${lines.join("\n")}\n`;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function parseBrandAppId(raw: unknown, fallback: BrandAppId): BrandAppId {
  if (typeof raw === "string" && VALID_BRAND_APPS.has(raw as BrandAppId)) {
    return raw as BrandAppId;
  }
  return fallback;
}

const FORBIDDEN_WEBHOOK_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseSafeWebhookJson(rawText: string): unknown {
  try {
    return JSON.parse(rawText, (key, value: unknown) =>
      FORBIDDEN_WEBHOOK_KEYS.has(key) ? undefined : value,
    );
  } catch {
    throw new HttpValidationError(400, "INVALID_JSON", "Invalid JSON payload.");
  }
}

function redactSensitiveText(value: unknown, secretPin: string): unknown {
  if (typeof value === "string") {
    return secretPin ? value.split(secretPin).join("[REDACTED]") : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveText(item, secretPin));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (lower === "twiml" || lower === "body" || lower === "pin" || lower === "pinhash" || lower === "expectedpin") {
        continue;
      }
      out[k] = redactSensitiveText(v, secretPin);
    }
    return out;
  }
  return value;
}

function redactVoiceCallReceipt<T extends Record<string, unknown>>(
  receipt: T,
  secretPin: string,
): T {
  return redactSensitiveText(receipt, secretPin) as T;
}

export function formatMarketingStartupBanner(
  url: string,
  token: string,
  dbMode: "postgres" | "in-memory",
  env: Record<string, string | undefined> = process.env,
): string {
  if (isDeployedEnvironment(env)) {
    return `Marketing Command Center (${dbMode}): ${url} (bearer token redacted in deployed env)`;
  }
  return `Marketing Command Center (${dbMode}): ${url}/#token=${token}`;
}

async function readBoundedText(request: Request, maxBytes = MAX_PUBLIC_BODY_BYTES): Promise<string> {
  const headerLen = request.headers.get("content-length");
  if (headerLen !== null) {
    const declared = Number(headerLen);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpValidationError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${maxBytes} bytes.`);
    }
  }
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new HttpValidationError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${maxBytes} bytes.`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(combined);
  }
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new HttpValidationError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${maxBytes} bytes.`);
  }
  return new TextDecoder().decode(buf);
}

function verifyWebhookHmac(
  rawBody: string,
  headerValue: string | null,
  secret: string | undefined,
  failClosedWithoutSecret: boolean,
): boolean {
  const cleanSecret = secret?.trim();
  if (!cleanSecret) return !failClosedWithoutSecret;
  if (cleanSecret.includes("BEGIN PUBLIC KEY")) return false;
  if (!headerValue?.trim()) return false;
  const expectedHex = createHmac("sha256", cleanSecret).update(rawBody, "utf8").digest("hex");
  const expectedB64 = createHmac("sha256", cleanSecret).update(rawBody, "utf8").digest("base64");
  const candidates = headerValue
    .split(/[\s,]+/)
    .map((part) => part.replace(/^(?:sha256=|v1,)/i, "").trim())
    .filter(Boolean);
  for (const candidate of candidates) {
    const candBuf = Buffer.from(candidate, "utf8");
    const hexBuf = Buffer.from(expectedHex, "utf8");
    const b64Buf = Buffer.from(expectedB64, "utf8");
    if (candBuf.length === hexBuf.length && timingSafeEqual(candBuf, hexBuf)) return true;
    if (candBuf.length === b64Buf.length && timingSafeEqual(candBuf, b64Buf)) return true;
  }
  return false;
}

function tryWrapSpkiPublicKeyPem(cleanSecret: string): string | null {
  if (cleanSecret.includes("BEGIN PUBLIC KEY")) return cleanSecret;
  const compact = cleanSecret.replace(/\s+/g, "");
  if (compact.length < 64 || !/^[A-Za-z0-9+/=]+$/.test(compact)) return null;
  const wrapped = compact.match(/.{1,64}/g)?.join("\n") ?? compact;
  const pem = `-----BEGIN PUBLIC KEY-----\n${wrapped}\n-----END PUBLIC KEY-----`;
  try {
    createPublicKey(pem);
    return pem;
  } catch {
    return null;
  }
}

function timingSafeStringMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

function verifyPostmarkWebhook(
  rawBody: string,
  headers: Headers,
  env: Record<string, string | undefined>,
  secret: string | undefined,
  failClosedWithoutSecret: boolean,
  nowMs: number,
): boolean {
  const basicUser = env.POSTMARK_WEBHOOK_BASIC_USER?.trim() ?? "";
  const basicPass = env.POSTMARK_WEBHOOK_BASIC_PASS?.trim() ?? "";
  const cleanSecret = secret?.trim() ?? "";
  if (!cleanSecret && !(basicUser && basicPass)) {
    return !failClosedWithoutSecret;
  }

  // 1. Official Postmark HTTP Basic Auth
  const authHeader = headers.get("authorization")?.trim() ?? "";
  if (/^basic\s+/i.test(authHeader)) {
    const encoded = authHeader.replace(/^basic\s+/i, "").trim();
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    if (basicUser && basicPass && timingSafeStringMatch(decoded, `${basicUser}:${basicPass}`)) {
      return true;
    }
    if (cleanSecret) {
      if (timingSafeStringMatch(decoded, cleanSecret)) return true;
      const colonIdx = decoded.indexOf(":");
      if (colonIdx >= 0) {
        const passPart = decoded.slice(colonIdx + 1);
        const userPart = decoded.slice(0, colonIdx);
        if (!cleanSecret.includes(":") && (timingSafeStringMatch(passPart, cleanSecret) || timingSafeStringMatch(userPart, cleanSecret))) {
          return true;
        }
      }
    }
    return false;
  }

  // 2. Official Postmark custom static webhook token header
  const tokenHeader =
    headers.get("x-postmark-webhook-token")?.trim() ??
    headers.get("x-webhook-token")?.trim() ??
    "";
  if (tokenHeader && cleanSecret) {
    return timingSafeStringMatch(tokenHeader, cleanSecret);
  }

  // 3. Backward-compatible HMAC verification (existing tests / custom proxies)
  if (cleanSecret) {
    return verifySvixOrHmacWebhook(rawBody, headers, cleanSecret, failClosedWithoutSecret, nowMs);
  }
  return false;
}

function verifyLumaWebhook(
  rawBody: string,
  headers: Headers,
  secret: string | undefined,
  failClosedWithoutSecret: boolean,
  nowMs: number,
): boolean {
  const cleanSecret = secret?.trim();
  if (!cleanSecret) return !failClosedWithoutSecret;
  const sigHeader =
    headers.get("webhook-signature")?.trim() ??
    headers.get("x-luma-signature")?.trim() ??
    headers.get("x-webhook-signature")?.trim() ??
    "";
  if (!sigHeader) return false;
  if (sigHeader.includes("t=") && sigHeader.includes("v1=")) {
    return verifyStripeWebhookSignature(rawBody, sigHeader, cleanSecret, failClosedWithoutSecret, nowMs);
  }
  const tsHeader = headers.get("webhook-timestamp")?.trim() ?? "";
  if (tsHeader && sigHeader.includes("v1=")) {
    return verifyStripeWebhookSignature(rawBody, `t=${tsHeader},${sigHeader}`, cleanSecret, failClosedWithoutSecret, nowMs);
  }
  return verifyWebhookHmac(rawBody, sigHeader, cleanSecret, failClosedWithoutSecret);
}

function verifySvixOrHmacWebhook(
  rawBody: string,
  headers: Headers,
  secret: string | undefined,
  failClosedWithoutSecret: boolean,
  nowMs: number,
): boolean {
  const cleanSecret = secret?.trim();
  if (!cleanSecret) return !failClosedWithoutSecret;
  const spkiPublicKeyPem = tryWrapSpkiPublicKeyPem(cleanSecret);
  const isSvixSecret = cleanSecret.startsWith("whsec_");

  if (spkiPublicKeyPem) {
    const sgTs = headers.get("x-twilio-email-event-webhook-timestamp")?.trim() ?? "";
    const sgSig = headers.get("x-twilio-email-event-webhook-signature")?.trim() ?? "";
    if (!sgTs || !sgSig) return false;
    const tsSec = Number.parseInt(sgTs, 10);
    if (!Number.isFinite(tsSec) || String(tsSec) !== sgTs) return false;
    if (failClosedWithoutSecret && Math.abs(Math.floor(nowMs / 1000) - tsSec) > 300) {
      return false;
    }
    try {
      const verifier = createVerify("sha256");
      verifier.update(`${sgTs}${rawBody}`, "utf8");
      verifier.end();
      return verifier.verify(spkiPublicKeyPem, sgSig, "base64");
    } catch {
      return false;
    }
  }
  const svixId = headers.get("svix-id")?.trim() ?? "";
  const svixTs = headers.get("svix-timestamp")?.trim() ?? "";
  const svixSig = headers.get("svix-signature")?.trim() ?? "";
  if (svixId && svixTs && svixSig) {
    const tsSec = Number.parseInt(svixTs, 10);
    if (!Number.isFinite(tsSec) || String(tsSec) !== svixTs) return false;
    if ((failClosedWithoutSecret || isSvixSecret) && Math.abs(Math.floor(nowMs / 1000) - tsSec) > 300) {
      return false;
    }
    const stripped = isSvixSecret ? cleanSecret.slice(6) : cleanSecret;
    const key =
      isSvixSecret && /^[A-Za-z0-9+/=]+$/.test(stripped)
        ? Buffer.from(stripped, "base64")
        : Buffer.from(stripped, "utf8");
    const expectedB64 = createHmac("sha256", key)
      .update(`${svixId}.${svixTs}.${rawBody}`, "utf8")
      .digest("base64");
    const expectedBuf = Buffer.from(expectedB64, "utf8");
    for (const token of svixSig.split(/\s+/)) {
      const trimmed = token.trim();
      if (!trimmed) continue;
      const commaIdx = trimmed.indexOf(",");
      if (commaIdx <= 0) continue;
      const version = trimmed.slice(0, commaIdx).toLowerCase();
      const candidate = trimmed.slice(commaIdx + 1).trim();
      if (version !== "v1" || !candidate) continue;
      const candBuf = Buffer.from(candidate, "utf8");
      if (candBuf.length === expectedBuf.length && timingSafeEqual(candBuf, expectedBuf)) {
        return true;
      }
    }
    return false;
  }
  if (isSvixSecret) {
    return false;
  }

  const sgTs = headers.get("x-twilio-email-event-webhook-timestamp")?.trim() ?? "";
  const sgSig = headers.get("x-twilio-email-event-webhook-signature")?.trim() ?? "";
  if (sgTs && sgSig) {
    const tsSec = Number.parseInt(sgTs, 10);
    if (!Number.isFinite(tsSec) || String(tsSec) !== sgTs) return false;
    if (failClosedWithoutSecret && Math.abs(Math.floor(nowMs / 1000) - tsSec) > 300) {
      return false;
    }
    const signedPayload = `${sgTs}${rawBody}`;
    const expectedB64 = createHmac("sha256", cleanSecret).update(signedPayload, "utf8").digest("base64");
    const expectedHex = createHmac("sha256", cleanSecret).update(signedPayload, "utf8").digest("hex");
    const candBuf = Buffer.from(sgSig, "utf8");
    const b64Buf = Buffer.from(expectedB64, "utf8");
    const hexBuf = Buffer.from(expectedHex, "utf8");
    if (candBuf.length === b64Buf.length && timingSafeEqual(candBuf, b64Buf)) return true;
    if (candBuf.length === hexBuf.length && timingSafeEqual(candBuf, hexBuf)) return true;
    return false;
  }

  const fallbackSig =
    headers.get("svix-signature") ??
    headers.get("x-webhook-signature") ??
    headers.get("x-postmark-signature");
  return verifyWebhookHmac(rawBody, fallbackSig, cleanSecret, failClosedWithoutSecret);
}

function verifyStripeWebhookSignature(
  rawBody: string,
  headerValue: string | null,
  secret: string | undefined,
  failClosedWithoutSecret: boolean,
  nowMs: number,
): boolean {
  const cleanSecret = secret?.trim();
  if (!cleanSecret) return !failClosedWithoutSecret;
  if (!headerValue?.trim()) return false;
  let timestampRaw = "";
  const v1Candidates: string[] = [];
  for (const part of headerValue.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim();
    if (key === "t" && val) timestampRaw = val;
    if (key === "v1" && val) v1Candidates.push(val);
  }
  if (!timestampRaw || v1Candidates.length === 0) return false;
  const tsSec = Number.parseInt(timestampRaw, 10);
  if (!Number.isFinite(tsSec) || String(tsSec) !== timestampRaw) return false;
  if (failClosedWithoutSecret && Math.abs(Math.floor(nowMs / 1000) - tsSec) > 300) {
    return false;
  }
  const expectedHex = createHmac("sha256", cleanSecret)
    .update(`${timestampRaw}.${rawBody}`, "utf8")
    .digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  for (const candidate of v1Candidates) {
    const candBuf = Buffer.from(candidate, "utf8");
    if (candBuf.length === expectedBuf.length && timingSafeEqual(candBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

function resolveTwilioSignatureUrl(
  requestUrl: string,
  url: URL,
  env: Record<string, string | undefined>,
  skipPublicRewrite = false,
): string {
  if (skipPublicRewrite && isLoopbackHttpUrl(requestUrl)) return requestUrl;
  const configuredBase =
    env.MARKETING_PUBLIC_BASE_URL?.trim() ||
    env.MARKETING_OPS_BASE_URL?.trim() ||
    "";
  if (!configuredBase) return requestUrl;
  const normalizedBase = configuredBase.replace(/\/+$/, "");
  try {
    const parsed = new URL(normalizedBase);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return requestUrl;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}${url.pathname}${url.search}`;
  } catch {
    return requestUrl;
  }
}

function verifyTwilioWebhookSignature(
  requestUrl: string,
  params: Record<string, string>,
  headerValue: string | null,
  authToken: string | undefined,
  failClosedWithoutSecret: boolean,
): boolean {
  const cleanSecret = authToken?.trim();
  if (!cleanSecret) return !failClosedWithoutSecret;
  const sig = headerValue?.trim() ?? "";
  if (!sig) return false;
  const sortedKeys = Object.keys(params).sort();
  let data = requestUrl;
  for (const key of sortedKeys) {
    data += key + (params[key] ?? "");
  }
  const expectedB64 = createHmac("sha1", cleanSecret).update(data, "utf8").digest("base64");
  const sigBuf = Buffer.from(sig, "utf8");
  const expectedBuf = Buffer.from(expectedB64, "utf8");
  return sigBuf.length === expectedBuf.length && timingSafeEqual(sigBuf, expectedBuf);
}

function verifyBlooioWebhook(
  rawBody: string,
  headers: Headers,
  secret: string | undefined,
  failClosedWithoutSecret: boolean,
  nowMs: number,
): boolean {
  const cleanSecret = secret?.trim();
  if (!cleanSecret) return !failClosedWithoutSecret;
  const blooioSig = headers.get(BLOOIO_SIGNATURE_HEADER)?.trim() ?? "";
  if (blooioSig && blooioSig.includes("t=") && blooioSig.includes("v1=")) {
    const tolerance = failClosedWithoutSecret ? 300 : 86_400 * 365;
    return verifyBlooioSignature(cleanSecret, blooioSig, rawBody, Math.floor(nowMs / 1000), tolerance).ok;
  }
  return verifyWebhookHmac(
    rawBody,
    blooioSig || headers.get("x-webhook-signature"),
    cleanSecret,
    failClosedWithoutSecret,
  );
}

function timingSafeBearerMatch(header: string | null, expectedToken: string): boolean {
  if (!header || !expectedToken) return false;
  const prefix = "Bearer ";
  if (!header.startsWith(prefix)) return false;
  const candidate = header.slice(prefix.length).trim();
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function operatorPostResponse(
  plan: ReturnType<typeof buildPeonInternalOpsPosting> | ReturnType<typeof buildNetworkExchangeOpsTask>,
  core: CoreBridgeHttpResult<unknown>,
): Response {
  const status = core.ok ? 201 : core.skipped ? 200 : core.status >= 400 ? core.status : 502;
  const blocked = core.error === "ops_city_cap_reached";
  return jsonResponse({
    ok: core.ok, skipped: Boolean(core.skipped), core,
    ...(status >= 400 ? { reason: core.error } : {}),
    ...(blocked ? { blocked, plan: { ...plan, allowed: false, reason: core.error } } : { plan }),
  }, status);
}

function mapErrorToResponse(err: unknown): Response {
  if (err instanceof SlopCashDisabledError) {
    return jsonResponse(
      { error: err.message, code: err.code, invariant: err.invariant },
      403,
    );
  }
  if (err instanceof PolicyViolationError) {
    return jsonResponse(
      { error: err.message, code: err.code, invariant: err.invariant },
      403,
    );
  }
  if (err instanceof HttpValidationError) {
    return jsonResponse({ error: err.message, code: err.code }, err.status);
  }
  if (err instanceof UnknownCityError) {
    return jsonResponse({ error: err.message, code: "UNKNOWN_CITY" }, 400);
  }
  if (err instanceof UnknownDesireLaneError) {
    return jsonResponse({ error: err.message, code: "UNKNOWN_DESIRE_LANE" }, 400);
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(message)) {
    return jsonResponse({ error: message }, 404);
  }
  return jsonResponse({ error: message }, 400);
}

function resolveBearerToken(optToken: string | undefined, envToken: string | undefined): string {
  const fromOpt = optToken?.trim();
  if (fromOpt && fromOpt.length > 0) return fromOpt;
  const fromEnv = envToken?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  return randomBytes(24).toString("hex");
}

function mapDaemonEventType(eventType: string): MarketingEventType {
  if (eventType.includes("bandit")) return "bandit";
  if (eventType.includes("lease")) return "device";
  if (eventType.includes("lockdown")) return "campaign";
  return "daemon";
}

function configuredDailyLlmLimit(value: string | undefined, fallback: number): number {
  const configured = Number(value);
  if (!Number.isFinite(configured) || configured === 0) return fallback;
  const limit = Math.max(1, Math.floor(configured));
  return Number.isSafeInteger(limit) ? limit : fallback;
}

export async function createMarketingServer(opts: MarketingServerOptions): Promise<{
  server: HttpServer;
  url: string;
  token: string;
  mockBaseUrl: string | null;
  daemon: MarketingAutopilotDaemon;
  eventHub: MarketingEventHub;
  bridge: NetworkCoreBridge;
  compliance: MarketingComplianceRuntime;
  analytics: MarketingAnalyticsRuntime;
  gameSession: MarketingGameSession;
  stop: () => Promise<void>;
}> {
  const baseEnv = opts.env ?? process.env;
  const clock = opts.clock ?? opts.store.clock ?? new RealClock();
  const emulateRequested = opts.emulate ?? baseEnv.MARKETING_EMULATE === "1";
  const emulateActive = Boolean(emulateRequested && !isDeployedEnvironment(baseEnv));
  let embeddedMock: MockServicesServer | null = null;
  let savedOriginalFetch: typeof fetch | null = null;
  let restoreTwinFetch: (() => void) | null = null;
  const cleanupSteps: Array<() => Promise<void> | void> = [];
  const runBootCleanup = async (): Promise<void> => {
    for (let i = cleanupSteps.length - 1; i >= 0; i -= 1) {
      await Promise.resolve(cleanupSteps[i]?.()).catch(() => undefined);
    }
    cleanupSteps.length = 0;
  };
  try {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const candidateSharedMockUrl =
    opts.mockBaseUrl?.trim() ||
    baseEnv.MOCK_SERVICES_URL?.trim() ||
    baseEnv.MARKETING_MOCK_BASE_URL?.trim() ||
    "";
  const sharedMockUrl =
    candidateSharedMockUrl && isLoopbackHttpUrl(candidateSharedMockUrl)
      ? candidateSharedMockUrl.replace(/\/+$/, "")
      : null;
  if (emulateActive) {
    let resolvedMockUrl = sharedMockUrl;
    if (!resolvedMockUrl) {
      embeddedMock = await startMockServices({
        hostname: "127.0.0.1",
        port: 0,
        seed: 11,
        startMs: clock.now(),
      });
      cleanupSteps.push(async () => {
        if (embeddedMock) {
          const mockToStop = embeddedMock;
          embeddedMock = null;
          await mockToStop.stop(true).catch(() => undefined);
        }
      });
      resolvedMockUrl = embeddedMock.url;
    }
    env.MARKETING_ENV = baseEnv.MARKETING_ENV?.trim() || "development";
    env.MARKETING_MOCK_BASE_URL = resolvedMockUrl;
    env.MOCK_SERVICES_URL = resolvedMockUrl;
    env.MARKETING_MOCK_LLM = "1";
    env.MARKETING_LIVE_SEND = baseEnv.MARKETING_LIVE_SEND ?? "1";
    env.MARKETING_GMAIL_ACCOUNT = baseEnv.MARKETING_GMAIL_ACCOUNT ?? "ops@ntwrk.local";
    env.MARKETING_GMAIL_BASE_URL = `${resolvedMockUrl}/gmail`;
    env.MARKETING_WDA_URL = `${resolvedMockUrl}/wda`;
    savedOriginalFetch = globalThis.fetch;
    const installed = installTwinFetch({
      mockBaseUrl: resolvedMockUrl,
      strict: true,
      baseFetch: savedOriginalFetch,
      env,
    });
    restoreTwinFetch = installed.restore;
    cleanupSteps.push(() => {
      if (restoreTwinFetch) {
        const restore = restoreTwinFetch;
        restoreTwinFetch = null;
        restore();
      }
      savedOriginalFetch = null;
    });
  } else if (sharedMockUrl && !isDeployedEnvironment(baseEnv)) {
    env.MARKETING_MOCK_BASE_URL = baseEnv.MARKETING_MOCK_BASE_URL?.trim() || sharedMockUrl;
    env.MOCK_SERVICES_URL = baseEnv.MOCK_SERVICES_URL?.trim() || sharedMockUrl;
  }
  const activeMockBase = embeddedMock?.url ?? resolveMockBaseUrl(env) ?? sharedMockUrl;
  const port = opts.port ?? Number(env.MARKETING_PORT || env.PORT || DEFAULT_MARKETING_PORT);
  const hostname = opts.hostname ?? DEFAULT_MARKETING_HOST;
  const token = resolveBearerToken(opts.token, env.MARKETING_TOKEN || env.MARKETING_API_TOKEN);
  const dailyTokenCap = configuredDailyLlmLimit(env.MARKETING_DAILY_TOKEN_CAP, DEFAULT_DAILY_TOKEN_CAP);
  const dailyCostCapMicros = configuredDailyLlmLimit(env.MARKETING_DAILY_COST_CAP_MICROS, DEFAULT_DAILY_COST_CAP_MICROS);
  const sender = env.MARKETING_GMAIL_ACCOUNT?.trim();
  const localBind = isLoopbackHttpUrl(`http://${hostname === "::1" ? "[::1]" : hostname}`);
  const gmailAccount = localBind && !isDeployedEnvironment(env) && isGmailMailbox(sender) ? sender : undefined;

  if (env.LEAK_LABEL_KEY && new TextEncoder().encode(env.LEAK_LABEL_KEY).length >= 32) {
    setLeakLabelKey(env.LEAK_LABEL_KEY);
  }

  const compliance =
    opts.compliance ?? new MarketingComplianceRuntime({ env, clock });
  await compliance.hydrateFromStore(opts.store).catch(() => undefined);

  const WEBHOOK_REPLAY_STATE_KEY = "webhooks:replay_dedupe";
  const WEBHOOK_REPLAY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const WEBHOOK_REPLAY_MAX_ENTRIES = 4_096;
  const webhookReplaySeen = new Map<string, number>();
  const hydratedReplays = await opts.store
    .getRuntimeState<Record<string, unknown>>(WEBHOOK_REPLAY_STATE_KEY)
    .catch(() => null);
  if (hydratedReplays && typeof hydratedReplays === "object") {
    const cutoff = clock.now() - WEBHOOK_REPLAY_TTL_MS;
    for (const [key, val] of Object.entries(hydratedReplays)) {
      if (typeof val === "number" && Number.isFinite(val) && val >= cutoff) {
        webhookReplaySeen.set(key, val);
      }
    }
  }
  const pruneWebhookReplays = (nowMs: number): void => {
    const cutoff = nowMs - WEBHOOK_REPLAY_TTL_MS;
    for (const [k, ts] of webhookReplaySeen) {
      if (ts < cutoff) webhookReplaySeen.delete(k);
    }
    while (webhookReplaySeen.size > WEBHOOK_REPLAY_MAX_ENTRIES) {
      const oldest = webhookReplaySeen.keys().next().value;
      if (oldest === undefined) break;
      webhookReplaySeen.delete(oldest);
    }
  };
  const isWebhookReplayed = (dedupeKey: string): boolean => {
    const prev = webhookReplaySeen.get(dedupeKey);
    if (prev === undefined) return false;
    if (clock.now() - prev > WEBHOOK_REPLAY_TTL_MS) {
      webhookReplaySeen.delete(dedupeKey);
      return false;
    }
    return true;
  };
  const markWebhookProcessed = async (dedupeKey: string): Promise<void> => {
    const nowMs = clock.now();
    webhookReplaySeen.set(dedupeKey, nowMs);
    pruneWebhookReplays(nowMs);
    await opts.store
      .setRuntimeState(WEBHOOK_REPLAY_STATE_KEY, Object.fromEntries(webhookReplaySeen))
      .catch(() => undefined);
  };
  const analytics = new MarketingAnalyticsRuntime({ store: opts.store, clock, env });
  cleanupSteps.push(() => analytics.shutdown().catch(() => undefined));
  await analytics.hydrateFromStore().catch(() => undefined);

  const bridgeSql = opts.store.getSql();
  const bridge: NetworkCoreBridge =
    opts.bridge ??
    (bridgeSql
      ? createNetworkCoreBridge({
          sql: bridgeSql,
          clock,
          env,
        })
      : activeMockBase && !isDeployedEnvironment(env)
        ? new MockNetworkCoreBridge({
            clock,
            env,
            mockBaseUrl: activeMockBase,
            fetchFn: savedOriginalFetch ?? fetch,
          })
        : createNetworkCoreBridge({
            sql: null,
            clock,
            env,
          }));
  const deviceBridge = opts.deviceBridge ?? new DeviceBridge({ clock, env });
  const gmailAdapter =
    opts.gmailAdapter ??
    new GmailLocalAdapter({
      env,
      clock,
      store: opts.store,
      runtimeState: opts.store,
      compliance,
      bridge,
      attachmentRoot: env.MARKETING_GMAIL_ATTACHMENTS_ROOT,
      requireAttachmentRoot: true,
    });
  await gmailAdapter.hydrateFromStore().catch(() => undefined);
  const gmailSetup = opts.gmailSetup ?? {
    status: (probeBrowser: boolean) => gmailAdapter.getStatus({ probeBrowser }),
    openChromeSettings: () => openLocalChromePage("settings"),
    openGmailAccount: () => openLocalChromePage("account"),
  };
  let gmailCheck: Promise<GmailLocalStatus> | undefined;
  const serverDeployedEnv = isDeployedEnvironment(env);
  const dtmfSecret =
    env.MARKETING_DTMF_SECRET?.trim() ||
    env.PLATFORM_HASH_KEY?.trim() ||
    createHmac("sha256", token).update("bd-dtmf-v1").digest("hex");
  const clickwrapSecret = (id: string, phone: string, hash: string) =>
    createHmac("sha256", dtmfSecret).update(JSON.stringify(["clickwrap", id, phone, hash])).digest("hex");
  const hasLiveFiatCredentials = Boolean(
    env.STRIPE_SECRET_KEY?.trim() || env.TREMENDOUS_API_KEY?.trim(),
  );
  const hasVerifiedFiatDestinations = Boolean(opts.store.hasVerifiedFiatDestinations?.());
  const effectiveFiatPayoutTransport =
    opts.fiatPayoutTransport ??
    (activeMockBase && !serverDeployedEnv && (emulateActive || opts.store.getSql() !== null || hasVerifiedFiatDestinations)
      ? createEmulatedFiatPayoutTransport(activeMockBase, savedOriginalFetch ?? fetch)
      : env.MARKETING_LIVE_BILLING === "1" && hasLiveFiatCredentials && hasVerifiedFiatDestinations
        ? createLiveFiatPayoutTransport({ env, fetchFn: savedOriginalFetch ?? fetch })
        : undefined);
  const paidAdapters =
    opts.paidAdapters ??
    createPaidAdapterRegistry({
      clock,
      env,
      store: opts.store,
      compliance,
      gmailLocal: serverDeployedEnv ? undefined : gmailAdapter,
      payoutTransportWired: Boolean(effectiveFiatPayoutTransport),
    });
  const buildEmailPaidAdapterBridge = (
    campaign: Campaign,
    idempotencyPrefix: string,
    forceDryRun?: boolean,
  ) => ({
    execute: async (
      _tool: "email",
      payload: Record<string, unknown>,
      execOpts?: Record<string, unknown>,
    ): Promise<{
      ok: boolean;
      mode?: string;
      externalRef?: string | null;
      data?: Record<string, unknown>;
      reason?: string;
      error?: string;
    }> => {
      const to = typeof payload.to === "string" ? payload.to : "";
      const subject = typeof payload.subject === "string" ? payload.subject : "";
      const text =
        typeof payload.text === "string"
          ? payload.text
          : typeof payload.body === "string"
            ? payload.body
            : "";
      const mode: "draft" | "send" = payload.mode === "draft" ? "draft" : "send";
      const emailInput = {
        to,
        subject,
        text,
        mode,
        isCold: payload.isCold === true,
        city: typeof payload.city === "string" ? payload.city : campaign.city,
        humanId: typeof payload.humanId === "string" ? payload.humanId : undefined,
        headers:
          payload.headers && typeof payload.headers === "object" && !Array.isArray(payload.headers)
            ? (payload.headers as Record<string, string>)
            : undefined,
      };
      const idempotencyKey =
        typeof payload.idempotencyKey === "string" && payload.idempotencyKey.trim()
          ? payload.idempotencyKey.trim()
          : `${idempotencyPrefix}:${clock.now()}`;
      const optDryRun = execOpts?.dryRun === true;
      const mockEmailActive = resolveMockBaseUrl(env) !== null;
      const shouldLive =
        !forceDryRun &&
        !optDryRun &&
        mode !== "draft" &&
        (mockEmailActive || (env.MARKETING_LIVE_SEND === "1" && paidAdapters.isLiveBillingEnabled()));
      const receipt = shouldLive
        ? await paidAdapters.execute("email", emailInput, {
            spend: spendAuthFromCampaign(campaign, 1, { tier: 3, useSlopCash: false, env }),
            idempotencyKey,
            campaignId: campaign.id,
          })
        : await paidAdapters.dryRun("email", emailInput, idempotencyKey);
      return {
        ok: receipt.ok,
        mode: receipt.mode,
        externalRef: receipt.externalRef,
        data: receipt.data ?? (receipt.externalRef ? { id: receipt.externalRef } : undefined),
        reason: receipt.reason,
        error: receipt.ok ? undefined : receipt.reason,
      };
    },
  });
  const buildBdKitPaidAdapterBridge = (
    campaign: Campaign,
    deal: { id: string; venueName: string; city: string },
  ) => ({
    execute: async (
      tool: "dub" | "rentahuman" | "email",
      payload: Record<string, unknown>,
      execOpts?: Record<string, unknown>,
    ): Promise<{
      ok: boolean;
      mode?: string;
      externalRef?: string | null;
      data?: Record<string, unknown>;
      reason?: string;
      error?: string;
    }> => {
      if (tool === "email") {
        return buildEmailPaidAdapterBridge(campaign, `bd:${deal.id}`).execute("email", payload, execOpts);
      }
      const idempotencyKey =
        typeof payload.idempotencyKey === "string" && payload.idempotencyKey.trim()
          ? payload.idempotencyKey.trim()
          : `bd-kit:${deal.id}:${tool}:${clock.now()}`;
      const optDryRun = execOpts?.dryRun === true;
      if (tool === "dub") {
        const qrInput = {
          destinationUrl:
            typeof payload.destinationUrl === "string"
              ? payload.destinationUrl
              : typeof payload.url === "string"
                ? payload.url
                : "",
          slug: typeof payload.key === "string" ? payload.key : undefined,
          qrBatchCode:
            typeof payload.batchCode === "string"
              ? payload.batchCode
              : typeof payload.key === "string"
                ? payload.key
                : deal.id,
          tags: Array.isArray(payload.tagNames)
            ? payload.tagNames.filter((t): t is string => typeof t === "string")
            : undefined,
        };
        const mockBdActive = resolveMockBaseUrl(env) !== null;
        const receipt =
          optDryRun || (!paidAdapters.isLiveBillingEnabled() && !mockBdActive)
            ? await paidAdapters.dryRun("qr_links", qrInput, idempotencyKey)
            : await paidAdapters.execute("qr_links", qrInput, {
                spend: spendAuthFromCampaign(campaign, 0, { tier: 3, useSlopCash: false, env }),
                idempotencyKey,
                campaignId: campaign.id,
                preferredProvider: "dub",
              });
        return {
          ok: receipt.ok,
          mode: receipt.mode,
          externalRef: receipt.externalRef,
          data: receipt.data ?? (receipt.externalRef ? { id: receipt.externalRef } : undefined),
          reason: receipt.reason,
          error: receipt.ok ? undefined : receipt.reason,
        };
      }
      const totalEscrowUsd =
        typeof payload.totalEscrowUsd === "number" && Number.isFinite(payload.totalEscrowUsd)
          ? payload.totalEscrowUsd
          : typeof payload.payoutUsd === "number" && Number.isFinite(payload.payoutUsd)
            ? payload.payoutUsd
            : 15;
      const budgetCents = Math.max(500, Math.round(totalEscrowUsd * 100));
      const rahInput = {
        city: typeof payload.city === "string" ? payload.city : deal.city,
        title: typeof payload.title === "string" ? payload.title : `Day-14 mystery audit for ${deal.venueName}`,
        brief: typeof payload.description === "string" ? payload.description : `Verify QR standee at ${deal.venueName}`,
        neighborhood: deal.city,
        shiftHours: 1,
        budgetCents,
        requiredProofs: Array.isArray(payload.requiredProofs)
          ? payload.requiredProofs.filter((p): p is string => typeof p === "string")
          : ["photo"],
      };
      const mockRahActive = resolveMockBaseUrl(env) !== null;
      const receipt =
        optDryRun || (!paidAdapters.isLiveBillingEnabled() && !mockRahActive)
          ? await paidAdapters.dryRun("rentahuman", rahInput, idempotencyKey)
          : await paidAdapters.execute("rentahuman", rahInput, {
              spend: spendAuthFromCampaign(campaign, budgetCents, { tier: 4, useSlopCash: false, env }),
              idempotencyKey,
              campaignId: campaign.id,
            });
      return {
        ok: receipt.ok,
        mode: receipt.mode,
        externalRef: receipt.externalRef,
        data: receipt.data ?? (receipt.externalRef ? { id: receipt.externalRef } : undefined),
        reason: receipt.reason,
        error: receipt.ok ? undefined : receipt.reason,
      };
    },
  });
  const socialAdapters =
    opts.socialAdapters ?? new SocialAdapterRegistry({ env, clock, compliance });
  const adAdapters =
    opts.adAdapters ?? new AdAdapterRegistry({ env, clock, compliance });
  const agentManager = new AgentLifecycleManager({
    store: opts.store,
    clock,
    env,
    bridge,
    trajectoryWriter: analytics.trajectoryWriter,
    apiRunner: opts.apiRunner,
    dryRun: opts.apiRunner ? false : undefined,
    dailyTokenCap,
    dailyCostCapMicros,
    onSafetyEvent: (kind) => analytics.recordSafetyEvent(kind),
  });
  const parsedGmailSlot = Number.parseInt(env.MARKETING_GMAIL_ACCOUNT_SLOT ?? "", 10);
  const gmailSlot =
    Number.isInteger(parsedGmailSlot) && parsedGmailSlot >= 0 && parsedGmailSlot <= 9
      ? parsedGmailSlot
      : undefined;
  const gmailBaseUrl = (
    env.MARKETING_GMAIL_BASE_URL?.trim() ||
    env.MARKETING_GMAIL_ORIGIN?.trim() ||
    (activeMockBase ? `${activeMockBase}/gmail` : "https://mail.google.com")
  ).replace(/\/+$/, "");
  const playwrightReviewDriver =
    !opts.openGmailDraft && env.MARKETING_GMAIL_DRIVER?.trim().toLowerCase() === "playwright_cdp"
      ? createPlaywrightGmailDriver({
          env,
          cdpUrl: env.MARKETING_GMAIL_CDP_URL?.trim() || undefined,
        })
      : undefined;
  const gmailDraftOpener: typeof openGmailDraft =
    opts.openGmailDraft ??
    (playwrightReviewDriver
      ? async (draft) => {
          const res = await playwrightReviewDriver.run({
            action: "draft",
            mode: "draft",
            baseUrl: gmailBaseUrl,
            account: draft.account,
            accountIndex: gmailSlot,
            to: draft.to,
            subject: draft.subject,
            text: draft.text,
          });
          if (res.status === "open_for_review") return;
          throw new GmailComposeNotStarted(
            res.reason ?? `Gmail draft could not be opened (${res.status}).`,
          );
        }
      : openGmailDraft);
  const crowdsourcing = new CrowdsourcingEngine({
    store: opts.store,
    clock,
    env,
    paidAdapters,
    fiatPayoutTransport: effectiveFiatPayoutTransport,
    socialAdapters,
    compliance,
    trajectoryWriter: analytics.trajectoryWriter,
    bridge,
    gmailLocal: serverDeployedEnv ? undefined : gmailAdapter,
    gmailReview: !serverDeployedEnv && gmailAccount ? { account: gmailAccount, open: gmailDraftOpener } : undefined,
  });
  const slopCashBridge = new SlopCashBridge({
    store: opts.store,
    clock,
    env,
    configEnabled: opts.slopCashConfigEnabled === true,
  });
  const bdEngine = new BdPipelineEngine({ clock, store: opts.store, env });
  const vipEngine = new VipDiscoveryEngine({ clock });
  const apolloAdapter: ApolloEnrichmentAdapter = createApolloEnrichmentAdapter({
    store: opts.store,
    bridge,
    clock,
    env,
  });
  const eventHub = new MarketingEventHub({ clock });
  const gameSession = new MarketingGameSession({
    clock,
    env,
    externalTrajectoryWriter: analytics.trajectoryWriter,
    sharedMockServer: embeddedMock ?? undefined,
    onFunnelEvent: (ev) => {
      analytics.ingestSimFunnelEvent(ev);
    },
    onUpdate: (state) => {
      eventHub.publish("sim", {
        scenarioId: state.scenarioId,
        simDay: state.snapshot.simDay,
        playing: state.snapshot.playing,
        score: state.snapshot.score,
        safetyViolations: state.snapshot.safetyViolations,
      });
    },
  });

  const webAssets = await buildMarketingAssets(!isDeployedEnvironment(env));

  let serving = true;

  const incrementBanditStopForCampaign = async (
    campaignIdOrCtx?:
      | string
      | null
      | {
          campaignId?: string | null;
          humanId?: string | null;
          contactHashes?: readonly (string | null | undefined)[];
          channel?: string | null;
        },
  ): Promise<string | null> => {
    const ctx =
      typeof campaignIdOrCtx === "string" || campaignIdOrCtx == null
        ? { campaignId: campaignIdOrCtx ?? null }
        : campaignIdOrCtx;
    let resolvedCampaignId = ctx.campaignId ?? null;
    let resolvedChannel = ctx.channel ?? null;
    let resolvedHumanId = ctx.humanId ?? null;

    if (!resolvedHumanId && ctx.contactHashes?.length) {
      for (const h of ctx.contactHashes) {
        if (!h) continue;
        const found = await opts.store.getHumanByHmac(h).catch(() => null);
        if (found) {
          resolvedHumanId = found.id;
          break;
        }
      }
    }

    if (resolvedHumanId) {
      const msgs = await opts.store
        .listOutreachMessages({ humanId: resolvedHumanId, limit: 25 })
        .catch(() => []);
      const latestOutbound = msgs.find((m) => m.direction !== "inbound") ?? msgs[0];
      if (latestOutbound) {
        if (!resolvedCampaignId) resolvedCampaignId = latestOutbound.campaignId;
        if (!resolvedChannel) resolvedChannel = latestOutbound.channel;
      }
    }

    const resolvedId =
      resolvedCampaignId ?? (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0]?.id;
    if (!resolvedId) return null;
    const [campaign, arms] = await Promise.all([
      opts.store.getCampaign(resolvedId).catch(() => null),
      opts.store.listBanditArms({ campaignId: resolvedId, limit: 100 }),
    ]);
    const matchedArm =
      resolveBanditArmForChannel(arms, {
        channel: resolvedChannel,
        desireLane: campaign?.desireLane ?? null,
        appId: campaign?.appId ?? null,
      }) ??
      arms.find((a) => a.status === "active") ??
      arms[0];
    if (matchedArm) {
      await opts.store
        .updateBanditArm(matchedArm.id, { stopEvents: matchedArm.stopEvents + 1 })
        .catch(() => undefined);
      return matchedArm.id;
    }
    return null;
  };

  const suppressContactCrossChannel = async (input: {
    contactHashes?: readonly string[];
    email?: string | null;
    phoneE164?: string | null;
    handle?: string | null;
    platform?: string | null;
    reason: string;
    sourceChannel: string;
    isMinor?: boolean;
    markStopped?: boolean;
  }): Promise<{
    suppressedHashes: string[];
    cancelledCount: number;
    linkedEmails: string[];
    linkedHumanIds: string[];
  }> => {
    const isMinor = Boolean(input.isMinor);
    const seedHashes = new Set<string>((input.contactHashes ?? []).filter(Boolean));
    const normEmail = input.email?.trim().toLowerCase() || null;
    const normPhone = input.phoneE164 ? normalizeE164Phone(input.phoneE164) : null;
    const rawHandle = input.handle?.trim() || null;
    const platform = input.platform?.trim().toLowerCase() || null;

    if (normEmail) {
      for (const h of canonicalContactHashes("email", normEmail, env)) seedHashes.add(h);
    }
    if (normPhone) {
      for (const h of canonicalContactHashes("phone", normPhone, env)) seedHashes.add(h);
      const legacy = env.PLATFORM_HASH_KEY
        ? computeMarketingPhoneHash(normPhone, env.PLATFORM_HASH_KEY)
        : null;
      if (legacy) seedHashes.add(legacy);
    }
    if (rawHandle) {
      for (const h of canonicalContactHashes("handle", rawHandle, env, platform)) seedHashes.add(h);
    }

    const linked = opts.store.resolveCrossChannelContact
      ? await opts.store.resolveCrossChannelContact({
          contactHashes: [...seedHashes],
          contactEmail: normEmail,
          handleHint: platform === "linkedin" ? normalizeLinkedinSlug(rawHandle) ?? rawHandle : rawHandle,
        })
      : {
          humanIds: [],
          contactHashes: [...seedHashes],
          emails: normEmail ? [normEmail] : [],
          platformPhoneHashes: [],
          vipIds: [],
          bdDealIds: [],
        };

    const allHashes = new Set<string>([...seedHashes, ...linked.contactHashes]);
    const allEmails = new Set<string>(linked.emails);
    if (normEmail) allEmails.add(normEmail);

    for (const em of allEmails) {
      for (const h of canonicalContactHashes("email", em, env)) allHashes.add(h);
      compliance.suppression.suppress({
        kind: "email",
        value: em,
        scope: "global",
        reason: input.reason,
        source: input.sourceChannel,
        isMinor,
      });
    }
    if (normPhone) {
      compliance.suppression.suppress({
        kind: "phone",
        value: normPhone,
        scope: "global",
        reason: input.reason,
        source: input.sourceChannel,
        isMinor,
      });
    }
    if (rawHandle) {
      for (const val of canonicalHandleValues(rawHandle, platform)) {
        compliance.suppression.suppress({
          kind: "handle",
          value: val,
          ...(platform ? { platform } : {}),
          scope: "global",
          reason: input.reason,
          source: input.sourceChannel,
          isMinor,
        });
      }
    }

    const suppressedHashes = [...allHashes];
    for (const hash of suppressedHashes) {
      await opts.store
        .recordContactSuppression({
          contactHash: hash,
          reason: input.reason,
          sourceChannel: input.sourceChannel,
          isMinor,
          ...(isMinor && normPhone ? { minorPhoneE164: normPhone } : {}),
        })
        .catch(() => undefined);
    }

    let cancelledCount = 0;
    const cancelTargets = allEmails.size > 0 ? [...allEmails] : [null];
    for (const em of cancelTargets) {
      cancelledCount += await opts.store
        .cancelPendingOutreachForContact({
          humanIds: linked.humanIds,
          contactHashes: suppressedHashes,
          contactEmail: em,
          reason: input.reason,
          markStopped: input.markStopped !== false,
        })
        .catch(() => 0);
    }

    for (const vipId of linked.vipIds) {
      await opts.store.updateVipProspect(vipId, { status: "declined" }).catch(() => undefined);
    }
    for (const dealId of linked.bdDealIds) {
      const deal = await opts.store.getBdDeal(dealId).catch(() => null);
      if (deal && deal.stage !== "live" && deal.stage !== "audited" && deal.stage !== "closed_lost") {
        await opts.store.updateBdDeal(dealId, { stage: "closed_lost" }).catch(() => undefined);
      }
    }

    if (typeof bridge.forwardPlatformStop === "function") {
      if (normPhone) {
        await bridge
          .forwardPlatformStop({
            phone: normPhone,
            reason: isMinor ? "marketing_minor_stop" : input.reason,
          })
          .catch(() => undefined);
      } else {
        for (const pph of linked.platformPhoneHashes) {
          await bridge
            .forwardPlatformStop({
              platformPhoneHash: pph,
              reason: isMinor ? "marketing_minor_stop" : input.reason,
            })
            .catch(() => undefined);
        }
      }
    }

    return {
      suppressedHashes,
      cancelledCount,
      linkedEmails: [...allEmails],
      linkedHumanIds: linked.humanIds,
    };
  };

  const reconcileInboundReply = async (input: {
    senderEmail?: string | null;
    senderHandle?: string | null;
    senderPhone?: string | null;
    channel?: string;
    text?: string | null;
    replyText?: string | null;
    city?: string;
    isReadyToJoin?: boolean;
    existing: OutreachMessage | null;
    fallbackCampaignId?: string;
    allVips?: VipProspect[];
    campaignById?: Map<string, Campaign>;
    answered?: boolean;
  }): Promise<{
    vipUpdated: number;
    bdUpdated: number;
    intakeCandidateId: string | null;
    attributedLink: string | null;
  }> => {
    const effectiveText = input.text ?? input.replyText ?? null;
    const normalizedEmail = input.senderEmail?.trim().toLowerCase() || "";
    const normalizedHandle = input.senderHandle?.trim().replace(/^@+/, "").toLowerCase() || "";
    const normalizedPhone = input.senderPhone ? normalizeE164Phone(input.senderPhone) : null;
    const contactHash = normalizedEmail
      ? (keyedContactHash("email", normalizedEmail, env) ?? normalizedEmail)
      : normalizedPhone
        ? (keyedContactHash("phone", normalizedPhone, env) ?? normalizedPhone)
        : normalizedHandle
          ? (keyedContactHash("handle", normalizedHandle, env) ?? normalizedHandle)
          : "";
    const campaignId = input.existing?.campaignId ?? input.fallbackCampaignId ?? null;
    if (contactHash) {
      await opts.store
        .recordContactTouchpoint({
          contactHash,
          campaignId,
          surface: "outreach",
          isCold: false,
          answered: input.answered ?? true,
        })
        .catch(() => undefined);
    }

    let vipUpdated = 0;
    if (normalizedEmail || normalizedHandle) {
      const vips = input.allVips ?? (await opts.store.listVipProspects({ status: "invited", limit: 500 }));
      for (const vip of vips) {
        const emailMatch = normalizedEmail && vip.contactEmail?.trim().toLowerCase() === normalizedEmail;
        const handleMatch =
          normalizedHandle &&
          (vip.sourceUrl?.toLowerCase().includes(normalizedHandle) ||
            vip.name.toLowerCase() === normalizedHandle);
        if (vip.status === "invited" && (emailMatch || handleMatch)) {
          await opts.store.updateVipProspect(vip.id, { status: "replied" }).catch(() => undefined);
          vipUpdated += 1;
        }
      }
    }

    let bdUpdated = 0;
    if (normalizedEmail) {
      const deals = await opts.store.listBdDeals({ stage: "pitched", limit: 500 }).catch(() => []);
      for (const deal of deals) {
        if (deal.stage === "pitched" && deal.contactEmail?.trim().toLowerCase() === normalizedEmail) {
          await opts.store.updateBdDeal(deal.id, { stage: "negotiating" }).catch(() => undefined);
          bdUpdated += 1;
        }
      }
    }

    let matchedHuman: HumanPartner | null = null;
    if (input.existing?.humanId) {
      matchedHuman = await opts.store.getHuman(input.existing.humanId).catch(() => null);
    } else if (normalizedEmail || normalizedHandle) {
      const humans = await opts.store.listHumans({ limit: 500 }).catch(() => []);
      matchedHuman =
        humans.find(
          (h) =>
            (normalizedEmail && h.contactEmail?.trim().toLowerCase() === normalizedEmail) ||
            (normalizedHandle && h.displayLabel.trim().toLowerCase() === normalizedHandle),
        ) ?? null;
    }

    if (matchedHuman && matchedHuman.role === "applicant" && effectiveText?.trim()) {
      await crowdsourcing
        .screenAndAssignApplicant({
          humanId: matchedHuman.id,
          replyText: effectiveText.trim(),
          statedAge: matchedHuman.lowestAge ?? null,
          city: matchedHuman.city,
          filterToken: `SCREEN-${matchedHuman.city.toUpperCase()}`,
        })
        .catch(() => undefined);
    }

    const camp = campaignId
      ? (input.campaignById?.get(campaignId) ?? (await opts.store.getCampaign(campaignId).catch(() => null)))
      : null;
    const resolvedAppId: BrandAppId = camp && camp.appId !== "all" ? camp.appId : "ntwrk";
    const resolvedCity = camp?.city ?? matchedHuman?.city ?? input.city ?? "nyc";

    let intakeCandidateId: string | null = null;
    if ((input.answered ?? true) && contactHash) {
      const sourcePlatform = (input.channel ?? input.existing?.channel ?? "email").toLowerCase();
      const contactIdentifier =
        normalizedEmail || normalizedPhone || normalizedHandle || contactHash;
      const identifierKind: "email" | "phone" | "handle" = normalizedEmail
        ? "email"
        : normalizedPhone
          ? "phone"
          : "handle";
      const scored = await intakeBridge
        .scoreAndRecordCandidate({
          campaignId,
          targetAppId: resolvedAppId,
          city: resolvedCity,
          sourcePlatform,
          contactIdentifier,
          identifierKind,
          statedAge: matchedHuman?.lowestAge ?? 28,
          replyOrBioText: effectiveText?.trim().slice(0, 240) || "Positive inbound reply",
          verifiedWorkEmail: Boolean(normalizedEmail),
          explicitPositiveSignal: true,
          persist: true,
        })
        .catch(() => null);
      intakeCandidateId = scored?.candidate?.id ?? null;
    }

    let attributedLink: string | null = null;
    if (input.isReadyToJoin && camp && (input.answered ?? true)) {
      const domain =
        resolvedAppId === "slop"
          ? "go.slop.date"
          : resolvedAppId === "peon"
            ? "go.peon.biz"
            : resolvedAppId === "friends"
              ? "go.friends.help"
              : "go.ntwrk.party";
      const slugSeed = createHash("sha256")
        .update(`${camp.id}:${contactHash}:${clock.now()}`)
        .digest("hex")
        .slice(0, 10);
      const destHost =
        resolvedAppId === "slop"
          ? "https://slop.date"
          : resolvedAppId === "peon"
            ? "https://peon.biz"
            : resolvedAppId === "friends"
              ? "https://friends.help"
              : "https://ntwrk.party";
      const dubReceipt = await paidAdapters
        .execute(
          "qr_links",
          {
            destinationUrl: `${destHost}/?utm_source=${encodeURIComponent(input.channel ?? "outreach")}&utm_campaign=${encodeURIComponent(camp.slug)}`,
            domain,
            slug: `${resolvedAppId}-${slugSeed}`,
            qrBatchCode: `inbound-${slugSeed}`,
            tags: [camp.slug],
          },
          {
            spend: spendAuthFromCampaign(camp, 1, { tier: 3, useSlopCash: false, env }),
            idempotencyKey: `inbound-dub:${camp.id}:${slugSeed}`,
            campaignId: camp.id,
            preferredProvider: "dub",
          },
        )
        .catch(() => null);
      if (dubReceipt?.ok) {
        const d = dubReceipt.data;
        attributedLink =
          (typeof d?.shortLink === "string" && d.shortLink) ||
          (typeof d?.short_link === "string" && d.short_link) ||
          `https://${domain}/${resolvedAppId}-${slugSeed}`;
        await opts.store
          .recordOperatorAudit({
            actor: "inbound_reconciler",
            action: "attributed_link_minted",
            targetType: "campaign",
            targetId: camp.id,
            detail: { channel: input.channel ?? input.existing?.channel ?? "email", attributedLink, intakeCandidateId },
          })
          .catch(() => undefined);
        eventHub.publish("outreach", {
          action: "attributed_link_minted",
          campaignId: camp.id,
          attributedLink,
          intakeCandidateId,
        });
      }
    }
    if (input.existing) {
      const attrEv = await opts.store
        .recordAttributionEvent({
          campaignId: input.existing.campaignId,
          appId: resolvedAppId,
          city: resolvedCity,
          eventKind: "outreach_replied",
          count: 1,
          metadata: {
            outreachMessageId: input.existing.id,
            channel: input.existing.channel,
            actorKey: input.existing.humanId,
            ...(intakeCandidateId ? { intakeCandidateId } : {}),
            ...(attributedLink ? { attributedLink } : {}),
          },
        })
        .catch(() => null);
      if (attrEv) {
        await applyAttributionToBandit(opts.store, attrEv, clock).catch(() => undefined);
      }
    }

    return { vipUpdated, bdUpdated, intakeCandidateId, attributedLink };
  };

  const processGmailPollEvents = async (pollOpts?: {
    query?: string;
    limit?: number;
    accountIndex?: number;
    campaignId?: string;
  }) => {
    const result = await gmailAdapter.pollInbox({
      query: pollOpts?.query,
      limit: pollOpts?.limit,
      accountIndex: pollOpts?.accountIndex,
      reconcile: false,
    });
    if (result.status === "needs_takeover") {
      eventHub.publish("compliance", {
        action: "gmail_needs_takeover",
        account: result.account,
        reason: result.reason ?? "gmail_takeover_required",
      });
    }
    if (result.ok && result.messages.length > 0) {
      const ownAccount = (gmailAccount ?? result.account ?? "").trim().toLowerCase();
      const [allVips, allCampaigns] = await Promise.all([
        opts.store.listVipProspects({ limit: 500 }),
        opts.store.listCampaigns({ limit: 200 }),
      ]);
      const campaignById = new Map(allCampaigns.map((c) => [c.id, c]));

      for (const msg of result.messages) {
        if (msg.kind === "ooo" || msg.kind === "soft_bounce") {
          await opts.store
            .recordOperatorAudit({
              actor: "gmail_poll",
              action: msg.kind === "ooo" ? "gmail_poll_ooo_ignored" : "gmail_poll_soft_bounce_logged",
              targetType: "outreach",
              targetId: msg.matchedOutreachId ?? msg.threadId,
              detail: { kind: msg.kind },
            })
            .catch(() => undefined);
          continue;
        }
        if (!canReconcileGmailPollMessage(msg)) continue;
        const senderEmail = (msg.bouncedRecipient || msg.fromEmail || "").trim().toLowerCase();
        if (!senderEmail || !senderEmail.includes("@")) continue;
        if (ownAccount && senderEmail === ownAccount && msg.kind !== "bounce") {
          continue;
        }
        const existing = msg.matchedOutreachId
          ? await opts.store.getOutreachMessage(msg.matchedOutreachId)
          : null;
        const emailHash = keyedContactHash("email", senderEmail, env) ?? senderEmail;

        if (
          msg.kind === "stop" ||
          msg.kind === "soft_decline" ||
          msg.kind === "underage" ||
          msg.kind === "bounce"
        ) {
          const reason =
            msg.kind === "underage"
              ? "gmail_poll_underage"
              : msg.kind === "bounce"
                ? "gmail_poll_bounce"
                : msg.kind === "soft_decline"
                  ? "gmail_poll_soft_decline"
                  : "gmail_poll_stop";
          if (msg.kind === "bounce" && msg.isTracked) {
            compliance.recordHttpOutcome("paid:email:gmail_local", { ok: false, status: 550, hardBounce: true });
          } else if (msg.kind === "stop") {
            compliance.recordHttpOutcome("paid:email:gmail_local", { ok: true, stopped: true });
          }
          if (msg.kind === "underage") {
            analytics.recordSafetyViolation("teen_violation");
          }
          await suppressContactCrossChannel({
            contactHashes: [emailHash],
            email: senderEmail,
            reason,
            sourceChannel: "gmail_local",
            isMinor: msg.kind === "underage",
            markStopped: msg.kind !== "bounce",
          });
          if (msg.kind === "soft_decline") {
            for (const vip of allVips) {
              if (vip.contactEmail?.trim().toLowerCase() === senderEmail && vip.status === "invited") {
                await opts.store.updateVipProspect(vip.id, { status: "declined" }).catch(() => undefined);
              }
            }
          }
          if (msg.kind === "stop") {
            await incrementBanditStopForCampaign({
              campaignId: existing?.campaignId ?? pollOpts?.campaignId ?? null,
              channel: existing?.channel ?? "email",
              contactHashes: [emailHash, senderEmail],
            });
          }
        }
        if (msg.kind === "objection") {
          const rendered = renderSocialPlaybookReply("operator", "linkedin", msg.snippet);
          await opts.store
            .recordOperatorAudit({
              actor: "gmail_poll",
              action: "gmail_objection_reply_prepared",
              targetType: "outreach",
              targetId: existing?.id ?? msg.threadId,
              detail: {
                objectionKey: msg.objectionKey ?? rendered.objection,
                disclosedAi: rendered.disclosedAi,
                includesLink: rendered.includesLink,
              },
            })
            .catch(() => undefined);
          continue;
        }
        if (msg.kind === "reply" || msg.kind === "bounce") {
          if (existing && (existing.status === "sent" || existing.status === "delivered")) {
            const nextStatus = msg.kind === "bounce" ? "bounced" : "replied";
            await opts.store.updateOutreachStatus(existing.id, nextStatus, existing.externalRef);
          }
          if (msg.kind === "reply") {
            await reconcileInboundReply({
              senderEmail,
              existing,
              fallbackCampaignId: pollOpts?.campaignId,
              allVips,
              campaignById,
              answered: !isBareNoReply(msg.snippet),
              text: msg.snippet,
              isReadyToJoin: msg.isReadyToJoin,
            });
          }
        }
      }
      await compliance.persistState(opts.store).catch(() => undefined);
      analytics.invalidateCache();
      eventHub.publish("outreach", {
        action: "gmail_poll",
        scanned: result.scanned,
        replies: result.replies,
        bounces: result.bounces,
        stops: result.stops,
        minors: result.minors,
      });
    }
    return result;
  };

  const daemon = new MarketingAutopilotDaemon({
    store: opts.store,
    clock,
    env,
    bridge,
    intervalMs: opts.daemonIntervalMs ?? 60_000,
    runCampaignTick: async (campaign) => {
      await agentManager.runAutopilotTick(campaign.id);
      if (campaign.riskDial !== "lockdown") {
        await crowdsourcing.dispatchPendingOutreach(campaign.id).catch(() => undefined);
      }
    },
    onFollowUpDue: async (item) => {
      const campaign = await opts.store.getCampaign(item.campaignId).catch(() => null);
      const canAutoSend = Boolean(
        campaign &&
          campaign.status === "active" &&
          campaign.riskDial !== "lockdown" &&
          (resolveMockBaseUrl(env) !== null || env.MARKETING_LIVE_SEND === "1"),
      );
      if (item.kind === "vip") {
        const prospect = await opts.store.getVipProspect(item.entityId).catch(() => null);
        if (prospect && prospect.status === "invited") {
          const lastSentAtIso = await resolveVipLastSentAtIso(opts.store, prospect, env);
          const prepared = prepareVipFollowUp(prospect, {
            senderName: "The Operator",
            lastSentAtIso,
            clock,
            engine: vipEngine,
          });
          let dispatched = false;
          let dispatchReason: string | null = null;
          if (prepared.allowed && canAutoSend && campaign && prospect.contactEmail) {
            const agents = await opts.store.listAgents({ limit: 10 }).catch(() => []);
            const agentId =
              agents.find((a) => a.personaId === "operator")?.id ?? agents[0]?.id ?? "agent-operator";
            const useLocalGmail = localBind && !serverDeployedEnv && gmailAdapter.isConfigured();
            const sendRes = await dispatchVipInvite({
              prospect,
              store: opts.store,
              agentId,
              subject: prepared.subject ?? `Following up — ${prospect.city.toUpperCase()} intro`,
              body: prepared.body ?? prospect.inviteDraft ?? "",
              bridge,
              clock,
              env,
              lockdown: false,
              mode: useLocalGmail ? (gmailAdapter.isSendEnabled() ? "send" : "draft") : "send",
              engine: vipEngine,
              compliance,
              ...(useLocalGmail
                ? { gmailLocal: gmailAdapter, dryRun: false }
                : {
                    paidAdapters: buildEmailPaidAdapterBridge(
                      campaign,
                      `daemon-vip-followup:${prospect.id}:${clock.now()}`,
                      false,
                    ),
                    dryRun: false,
                  }),
            }).catch((err: unknown) => ({
              ok: false,
              reason: err instanceof Error ? err.message : String(err),
            }));
            dispatched = Boolean(sendRes?.ok);
            dispatchReason = sendRes?.reason ?? null;
          }
          await opts.store.recordOperatorAudit({
            actor: "autopilot_daemon",
            action: dispatched ? "daemon_vip_followup_dispatched" : "daemon_vip_followup_prepared",
            targetType: "vip_prospect",
            targetId: prospect.id,
            detail: {
              allowed: prepared.allowed,
              dispatched,
              ...(dispatchReason ? { reason: dispatchReason } : {}),
              daysSinceLastTouch: item.daysSinceLastTouch,
            },
          });
        }
      } else {
        const deal = await opts.store.getBdDeal(item.entityId).catch(() => null);
        let dispatched = false;
        let dispatchReason: string | null = null;
        if (deal && deal.stage === "pitched" && deal.contactEmail && canAutoSend && campaign) {
          const agents = await opts.store.listAgents({ limit: 10 }).catch(() => []);
          const agentId =
            agents.find((a) => a.personaId === "operator")?.id ?? agents[0]?.id ?? "agent-operator";
          const pitch = buildBdVenuePitch({
            venueName: deal.venueName,
            city: deal.city,
            vertical: deal.vertical,
            offeredCents: deal.offeredCents,
          });
          const sendRes = await dispatchBdEmail({
            deal,
            store: opts.store,
            agentId,
            subject: `Following up — ${pitch.subject}`,
            body: `Hi ${deal.venueName} team — checking in once more on hosting a small group evening at ${deal.venueName}. Happy to keep it simple if timing works; reply STOP anytime if not a fit.`,
            toEmail: deal.contactEmail,
            bridge,
            compliance,
            clock,
            env,
            lockdown: false,
            paidAdapters: buildEmailPaidAdapterBridge(
              campaign,
              `daemon-bd-followup:${deal.id}:${clock.now()}`,
              false,
            ),
            dryRun: false,
          }).catch((err: unknown) => ({
            ok: false,
            reason: err instanceof Error ? err.message : String(err),
          }));
          dispatched = Boolean(sendRes?.ok);
          dispatchReason = sendRes?.reason ?? null;
        }
        await opts.store.recordOperatorAudit({
          actor: "autopilot_daemon",
          action: dispatched ? "daemon_bd_followup_dispatched" : "daemon_bd_followup_due",
          targetType: "bd_deal",
          targetId: item.entityId,
          detail: {
            label: item.label,
            dispatched,
            ...(dispatchReason ? { reason: dispatchReason } : {}),
            daysSinceLastTouch: item.daysSinceLastTouch,
          },
        });
      }
    },
    pollGmailInbox: gmailAccount
      ? async () => {
          await processGmailPollEvents({ limit: 25 });
        }
      : undefined,
    syncVenueClosures: async () => {
      await syncVenueClosuresFromBridge(opts.store, bridge);
    },
    reconcileFiatPayouts: async () => {
      const queued = await opts.store.listTasks({ status: "payout_queued", limit: 50 });
      let reconciled = 0;
      for (const task of queued) {
        const state = await crowdsourcing.reconcileFiatPayout(task.id).catch(() => null);
        if (state && state.kind === "paid") reconciled += 1;
      }
      return { checked: queued.length, reconciled };
    },
    runScheduledDiscovery: async () => {
      const campaigns = await opts.store.listCampaigns({ status: "active", limit: 10 });
      const cities = [...new Set(campaigns.map((c) => c.city.trim().toLowerCase()).filter(Boolean))];
      let discoveredTotal = 0;
      for (const city of cities.slice(0, 3)) {
        const supplyDeficits =
          typeof bridge.getSupplyDeficits === "function"
            ? await bridge.getSupplyDeficits(city).catch(() => [])
            : [];
        const res = await discoverCityLeads({
          fetchImpl: opts.discoveryFetch,
          clock,
          env,
          city,
          limitPerSource: 6,
          supplyDeficits,
          includeHnHiring: true,
        }).catch(() => null);
        if (!res) continue;
        for (const lead of res.leads) {
          await opts.store
            .upsertDiscoveredLead({
              city,
              dedupeKey: lead.dedupeKey,
              source: lead.source,
              category: lead.category,
              title: lead.title,
              url: lead.sourceUrl || null,
              desireLane: lead.desireLane ?? null,
              vertical: lead.vertical,
              payload: {
                score: lead.score,
                contactHint: lead.contactHint,
                intentSignal: lead.intentSignal ?? null,
              },
            })
            .catch(() => undefined);
          discoveredTotal += 1;
        }
      }
      return { citiesChecked: cities.slice(0, 3).length, discoveredTotal };
    },
    dispatchDueBdAudits: async () => {
      const campaigns = await opts.store.listCampaigns({ status: "active", limit: 25 });
      if (campaigns.length === 0) return { checked: 0, dispatchedDealIds: [] };
      const dryRun = !paidAdapters.isLiveBillingEnabled() && resolveMockBaseUrl(env) === null;
      let checked = 0;
      const dispatchedDealIds: string[] = [];
      for (const camp of campaigns) {
        const bdAdapter = buildBdKitPaidAdapterBridge(camp, {
          id: `daemon-audit-${camp.id}`,
          venueName: "bd-audit",
          city: camp.city,
        });
        const res = await dispatchDueBdAudits({
          store: opts.store,
          campaignId: camp.id,
          paidAdapters: bdAdapter,
          clock,
          dryRun,
        });
        checked += res.checked;
        dispatchedDealIds.push(...res.dispatchedDealIds);
      }
      return { checked, dispatchedDealIds };
    },
    onEvent: (evt) => {
      eventHub.publish(mapDaemonEventType(evt.type), {
        daemonEvent: evt.type,
        ...evt.payload,
      });
    },
  });
  const intakeBridge: IntakeBridge = createIntakeBridge({
    store: opts.store,
    bridge,
    clock,
    env,
    isQueuePaused: (city, appId) => daemon.isQueuePaused(city, appId).paused,
  });

  const buildCompliancePayload = async () => {
    const auditEntries = await opts.store.listOperatorAudit(25);
    const snap = compliance.getComplianceSnapshot(auditEntries);
    const gatesWithStatus: Record<string, Record<string, unknown>> = {};
    for (const [mode, decision] of Object.entries(snap.gates)) {
      gatesWithStatus[mode] = {
        ...decision,
        mode,
        status: decision.tier,
      };
    }
    return {
      env: snap.env,
      liveBillingEnabled: snap.liveBillingEnabled,
      mockModeActive: snap.mockModeActive,
      mockBaseUrl: snap.mockBaseUrl,
      gates: gatesWithStatus,
      breakers: snap.breakers,
      aimd: snap.aimd,
      audit: auditEntries,
      auditRecent: auditEntries,
    };
  };

  const buildCitiesPayload = async (prefetched?: {
    signals?: Awaited<ReturnType<typeof bridge.getDemandAndPressure>>;
    safetyViolations?: number;
  }) => {
    const cached = await analytics.cache.get<unknown[]>("cities_payload");
    if (cached) return cached;
    const [overrides, cityAggs, signals, safetyViolations] = await Promise.all([
      opts.store.listCityPacksOverrides(),
      opts.store.getCityReadinessAggregates(),
      prefetched?.signals !== undefined
        ? Promise.resolve(prefetched.signals)
        : bridge.getDemandAndPressure().catch(() => []),
      prefetched?.safetyViolations !== undefined
        ? Promise.resolve(prefetched.safetyViolations)
        : analytics.getSafetyViolationCount(),
    ]);
    const overrideByCode = new Map(overrides.map((o) => [o.code, o]));
    const aggByCity = new Map(cityAggs.map((a) => [a.city, a]));
    const result = listCityPacks().map((pack) => {
      const override = overrideByCode.get(pack.code);
      const agg = aggByCity.get(pack.code);
      const citySignals = signals.filter((s) => s.city === pack.code);
      const activeAdults = citySignals.reduce((sum, s) => sum + s.activeAdultBucket, 0);
      const reviewSlaHealthy = !citySignals.some((s) => s.overdueReviewCount > 0);
      const readiness: CityStageReadinessResult = evaluateCityStageReadiness(pack, {
        verifiedWaitlistAdults: agg?.verifiedSignups ?? 0,
        signedVenues: agg?.dealsLive ?? 0,
        activeAdults,
        reviewSlaHealthy,
        safetyViolations,
      });
      return {
        ...pack,
        ...(override ? { overrideStage: override.stage } : {}),
        readiness,
      };
    });
    await analytics.cache.set("cities_payload", result, 5_000);
    return result;
  };

  const buildDesireLanesPayload = async () => {
    const cached = await analytics.cache.get<{ lanes: ReturnType<typeof listDesireLanes>; metrics: Record<string, unknown> }>("desire_lanes_payload");
    if (cached) return cached;
    const lanes = listDesireLanes();
    const aggs = await opts.store.getDesireLaneAggregates();
    const aggByLane = new Map(aggs.map((a) => [a.lane, a]));
    const metrics: Record<
      string,
      {
        campaigns: number;
        tasks: number;
        banditArms: number;
        verifiedOutcomes: number;
        bdDeals: number;
        vipProspects: number;
        videos: number;
      }
    > = {};
    for (const lane of lanes) {
      const agg = aggByLane.get(lane.id);
      metrics[lane.id] = {
        campaigns: agg?.campaigns ?? 0,
        tasks: agg?.tasks ?? 0,
        banditArms: agg?.arms ?? 0,
        verifiedOutcomes: agg?.verifiedOutcomes ?? 0,
        bdDeals: agg?.deals ?? 0,
        vipProspects: agg?.vips ?? 0,
        videos: agg?.videos ?? 0,
      };
    }
    for (const agg of aggs) {
      if (!metrics[agg.lane]) {
        metrics[agg.lane] = {
          campaigns: agg.campaigns,
          tasks: agg.tasks,
          banditArms: agg.arms,
          verifiedOutcomes: agg.verifiedOutcomes,
          bdDeals: agg.deals,
          vipProspects: agg.vips,
          videos: agg.videos,
        };
      }
    }
    const payload = { lanes, metrics };
    await analytics.cache.set("desire_lanes_payload", payload, 5_000);
    return payload;
  };

  const buildLlmUsagePayload = async (filter?: {
    agentId?: string;
    campaignId?: string;
    dayIso?: string;
  }) => {
    const usage = await opts.store.getDailyLlmUsage(filter);
    const cacheStats = agentManager.getCacheStats();
    const budgetDecision = evaluateLlmBudget({
      tokensUsedToday: usage.totalTokens,
      estimatedTokens: 0,
      dailyTokenCap,
      costMicrosToday: usage.costMicros,
      estimatedCostMicros: 0,
      dailyCostCapMicros,
    });
    return {
      usage,
      caps: { dailyTokenCap, dailyCostCapMicros },
      deterministicSkips: cacheStats.deterministicSkips,
      cacheStats,
      budgetDecision,
    };
  };

  const buildCorePressurePayload = async (
    prefetchedSignals?: Awaited<ReturnType<typeof bridge.getDemandAndPressure>>,
  ) => {
    const [ping, signals, supplyDeficits] = await Promise.all([
      bridge.ping(),
      prefetchedSignals !== undefined
        ? Promise.resolve(prefetchedSignals)
        : bridge.getDemandAndPressure().catch(() => []),
      typeof bridge.getSupplyDeficits === "function"
        ? bridge.getSupplyDeficits().catch(() => [])
        : Promise.resolve([]),
    ]);
    const demandMultipliers =
      supplyDeficits.length > 0
        ? computeDemandSteeringWeights(supplyDeficits)
        : daemon.getDemandMultipliers();
    const daemonStatus = daemon.getStatus();
    const pausedSet = new Set<string>(Object.keys(daemonStatus.pausedQueues));
    for (const sig of signals) {
      if (sig.queuePressurePaused) {
        pausedSet.add(`${sig.city.trim().toLowerCase()}:${sig.appId}`);
      }
    }
    const pausedQueues = [...pausedSet].sort();
    return {
      mode: ping.mode,
      bridgeHealthy: ping.ok,
      bridgeFunctionsPresent: ping.bridgeFunctionsPresent,
      paused: pausedQueues.length > 0,
      pausedQueues,
      signals,
      supplyDeficits,
      demandMultipliers,
    };
  };

  const requireAuth = (req: Request): Response | null => {
    if (!timingSafeBearerMatch(req.headers.get("authorization"), token)) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }
    return null;
  };

  let serverBaseUrl = "";
  const emulatorFetch: typeof fetch = savedOriginalFetch ?? fetch;
  const resolveEmulatorBaseUrl = (): string | null =>
    embeddedMock?.url ?? resolveMockBaseUrl(env) ?? gameSession.getMockBaseUrl();

  const registerEmbeddedWebhooks = async (mockUrl: string, targetBaseUrl: string): Promise<void> => {
    const cleanMock = mockUrl.replace(/\/+$/, "");
    const cleanTarget = targetBaseUrl.replace(/\/+$/, "");
    const defaultSecret = env.MARKETING_WEBHOOK_SECRET || "mock-webhook-secret";
    const registrations: Array<{ id: string; service: string; url: string; secret: string }> = [
      { id: "wh-mkt-twilio", service: "twilio", url: `${cleanTarget}/api/webhooks/twilio`, secret: env.TWILIO_AUTH_TOKEN || defaultSecret },
      { id: "wh-mkt-stripe", service: "stripe", url: `${cleanTarget}/api/webhooks/stripe`, secret: env.STRIPE_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-resend", service: "resend", url: `${cleanTarget}/api/webhooks/email/resend`, secret: env.RESEND_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-sendgrid", service: "sendgrid", url: `${cleanTarget}/api/webhooks/email/sendgrid`, secret: env.SENDGRID_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-postmark", service: "postmark", url: `${cleanTarget}/api/webhooks/email/postmark`, secret: env.POSTMARK_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-blooio", service: "blooio", url: `${cleanTarget}/api/webhooks/blooio`, secret: env.BLOOIO_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-dub", service: "dub", url: `${cleanTarget}/api/webhooks/dub`, secret: env.DUB_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-luma", service: "luma", url: `${cleanTarget}/api/webhooks/luma`, secret: env.LUMA_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-tremendous", service: "tremendous", url: `${cleanTarget}/api/webhooks/tremendous`, secret: env.TREMENDOUS_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-rentahuman", service: "rentahuman", url: `${cleanTarget}/api/webhooks/rentahuman`, secret: env.RENTAHUMAN_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-x", service: "x", url: `${cleanTarget}/api/webhooks/social/x`, secret: defaultSecret },
      { id: "wh-mkt-instagram", service: "instagram", url: `${cleanTarget}/api/webhooks/social/instagram`, secret: defaultSecret },
      { id: "wh-mkt-tiktok", service: "tiktok", url: `${cleanTarget}/api/webhooks/social/tiktok`, secret: defaultSecret },
      { id: "wh-mkt-reddit", service: "reddit", url: `${cleanTarget}/api/webhooks/social/reddit`, secret: defaultSecret },
      { id: "wh-mkt-linkedin", service: "linkedin", url: `${cleanTarget}/api/webhooks/social/linkedin`, secret: defaultSecret },
      { id: "wh-mkt-discord", service: "discord", url: `${cleanTarget}/api/webhooks/social/discord`, secret: defaultSecret },
      { id: "wh-mkt-ads", service: "ads", url: `${cleanTarget}/api/webhooks/network-attribution`, secret: env.MARKETING_ATTRIBUTION_SECRET || defaultSecret },
      { id: "wh-mkt-dating", service: "dating", url: `${cleanTarget}/api/webhooks/social/hinge`, secret: defaultSecret },
      { id: "wh-mkt-hinge", service: "hinge", url: `${cleanTarget}/api/webhooks/social/hinge`, secret: defaultSecret },
      { id: "wh-mkt-bumble", service: "bumble", url: `${cleanTarget}/api/webhooks/social/bumble`, secret: defaultSecret },
      { id: "wh-mkt-tinder", service: "tinder", url: `${cleanTarget}/api/webhooks/social/tinder`, secret: defaultSecret },
      { id: "wh-mkt-yc", service: "yc", url: `${cleanTarget}/api/webhooks/social/yc`, secret: defaultSecret },
      { id: "wh-mkt-work-comms", service: "work_comms", url: `${cleanTarget}/api/webhooks/email/resend`, secret: env.RESEND_WEBHOOK_SECRET || defaultSecret },
    ];
    await Promise.all(
      registrations.map((reg) =>
        emulatorFetch(`${cleanMock}/_mock/webhooks/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...reg, events: ["*"], active: true }),
        }).catch(() => undefined),
      ),
    );
  };

  const executeAdCampaignLaunch = async (params: {
    campaign: Campaign;
    adPlatform: ReturnType<typeof normalizeAdPlatform> & string;
    shortPlatform: "meta" | "google" | "tiktok" | "reddit" | "x";
    appId: Campaign["appId"];
    city: string;
    campaignName: string;
    objective: string;
    dailyBudgetCents: number;
    destinationUrl: string;
    adCopy: string;
    accountId?: string;
    idempotencyKey: string;
    spendTier: 3 | 4;
    auditAction: "ad_campaign_created" | "ads_campaign_launched";
  }) => {
    const slopCashEnvEnabled = env.MARKETING_SLOP_CASH_ENABLED === "1";
    const adReserve = await opts.store.authorizeSpend({
      campaignId: params.campaign.id,
      adapterId: `ads:${params.adPlatform}`,
      tier: params.spendTier,
      amountCents: params.dailyBudgetCents,
      entryType: "reserve",
      idempotencyKey: `${params.idempotencyKey}:reserve`,
      useSlopCash: false,
      slopCashEnvEnabled,
    });
    if (adReserve.replayed) {
      throw new PolicyViolationError(
        "IDEMPOTENCY_KEY_REPLAYED",
        "inv_budget_never_exceeded",
        `Idempotency key '${params.idempotencyKey}' was already reserved for an ad launch.`,
      );
    }
    const spend = spendAuthFromCampaign(
      {
        ...adReserve.campaign,
        reservedCents: Math.max(0, adReserve.campaign.reservedCents - params.dailyBudgetCents),
        dailySpentCents: Math.max(0, adReserve.campaign.dailySpentCents - params.dailyBudgetCents),
      },
      params.dailyBudgetCents,
      {
        tier: params.spendTier,
        useSlopCash: false,
        env,
      },
    );
    let receipt: Awaited<ReturnType<typeof adAdapters.launchCampaign>>;
    try {
      receipt = await adAdapters.launchCampaign({
        platform: params.adPlatform,
        accountId: params.accountId,
        campaignName: params.campaignName,
        objective: params.objective,
        dailyBudgetCents: params.dailyBudgetCents,
        destinationUrl: params.destinationUrl,
        adCopy: params.adCopy,
        city: params.city,
        idempotencyKey: params.idempotencyKey,
        spend,
      });
    } catch (err) {
      await releaseSpendReservation(opts.store, {
        campaignId: params.campaign.id,
        adapterId: `ads:${params.adPlatform}`,
        tier: params.spendTier,
        amountCents: params.dailyBudgetCents,
        idempotencyKey: `${params.idempotencyKey}:release`,
        reserveEntryId: adReserve.entry.id,
        useSlopCash: false,
        slopCashEnvEnabled,
      }).catch(() => undefined);
      throw err;
    }
    if (receipt.ok && receipt.mode !== "dry_run") {
      await opts.store.authorizeSpend({
        campaignId: params.campaign.id,
        adapterId: `ads:${params.adPlatform}`,
        tier: params.spendTier,
        amountCents: params.dailyBudgetCents,
        entryType: "commit",
        fromReserve: true,
        idempotencyKey: `${params.idempotencyKey}:commit`,
        externalRef: receipt.externalRef,
        useSlopCash: false,
        slopCashEnvEnabled,
      });
    } else {
      await releaseSpendReservation(opts.store, {
        campaignId: params.campaign.id,
        adapterId: `ads:${params.adPlatform}`,
        tier: params.spendTier,
        amountCents: params.dailyBudgetCents,
        idempotencyKey: `${params.idempotencyKey}:release`,
        reserveEntryId: adReserve.entry.id,
        useSlopCash: false,
        slopCashEnvEnabled,
      }).catch(() => undefined);
    }
    await compliance.persistState(opts.store).catch(() => undefined);
    const adStatus = receipt.ok
      ? receipt.mode === "dry_run"
        ? "dry_run"
        : "active"
      : "failed";
    const adCampaign = await opts.store.createAdCampaign({
      campaignId: params.campaign.id,
      platform: params.shortPlatform,
      appId: params.appId,
      city: params.city,
      name: params.campaignName,
      dailyBudgetCents: params.dailyBudgetCents,
      destinationUrl: params.destinationUrl,
      status: adStatus,
      externalRef: receipt.externalRef,
      metadata: {
        adapterMode: receipt.mode,
        objective: params.objective,
        reason: receipt.reason,
        accountId: params.accountId ?? null,
      },
    });
    await opts.store.recordOperatorAudit({
      actor: "operator",
      action: params.auditAction,
      targetType: "ad_campaign",
      targetId: adCampaign.id,
      detail: {
        campaignId: params.campaign.id,
        platform: params.adPlatform,
        dailyBudgetCents: params.dailyBudgetCents,
        ok: receipt.ok,
        mode: receipt.mode,
        status: adStatus,
        externalRef: receipt.externalRef,
      },
    });
    return { receipt, adCampaign, adStatus };
  };

  const server = await serveHttp({
    hostname,
    port,
    fetch: async (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method.toUpperCase();

      if (method === "GET" && path === "/healthz") {
        const health = await checkBackendHealth(serving, {
          ping: async () => (await bridge.ping()).ok,
          hasLateTick: () => false,
        });
        return jsonResponse(
          {
            ok: health === "Ready",
            status: health,
            service: "marketing",
            time: new Date(clock.now()).toISOString(),
          },
          health === "Ready" ? 200 : 503,
        );
      }

      if (method === "GET" && path === "/health") {
        return jsonResponse({
          ok: serving,
          service: "marketing",
          time: new Date(clock.now()).toISOString(),
          daemonRunning: daemon.getStatus().running,
          sseClients: eventHub.clientCount(),
        });
      }

      if (method === "GET" && path === "/") {
        return new Response(webAssets.html, {
          status: 200,
          headers: webAssets.securityHeaders(),
        });
      }

      if (method === "GET" && (path === "/assets/app.css" || path === "/app.css")) {
        return servePrecompressedAsset(request, webAssets.css);
      }

      if (method === "GET" && (path === "/assets/app.js" || path === "/app.js")) {
        return servePrecompressedAsset(request, webAssets.js);
      }

      if (method === "GET" && path === "/fonts/host-grotesk.woff2") {
        if (!webAssets.font) {
          return new Response("Not found", { status: 404 });
        }
        return servePrecompressedAsset(request, webAssets.font);
      }

      const deployedEnv = isDeployedEnvironment(env);

      const wantsHtml = (req: Request): boolean => {
        const accept = (req.headers.get("accept") ?? "").toLowerCase();
        const ct = (req.headers.get("content-type") ?? "").toLowerCase();
        if (ct.includes("application/json")) return false;
        return accept.includes("text/html");
      };

      const renderUnsubscribeHtml = (title: string, heading: string, bodyHtml: string, status = 200): Response =>
        new Response(
          `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtmlAttr(title)}</title></head>
<body style="font-family:system-ui,sans-serif;max-width:480px;margin:48px auto;padding:16px;line-height:1.5;">
  <h1>${escapeHtmlAttr(heading)}</h1>
  ${bodyHtml}
</body>
</html>`,
          {
            status,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
              "Content-Security-Policy":
                "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
            },
          },
        );

      if (method === "GET" && path === "/api/unsubscribe") {
        const unsubRl = compliance.checkRouteRateLimit("unsubscribe", 120, 60_000, 30);
        if (!unsubRl.allowed) {
          return new Response(
            JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: unsubRl.retryAfterMs }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(unsubRl.retryAfterMs / 1000))),
              },
            },
          );
        }
        const tokenParam = url.searchParams.get("token")?.trim() ?? "";
        const verified = compliance.verifyUnsubscribeToken(tokenParam);
        if (!verified.ok) {
          if (wantsHtml(request)) {
            return renderUnsubscribeHtml(
              "Unsubscribe link expired",
              "This unsubscribe link is invalid or expired",
              `<p>You can still opt out immediately by replying <strong>STOP</strong> to any message or emailing <a href="mailto:ops@ntwrk.party">ops@ntwrk.party</a>.</p>`,
              400,
            );
          }
          return jsonResponse({ ok: false, error: verified.reason }, 400);
        }
        const brandLabel =
          typeof (verified.payload as { brand?: unknown }).brand === "string" &&
          String((verified.payload as { brand?: unknown }).brand).trim()
            ? String((verified.payload as { brand?: unknown }).brand).trim()
            : "The Network";
        return renderUnsubscribeHtml(
          "Confirm Unsubscribe",
          `Unsubscribe from ${brandLabel}`,
          `<p>Click below to permanently opt out of future messages.</p>
  <form method="POST" action="/api/unsubscribe">
    <input type="hidden" name="token" value="${escapeHtmlAttr(tokenParam)}" />
    <button type="submit" style="padding:10px 18px;font-size:15px;cursor:pointer;">Confirm Unsubscribe</button>
  </form>
  <p style="font-size:13px;color:#555;margin-top:16px;">You can also reply STOP to any message or email <a href="mailto:ops@ntwrk.party">ops@ntwrk.party</a>.</p>`,
          200,
        );
      }

      if (method === "POST" && path === "/api/unsubscribe") {
        try {
          const unsubRl = compliance.checkRouteRateLimit("unsubscribe", 120, 60_000, 30);
          if (!unsubRl.allowed) {
            return new Response(
              JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: unsubRl.retryAfterMs }),
              {
                status: 429,
                headers: {
                  "Content-Type": "application/json; charset=utf-8",
                  "Retry-After": String(Math.max(1, Math.ceil(unsubRl.retryAfterMs / 1000))),
                },
              },
            );
          }
          let tokenParam = url.searchParams.get("token")?.trim() ?? "";
          if (!tokenParam) {
            const rawText = await readBoundedText(request, MAX_PUBLIC_BODY_BYTES);
            const ct = request.headers.get("content-type") ?? "";
            if (ct.includes("application/json")) {
              const parsed: unknown = rawText.trim() ? parseSafeWebhookJson(rawText) : {};
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                const body = parsed as Record<string, unknown>;
                tokenParam = typeof body.token === "string" ? body.token.trim() : "";
              }
            } else {
              const form = new URLSearchParams(rawText);
              tokenParam = form.get("token")?.trim() ?? "";
            }
          }
          const verified = compliance.verifyUnsubscribeToken(tokenParam);
          if (!verified.ok) {
            if (wantsHtml(request)) {
              return renderUnsubscribeHtml(
                "Unsubscribe link expired",
                "This unsubscribe link is invalid or expired",
                `<p>You can still opt out immediately by replying <strong>STOP</strong> to any message or emailing <a href="mailto:ops@ntwrk.party">ops@ntwrk.party</a>.</p>`,
                400,
              );
            }
            return jsonResponse({ ok: false, error: verified.reason }, 400);
          }
          const { contactKey, channel } = verified.payload;
          const brandLabel =
            typeof (verified.payload as { brand?: unknown }).brand === "string" &&
            String((verified.payload as { brand?: unknown }).brand).trim()
              ? String((verified.payload as { brand?: unknown }).brand).trim()
              : "The Network";
          const isEmail = contactKey.includes("@");
          const normalizedPhone = isEmail ? null : normalizeE164Phone(contactKey);
          const contactHash =
            (isEmail ? keyedContactHash("email", contactKey, env) : null) ??
            (normalizedPhone ? keyedContactHash("phone", normalizedPhone, env) : null) ??
            contactKey;
          if (isEmail) {
            compliance.suppression.suppress({
              kind: "email",
              value: contactKey,
              scope: "global",
              reason: "rfc8058_unsubscribe",
              source: channel,
            });
          } else if (normalizedPhone) {
            compliance.suppression.suppress({
              kind: "phone",
              value: normalizedPhone,
              scope: "global",
              reason: "rfc8058_unsubscribe",
              source: channel,
            });
          } else {
            compliance.suppression.suppress({
              kind: "handle",
              value: contactKey,
              scope: "global",
              reason: "rfc8058_unsubscribe",
              source: channel,
            });
          }
          const reason = "rfc8058_unsubscribe";
          const legacyPhoneHash = normalizedPhone && env.PLATFORM_HASH_KEY ? computeMarketingPhoneHash(normalizedPhone, env.PLATFORM_HASH_KEY) : null;
          const { suppression, cancelledCount, platformSuppression } = await recordContactOptOut(opts.store, bridge, {
            suppression: { contactHash, reason, sourceChannel: channel },
            cancellation: { contactHashes: [contactHash, contactKey], contactEmail: isEmail ? contactKey : null, reason },
            platform: normalizedPhone ? { phone: normalizedPhone, reason } : null,
            aliases: [{ contactHash: legacyPhoneHash }],
            platformHashKey: env.PLATFORM_HASH_KEY,
          });
          await incrementBanditStopForCampaign({
            contactHashes: [contactHash, legacyPhoneHash, contactKey],
            channel,
          });
          await compliance.persistState(opts.store).catch(() => undefined);
          await opts.store.recordOperatorAudit({
            actor: "recipient_unsubscribe",
            action: "contact_unsubscribed",
            targetType: "contact_suppression",
            targetId: contactHash,
            detail: { channel, cancelledOutreach: cancelledCount, platformSuppression },
          });
          analytics.invalidateCache();
          eventHub.publish("compliance", {
            action: "unsubscribe",
            contactHash,
            cancelledCount,
          });
          if (platformSuppression === "unavailable") {
            if (wantsHtml(request)) {
              return renderUnsubscribeHtml(
                "Unsubscribe recorded",
                "Your opt-out was saved, with a brief sync delay",
                `<p>We suppressed future marketing outreach immediately. If you ever hear from us again, reply STOP or email <a href="mailto:ops@ntwrk.party">ops@ntwrk.party</a>.</p>`,
                503,
              );
            }
            return jsonResponse({ ok: false, suppressed: true, error: "Platform suppression is unavailable." }, 503);
          }
          if (wantsHtml(request)) {
            return renderUnsubscribeHtml(
              "Unsubscribed",
              `You're unsubscribed from ${brandLabel}`,
              `<p>You will not receive future marketing messages from us. If you need help, reply STOP or email <a href="mailto:ops@ntwrk.party">ops@ntwrk.party</a>.</p>`,
              200,
            );
          }
          return jsonResponse({
            ok: true,
            suppressed: true,
            contactHash: suppression.contactHash,
            cancelledOutreach: cancelledCount,
            platformSuppression,
          });
        } catch (err) {
          return mapErrorToResponse(err);
        }
      }

      if (method === "POST" && path.startsWith("/api/webhooks/")) {
        try {
          const whRl = compliance.checkRouteRateLimit("webhooks", 240, 60_000, 60);
          if (!whRl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: whRl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(whRl.retryAfterMs / 1000))),
              },
            });
          }
          const rawText = await readBoundedText(request, MAX_PUBLIC_BODY_BYTES);
          const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
          let payload: Record<string, unknown> = {};
          const formParams: Record<string, string> = {};
          if (rawText.trim()) {
            if (contentType.includes("application/x-www-form-urlencoded")) {
              const sp = new URLSearchParams(rawText);
              for (const [k, v] of sp.entries()) {
                if (FORBIDDEN_WEBHOOK_KEYS.has(k)) continue;
                formParams[k] = v;
                payload[k] = v;
              }
            } else {
              const parsed: unknown = parseSafeWebhookJson(rawText);
              if (Array.isArray(parsed)) {
                payload =
                  parsed.length > 0 && parsed[0] && typeof parsed[0] === "object" && !Array.isArray(parsed[0])
                    ? { ...(parsed[0] as Record<string, unknown>), events: parsed }
                    : { events: parsed };
              } else if (parsed && typeof parsed === "object") {
                payload = parsed as Record<string, unknown>;
                for (const [k, v] of Object.entries(payload)) {
                  if (FORBIDDEN_WEBHOOK_KEYS.has(k)) continue;
                  formParams[k] =
                    typeof v === "string"
                      ? v
                      : typeof v === "number" || typeof v === "boolean"
                        ? String(v)
                        : v === null || v === undefined
                          ? ""
                          : JSON.stringify(v);
                }
              }
            }
          }

          if (path === "/api/webhooks/twilio") {
            const sigHeader = request.headers.get("x-twilio-signature");
            const twilioSignatureUrl = resolveTwilioSignatureUrl(request.url, url, env, emulateActive);
            if (
              !verifyTwilioWebhookSignature(
                twilioSignatureUrl,
                formParams,
                sigHeader,
                env.TWILIO_AUTH_TOKEN ?? env.MARKETING_WEBHOOK_SECRET,
                deployedEnv,
              )
            ) {
              return jsonResponse({ error: "Invalid webhook signature" }, 401);
            }
            const digits = (formParams.Digits ?? formParams.digits ?? "").trim();
            const dealId =
              url.searchParams.get("dealId")?.trim() ||
              (formParams.dealId ?? formParams.DealId ?? "").trim();
            const wantsTwiml =
              (request.headers.get("accept") ?? "").toLowerCase().includes("xml") ||
              (request.headers.get("user-agent") ?? "").toLowerCase().includes("twilio");
            const twimlResponse = (spoken: string, status = 200) =>
              new Response(
                `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${spoken.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</Say></Response>`,
                {
                  status,
                  headers: {
                    "Content-Type": "application/xml; charset=utf-8",
                    "Cache-Control": "no-store",
                  },
                },
              );
            if (digits && dealId) {
              const dtmfSid =
                request.headers.get("i-twilio-idempotency-token")?.trim() ||
                (formParams.CallSid ?? formParams.MessageSid ?? "").trim();
              const deal = await opts.store.getBdDeal(dealId);
              if (!deal) {
                return wantsTwiml
                  ? twimlResponse("We could not find that venue verification record. Goodbye.", 404)
                  : jsonResponse({ ok: false, verified: false, error: `BD deal not found: ${dealId}` }, 404);
              }
              const dtmfDedupeKey = dtmfSid ? `twilio:dtmf:${createHmac("sha256", dtmfSecret)
                .update(JSON.stringify([dtmfSid, dealId, deal.businessPhone, digits])).digest("hex")}` : null;
              if (deal.phoneCallbackVerified && dtmfDedupeKey && isWebhookReplayed(dtmfDedupeKey)) {
                if (wantsTwiml) {
                  return twimlResponse("Thank you. Your venue phone number is now verified. Goodbye.");
                }
                return jsonResponse({ ok: true, source: "twilio", verified: true, dealId, replayed: true });
              }
              const verified = await bdEngine.verifyPersistedDtmfPin(dealId, digits, dtmfSecret, deal.businessPhone ?? null);
              if (verified.verified) {
                const updated = await opts.store.updateBdDeal(dealId, { expected: deal, phoneCallbackVerified: true });
                await opts.store.recordOperatorAudit({
                  actor: "twilio_webhook",
                  action: "bd_callback_verified",
                  targetType: "bd_deal",
                  targetId: dealId,
                  detail: { callSid: formParams.CallSid ?? null },
                });
                eventHub.publish("bd_deal", { action: "callback_verified", id: updated.id });
                if (dtmfDedupeKey) await markWebhookProcessed(dtmfDedupeKey);
                if (wantsTwiml) {
                  return twimlResponse("Thank you. Your venue phone number is now verified. Goodbye.");
                }
                return jsonResponse({ ok: true, source: "twilio", verified: true, dealId, deal: updated });
              }
              if (wantsTwiml) {
                return twimlResponse("That verification code did not match. Please request a new callback. Goodbye.");
              }
              return jsonResponse({
                ok: false,
                source: "twilio",
                verified: false,
                dealId,
                reason: verified.reason ?? "dtmf_pin_mismatch",
              });
            }
            const bodyText = (formParams.Body ?? formParams.body ?? "").trim();
            const optOutType = (formParams.OptOutType ?? "").trim().toUpperCase();
            const twilioClassified = classifyInboundMessage({
              channel: "sms",
              text: bodyText,
              eventType: optOutType === "STOP" ? "stop" : null,
            });
            const isMinorSignal = twilioClassified.isMinor || (bodyText.length > 0 && detectUnderageText(bodyText).isMinor);
            const isOoo = twilioClassified.isOoo;
            const isStop =
              !isOoo &&
              (twilioClassified.isHardStop ||
                isGlobalOptOutText(bodyText) ||
                isOutreachRefusalText(bodyText) ||
                isBareNoRefusalText(bodyText) ||
                optOutType === "STOP");
            const rawFrom = (formParams.From ?? formParams.from ?? "").trim();
            const normalizedPhone = rawFrom ? normalizeE164Phone(rawFrom) : null;
            const twilioSid =
              request.headers.get("i-twilio-idempotency-token")?.trim() ||
              (formParams.MessageSid ?? formParams.SmsSid ?? formParams.CallSid ?? "").trim();
            const twilioDedupeKey = twilioSid
              ? `twilio:sid:${twilioSid}`
              : `twilio:sha256:${createHash("sha256").update(rawText).digest("hex").slice(0, 32)}`;
            if (isWebhookReplayed(twilioDedupeKey)) {
              return jsonResponse({
                ok: true,
                source: "twilio",
                provider: "twilio",
                isStop: isStop || isMinorSignal,
                isMinor: isMinorSignal,
                dedupeKey: twilioDedupeKey,
                replayed: true,
              });
            }
            if (isOoo) {
              await markWebhookProcessed(twilioDedupeKey);
              return jsonResponse({
                ok: true,
                source: "twilio",
                isStop: false,
                isOoo: true,
                dedupeKey: twilioDedupeKey,
              });
            }
            if ((isStop || isMinorSignal) && normalizedPhone) {
              const phoneHash = keyedContactHash("phone", normalizedPhone, env) ?? normalizedPhone;
              const legacyPhoneHash = env.PLATFORM_HASH_KEY
                ? computeMarketingPhoneHash(normalizedPhone, env.PLATFORM_HASH_KEY)
                : null;
              const reason = isMinorSignal ? "twilio_sms_minor_signal" : "twilio_sms_stop_webhook";
              compliance.suppression.suppress({
                kind: "phone",
                value: normalizedPhone,
                scope: "global",
                reason,
                source: "twilio",
                isMinor: isMinorSignal,
              });
              const { cancelledCount, platformSuppression } = await recordContactOptOut(opts.store, bridge, {
                suppression: {
                  contactHash: phoneHash,
                  reason,
                  sourceChannel: "twilio",
                  isMinor: isMinorSignal,
                  minorPhoneE164: isMinorSignal ? normalizedPhone : null,
                },
                cancellation: { contactHashes: [phoneHash, normalizedPhone], reason },
                platform: { phone: normalizedPhone, reason: isMinorSignal ? "marketing_minor_stop" : reason },
                aliases: [{ contactHash: legacyPhoneHash, minorPhoneE164: isMinorSignal ? normalizedPhone : null }],
                platformHashKey: env.PLATFORM_HASH_KEY,
              });
              await suppressContactCrossChannel({
                contactHashes: [phoneHash, normalizedPhone, ...(legacyPhoneHash ? [legacyPhoneHash] : [])],
                phoneE164: normalizedPhone,
                reason,
                sourceChannel: "twilio",
                isMinor: isMinorSignal,
              });
              compliance.recordHttpOutcome("paid:sms_voice:twilio", { ok: true, stopped: true });
              if (isMinorSignal) {
                analytics.recordSafetyViolation("teen_violation");
              }
              await incrementBanditStopForCampaign({
                contactHashes: [phoneHash, legacyPhoneHash, normalizedPhone],
                channel: "sms_opted_in",
              });
              await compliance.persistState(opts.store).catch(() => undefined);
              await opts.store.recordOperatorAudit({
                actor: "twilio_webhook",
                action: isMinorSignal ? "twilio_sms_minor_suppressed" : "twilio_sms_stop",
                targetType: "contact_suppression",
                targetId: phoneHash,
                detail: { cancelledOutreach: cancelledCount, platformSuppression, isMinor: isMinorSignal },
              });
              analytics.invalidateCache();
              eventHub.publish("compliance", {
                action: isMinorSignal ? "twilio_minor_suppressed" : "twilio_stop",
                contactHash: phoneHash,
                cancelledCount,
                isMinor: isMinorSignal,
              });
              if (platformSuppression === "unavailable") {
                return jsonResponse(
                  {
                    ok: false,
                    source: "twilio",
                    provider: "twilio",
                    isStop: isStop || isMinorSignal,
                    isMinor: isMinorSignal,
                    cancelledOutreach: cancelledCount,
                    platformSuppression,
                    error: "Platform suppression is unavailable.",
                  },
                  503,
                );
              }
              await markWebhookProcessed(twilioDedupeKey);
              return jsonResponse({
                ok: true,
                source: "twilio",
                provider: "twilio",
                isStop: isStop || isMinorSignal,
                isMinor: isMinorSignal,
                cancelledOutreach: cancelledCount,
                platformSuppression,
                dedupeKey: twilioDedupeKey,
              });
            }
            if (bodyText && normalizedPhone && twilioClassified.isPositive) {
              await reconcileInboundReply({
                senderPhone: normalizedPhone,
                channel: "sms_opted_in",
                text: bodyText,
                isReadyToJoin: twilioClassified.isReadyToJoin,
                existing: null,
              });
            }
            eventHub.publish("outreach", { action: "webhook_twilio", callSid: formParams.CallSid ?? null });
            await markWebhookProcessed(twilioDedupeKey);
            return jsonResponse({
              ok: true,
              source: "twilio",
              isStop: false,
              classification: twilioClassified.kind,
              dedupeKey: twilioDedupeKey,
            });
          }

          if (path === "/api/webhooks/stripe") {
            const sigHeader = request.headers.get("stripe-signature");
            if (
              !verifyStripeWebhookSignature(
                rawText,
                sigHeader,
                env.STRIPE_WEBHOOK_SECRET ?? env.MARKETING_WEBHOOK_SECRET,
                deployedEnv,
                clock.now(),
              )
            ) {
              return jsonResponse({ error: "Invalid webhook signature" }, 401);
            }
            const eventType = typeof payload.type === "string" ? payload.type.trim() : "unknown";
            const dataEnvelope =
              payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)
                ? (payload.data as Record<string, unknown>)
                : {};
            const stripeObj =
              dataEnvelope.object && typeof dataEnvelope.object === "object" && !Array.isArray(dataEnvelope.object)
                ? (dataEnvelope.object as Record<string, unknown>)
                : payload;
            const transferId = typeof stripeObj.id === "string" ? stripeObj.id.trim() : "";
            const amountCents =
              typeof stripeObj.amount === "number" && Number.isFinite(stripeObj.amount)
                ? Math.round(stripeObj.amount)
                : 0;
            const amountReversedCents =
              typeof stripeObj.amount_reversed === "number" && Number.isFinite(stripeObj.amount_reversed)
                ? Math.round(stripeObj.amount_reversed)
                : 0;
            const metadata =
              stripeObj.metadata && typeof stripeObj.metadata === "object" && !Array.isArray(stripeObj.metadata)
                ? (stripeObj.metadata as Record<string, unknown>)
                : {};
            const metaCampaignId =
              typeof metadata.campaignId === "string" && metadata.campaignId.trim()
                ? metadata.campaignId.trim()
                : undefined;
            const metaTaskId =
              typeof metadata.taskId === "string" && metadata.taskId.trim()
                ? metadata.taskId.trim()
                : null;
            const resolvedCampaignId =
              metaCampaignId ??
              (metaTaskId ? (await opts.store.getTask(metaTaskId))?.campaignId : undefined);
            if (eventType === "transfer.reversed") {
              if (!transferId) {
                return jsonResponse(
                  { error: "Stripe transfer.reversed webhook requires a non-empty transfer id.", code: "MISSING_TRANSFER_ID" },
                  400,
                );
              }
              if (amountReversedCents > 0 && resolvedCampaignId) {
                const camp = await opts.store.getCampaign(resolvedCampaignId);
                if (camp) {
                  const priorRefunds = await opts.store.listBudgetEntries({
                    campaignId: camp.id,
                    entryType: "refund",
                    limit: 500,
                  });
                  const alreadyRefundedCents = priorRefunds
                    .filter((entry) => entry.adapterId === "stripe" && entry.externalRef === transferId)
                    .reduce((acc, entry) => acc + entry.amountCents, 0);
                  const maxAllowedRefund =
                    amountCents > 0
                      ? Math.min(amountReversedCents, amountCents)
                      : amountReversedCents;
                  const reversalDeltaCents = Math.max(0, maxAllowedRefund - alreadyRefundedCents);
                  if (reversalDeltaCents > 0) {
                    await opts.store.authorizeSpend({
                      campaignId: camp.id,
                      taskId: metaTaskId,
                      adapterId: "stripe",
                      tier: 3,
                      amountCents: reversalDeltaCents,
                      entryType: "refund",
                      idempotencyKey: `stripe_rev:${transferId}:${amountReversedCents}`,
                      externalRef: transferId,
                    });
                  }
                }
              }
            }
            await compliance.persistState(opts.store).catch(() => undefined);
            await opts.store.recordOperatorAudit({
              actor: "stripe_webhook",
              action: "stripe_webhook",
              targetType: "payout",
              targetId: transferId || "stripe",
              detail: {
                eventType,
                amountCents,
                amountReversedCents,
                campaignId: metaCampaignId ?? null,
              },
            });
            analytics.invalidateCache();
            eventHub.publish("campaign", { action: "webhook_stripe", eventType, transferId });
            return jsonResponse({
              ok: true,
              source: "stripe",
              provider: "stripe",
              eventType,
              transferId,
              objectId: transferId || "stripe",
            });
          }

          const emailWebhookMatch = /^\/api\/webhooks\/email\/([^/]+)$/.exec(path);
          if (emailWebhookMatch?.[1]) {
            const provider = decodeURIComponent(emailWebhookMatch[1]).toLowerCase();
            const emailWebhookSecret =
              provider === "sendgrid"
                ? env.SENDGRID_WEBHOOK_PUBLIC_KEY ??
                  env.SENDGRID_WEBHOOK_VERIFICATION_KEY ??
                  env.SENDGRID_WEBHOOK_SECRET ??
                  env.MARKETING_WEBHOOK_SECRET
                : provider === "postmark"
                  ? env.POSTMARK_WEBHOOK_SECRET ?? env.MARKETING_WEBHOOK_SECRET
                  : env.RESEND_WEBHOOK_SECRET ?? env.MARKETING_WEBHOOK_SECRET;
            const emailWebhookOk =
              provider === "postmark"
                ? verifyPostmarkWebhook(
                    rawText,
                    request.headers,
                    env,
                    emailWebhookSecret,
                    deployedEnv,
                    clock.now(),
                  )
                : verifySvixOrHmacWebhook(
                    rawText,
                    request.headers,
                    emailWebhookSecret,
                    deployedEnv,
                    clock.now(),
                  );
            if (!emailWebhookOk) {
              return jsonResponse({ error: "Invalid webhook signature" }, 401);
            }
            const rawEvents: Record<string, unknown>[] = Array.isArray(payload.events)
              ? payload.events.filter(
                  (item): item is Record<string, unknown> =>
                    item !== null && typeof item === "object" && !Array.isArray(item),
                )
              : [payload];
            if (rawEvents.length === 0) {
              return jsonResponse({ ok: true, provider, processed: 0, eventType: "empty" });
            }
            const nowMs = clock.now();
            let processed = 0;
            let ignoredCount = 0;
            let lastEventType = "delivered";
            let breakersDirty = false;
            let suppressionDirty = false;
            const processedEvents: string[] = [];

            for (const ev of rawEvents) {
              const rawEventType =
                typeof ev.type === "string" && ev.type.trim()
                  ? ev.type
                  : typeof ev.RecordType === "string" && ev.RecordType.trim()
                    ? ev.RecordType
                    : typeof ev.event === "string" && ev.event.trim()
                      ? ev.event
                      : "delivered";
              const eventType = rawEventType.trim().toLowerCase();
              const dataObj =
                ev.data && typeof ev.data === "object" && !Array.isArray(ev.data)
                  ? (ev.data as Record<string, unknown>)
                  : ev;
              const inboundEmail = eventType.includes("repl") || eventType === "email.received" || eventType.includes("ooo");
              const delivered = eventType === "email.delivered" || eventType === "delivered" || eventType === "delivery";
              const isClick = eventType.includes("click");
              const receiptOnly = delivered || isClick || eventType === "email.sent" || eventType === "email.opened" || eventType === "open";
              const from = dataObj.from ?? dataObj.From ?? dataObj.fromEmail ?? dataObj.sender;
              const senderEmail = singleEmailMailbox(from) ?? null;
              const to: unknown = Array.isArray(dataObj.to) ? dataObj.to[0] : dataObj.to;
              const deliveryRecipient = singleEmailMailbox(to ?? dataObj.Recipient ?? dataObj.Email ?? dataObj.email) ?? null;
              const emailSubject = typeof dataObj.subject === "string" ? dataObj.subject : "";
              const emailText =
                typeof dataObj.text === "string"
                  ? dataObj.text
                  : typeof dataObj.TextBody === "string"
                    ? dataObj.TextBody
                    : typeof dataObj.body === "string"
                      ? dataObj.body
                      : typeof dataObj.snippet === "string"
                        ? dataObj.snippet
                        : "";
              const recipientEmail = inboundEmail && (from !== undefined || emailText.trim() || emailSubject.trim() || eventType === "email.received")
                ? senderEmail
                : deliveryRecipient;
              if (inboundEmail && !recipientEmail) {
                ignoredCount += 1;
                continue;
              }
              const messageId =
                typeof dataObj.email_id === "string" && dataObj.email_id.trim()
                  ? dataObj.email_id.trim()
                  : typeof dataObj.sg_message_id === "string" && dataObj.sg_message_id.trim()
                    ? dataObj.sg_message_id.trim()
                    : typeof dataObj.MessageID === "string" && dataObj.MessageID.trim()
                      ? dataObj.MessageID.trim()
                      : typeof dataObj.message_id === "string" && dataObj.message_id.trim()
                        ? dataObj.message_id.trim()
                        : null;
              if (messageId?.startsWith("gmail:operator-confirmed:")) {
                ignoredCount += 1;
                continue;
              }
              const bounceObj =
                dataObj.bounce && typeof dataObj.bounce === "object" && !Array.isArray(dataObj.bounce)
                  ? (dataObj.bounce as Record<string, unknown>)
                  : null;
              const rawBounceSubType =
                (typeof bounceObj?.type === "string" && bounceObj.type.trim() ? bounceObj.type : "") ||
                (typeof dataObj.Type === "string" && dataObj.Type.trim() ? dataObj.Type : "") ||
                (typeof dataObj.bounce_type === "string" && dataObj.bounce_type.trim() ? dataObj.bounce_type : "") ||
                (typeof dataObj.bounceType === "string" && dataObj.bounceType.trim() ? dataObj.bounceType : "") ||
                (typeof ev.bounce_type === "string" && ev.bounce_type.trim() ? ev.bounce_type : "") ||
                (typeof dataObj.type === "string" && dataObj.type.trim() ? dataObj.type : "");
              const bounceDetailSubType =
                typeof bounceObj?.subType === "string" ? bounceObj.subType.trim().toLowerCase() : "";
              const bounceSubType = rawBounceSubType.trim().toLowerCase();
              const bounceType = rawBounceSubType.trim() || null;
              const dsnCode =
                typeof dataObj.dsn_code === "string"
                  ? dataObj.dsn_code
                  : typeof dataObj.dsnCode === "string"
                    ? dataObj.dsnCode
                    : null;
              const emailHeaders =
                dataObj.headers && typeof dataObj.headers === "object" && !Array.isArray(dataObj.headers)
                  ? (dataObj.headers as Record<string, string | undefined>)
                  : null;
              const emailClassified = classifyInboundMessage({
                channel: "email",
                eventType,
                subject: receiptOnly ? "" : emailSubject,
                text: receiptOnly ? "" : emailText,
                from: typeof dataObj.from === "string" ? dataObj.from : recipientEmail,
                bounceType,
                dsnCode,
                headers: emailHeaders,
              });

              const replyText = emailClassified.cleanedText;
              const isOoo = emailClassified.isOoo;
              const isSoftBounce =
                emailClassified.isSoftBounce ||
                eventType === "email.delivery_delayed" ||
                eventType.includes("delivery_delayed") ||
                eventType.includes("soft") ||
                eventType === "deferred" ||
                eventType === "email.deferred" ||
                bounceSubType.includes("soft") ||
                bounceSubType === "transient" ||
                bounceSubType === "temporary" ||
                bounceDetailSubType === "mailboxfull";
              const isHardBounce =
                !isSoftBounce &&
                (emailClassified.isHardBounce ||
                  eventType.includes("bounce") ||
                  eventType === "dropped" ||
                  eventType === "email.dropped");
              const isMinorSignal = emailClassified.isMinor;
              const isComplaint =
                !isOoo && (eventType.includes("complain") || eventType.includes("spam"));
              const isUnsubscribe =
                !isOoo &&
                (eventType === "unsubscribe" ||
                  eventType === "group_unsubscribe" ||
                  eventType.includes("unsubscribe") ||
                  (eventType === "subscriptionchange" && dataObj.SuppressSending !== false) ||
                  emailClassified.isHardStop);
              const isSoftDecline = !isOoo && !isUnsubscribe && !isComplaint && emailClassified.isSoftDecline;
              const isObjection = !isOoo && emailClassified.isObjection;
              const isReply =
                !isOoo &&
                !isSoftBounce &&
                !isHardBounce &&
                !isMinorSignal &&
                !isComplaint &&
                !isUnsubscribe &&
                !isSoftDecline &&
                !isObjection &&
                (eventType.includes("repl") || eventType === "email.received" || emailClassified.isPositive);
              const isDelivered =
                delivered &&
                !isHardBounce &&
                !isSoftBounce &&
                !isComplaint &&
                !isUnsubscribe;

              const replySender = isReply ? (inboundEmail ? recipientEmail : senderEmail) : null;
              const replyMinor = Boolean(isReply && replyText.trim() && detectUnderageText(replyText).isMinor);
              const replyStop = Boolean(
                isReply &&
                  replyText.trim() &&
                  (isGlobalOptOutText(replyText) ||
                    isOutreachRefusalText(replyText) ||
                    isBareNoRefusalText(replyText)),
              );

              let softBounceEscalated = false;
              if (isSoftBounce && recipientEmail) {
                const sbHash = keyedContactHash("email", recipientEmail.toLowerCase(), env) ?? recipientEmail.toLowerCase();
                const sb = compliance.recordSoftBounce(sbHash);
                softBounceEscalated = sb.shouldSuppress;
                compliance.recordHttpOutcome(`paid:email:${provider}`, {
                  ok: false,
                  status: 451,
                  hardBounce: softBounceEscalated,
                  spamComplaint: false,
                  stopped: false,
                });
                if (softBounceEscalated) {
                  breakersDirty = true;
                  await suppressContactCrossChannel({
                    contactHashes: [sbHash],
                    email: recipientEmail,
                    reason: "soft_bounce_threshold_webhook",
                    sourceChannel: provider,
                    isMinor: false,
                    markStopped: false,
                  });
                  suppressionDirty = true;
                }
              } else if (!isOoo && !isSoftBounce) {
                compliance.recordHttpOutcome(`paid:email:${provider}`, {
                  ok: !isHardBounce && !isComplaint,
                  status: isHardBounce || isComplaint ? 550 : 200,
                  hardBounce: isHardBounce,
                  spamComplaint: isComplaint,
                  stopped: isComplaint || isUnsubscribe || replyStop || replyMinor || isMinorSignal,
                });
                if (isHardBounce || isComplaint || isUnsubscribe || replyStop || replyMinor || isMinorSignal) {
                  breakersDirty = true;
                }
              }

              const emailHash = recipientEmail
                ? (keyedContactHash("email", recipientEmail.toLowerCase(), env) ?? recipientEmail.toLowerCase())
                : null;
              if (recipientEmail && emailHash && (isHardBounce || isComplaint || isUnsubscribe || isMinorSignal || isSoftDecline)) {
                const suppressReason = isMinorSignal
                  ? "email_minor_signal_webhook"
                  : isComplaint
                    ? "spam_complaint_webhook"
                    : isUnsubscribe
                      ? "unsubscribe_webhook"
                      : isSoftDecline
                        ? "soft_decline_webhook"
                        : eventType === "dropped" || eventType === "email.dropped"
                          ? "dropped_email_webhook"
                          : "hard_bounce_webhook";
                await suppressContactCrossChannel({
                  contactHashes: [emailHash],
                  email: recipientEmail,
                  reason: suppressReason,
                  sourceChannel: provider,
                  isMinor: isMinorSignal,
                  markStopped: isComplaint || isUnsubscribe || isMinorSignal || isSoftDecline,
                });
                if (isMinorSignal) {
                  analytics.recordSafetyViolation("teen_violation");
                }
                if (isSoftDecline) {
                  const vips = await opts.store.listVipProspects({ status: "invited", limit: 500 }).catch(() => []);
                  for (const vip of vips) {
                    if (vip.contactEmail?.trim().toLowerCase() === recipientEmail.toLowerCase()) {
                      await opts.store.updateVipProspect(vip.id, { status: "declined" }).catch(() => undefined);
                    }
                  }
                }
                suppressionDirty = true;
              }
              if (replySender && (replyStop || replyMinor)) {
                const rHash = keyedContactHash("email", replySender.toLowerCase(), env) ?? replySender.toLowerCase();
                await suppressContactCrossChannel({
                  contactHashes: [rHash],
                  email: replySender,
                  reason: replyMinor ? "email_reply_minor_signal" : "email_reply_stop_or_refusal",
                  sourceChannel: provider,
                  isMinor: replyMinor,
                  markStopped: true,
                });
                if (replyMinor) {
                  analytics.recordSafetyViolation("teen_violation");
                }
                suppressionDirty = true;
              }

              let resolvedAppId = parseBrandAppId(ev.appId ?? ev.app ?? payload.appId ?? payload.app, "ntwrk");
              let resolvedCity =
                typeof ev.city === "string" && ev.city.trim()
                  ? ev.city.trim().toLowerCase()
                  : typeof payload.city === "string" && payload.city.trim()
                    ? payload.city.trim().toLowerCase()
                    : "nyc";
              let resolvedCampaignId: string | undefined =
                typeof ev.campaignId === "string" && ev.campaignId.trim()
                  ? ev.campaignId.trim()
                  : typeof dataObj.campaignId === "string" && dataObj.campaignId.trim()
                    ? dataObj.campaignId.trim()
                    : undefined;
              let foundOutreachId: string | undefined;
              let foundOutreach: OutreachMessage | null = null;
              if (messageId) {
                let found = await opts.store.getOutreachMessageByExternalRef(messageId);
                if (!found && messageId.includes(".")) {
                  const baseMsgId = messageId.split(".")[0];
                  if (baseMsgId) {
                    found = await opts.store.getOutreachMessageByExternalRef(baseMsgId);
                  }
                }
                if (found) {
                  foundOutreach = found;
                  foundOutreachId = found.id;
                  resolvedCampaignId = found.campaignId;
                  const foundCamp = await opts.store.getCampaign(found.campaignId);
                  if (foundCamp) {
                    if (foundCamp.appId !== "all") resolvedAppId = foundCamp.appId;
                    resolvedCity = foundCamp.city;
                  }
                  const nextStatus =
                    isHardBounce || softBounceEscalated
                      ? "bounced"
                      : isReply && !replyStop && !replyMinor
                        ? "replied"
                        : isDelivered
                          ? "delivered"
                          : found.status;
                  if (nextStatus !== found.status && !found.gmailRecipient) {
                    await opts.store.updateOutreachStatus(found.id, nextStatus, found.externalRef);
                  }
                }
              }

              if (isComplaint || isUnsubscribe || replyStop || replyMinor) {
                await incrementBanditStopForCampaign({
                  campaignId: resolvedCampaignId ?? null,
                  channel: foundOutreach?.channel ?? "email",
                  contactHashes: [emailHash, recipientEmail, replySender],
                });
              }
              if (isObjection) {
                const rendered = renderSocialPlaybookReply("operator", "linkedin", replyText);
                await opts.store
                  .recordOperatorAudit({
                    actor: `webhook:${provider}`,
                    action: "email_objection_reply_prepared",
                    targetType: "outreach",
                    targetId: foundOutreachId ?? messageId ?? provider,
                    detail: {
                      objectionKey: emailClassified.objectionKey ?? rendered.objection,
                      disclosedAi: rendered.disclosedAi,
                      includesLink: rendered.includesLink,
                    },
                  })
                  .catch(() => undefined);
              }
              if (isReply && (replySender ?? recipientEmail) && !replyStop && !replyMinor) {
                await reconcileInboundReply({
                  senderEmail: replySender ?? recipientEmail,
                  channel: foundOutreach?.channel ?? "email",
                  text: replyText,
                  isReadyToJoin: emailClassified.isReadyToJoin,
                  existing: foundOutreach,
                  fallbackCampaignId: resolvedCampaignId,
                  replyText,
                  city: resolvedCity,
                });
              }

              const { dayOfWeek, hour } = toCityLocalDayHour(nowMs, resolvedCity);
              analytics.ingestOutreachTelemetry(
                {
                  occurredAt: nowMs,
                  appId: resolvedAppId,
                  city: resolvedCity,
                  channel: "email",
                  campaignId: resolvedCampaignId,
                  localDayOfWeek: dayOfWeek,
                  localHour: hour,
                  sent: 0,
                  delivered: isDelivered ? 1 : 0,
                  clicked: isClick ? 1 : 0,
                  replied: isReply && !replyStop && !replyMinor ? 1 : 0,
                  converted: 0,
                  stopped: isComplaint || isUnsubscribe || replyStop || replyMinor ? 1 : 0,
                  bounced: isHardBounce || softBounceEscalated ? 1 : 0,
                  rateLimited429: 0,
                },
                foundOutreachId,
              );
              processed += 1;
              lastEventType = eventType;
              processedEvents.push(eventType);
              eventHub.publish("outreach", {
                action: "webhook_email",
                provider,
                eventType,
                classification: emailClassified.kind,
              });
            }

            if (suppressionDirty) {
              await compliance.persistState(opts.store).catch(() => undefined);
            } else if (breakersDirty) {
              await compliance.persistBreakers(opts.store).catch(() => undefined);
            }
            if (processed === 0 && ignoredCount > 0) {
              return jsonResponse({ ok: true, ignored: true });
            }
            return jsonResponse({ ok: true, provider, eventType: lastEventType, processed, events: processedEvents });
          }

          const socialWebhookMatch = /^\/api\/webhooks\/social\/([^/]+)$/.exec(path);
          if (socialWebhookMatch?.[1]) {
            const platform = decodeURIComponent(socialWebhookMatch[1]).toLowerCase();
            const sigHeader = request.headers.get("x-webhook-signature");
            if (!verifyWebhookHmac(rawText, sigHeader, env.MARKETING_WEBHOOK_SECRET, deployedEnv)) {
              return jsonResponse({ error: "Invalid webhook signature" }, 401);
            }
            const socialData =
              payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)
                ? (payload.data as Record<string, unknown>)
                : payload;
            const hasExplicitEventType =
              typeof payload.eventType === "string" ||
              typeof payload.event === "string" ||
              typeof payload.type === "string";
            const rawEvent =
              typeof payload.eventType === "string" && payload.eventType.trim()
                ? payload.eventType.trim().toLowerCase()
                : typeof payload.event === "string" && payload.event.trim()
                  ? payload.event.trim().toLowerCase()
                  : typeof payload.type === "string" && payload.type.trim()
                    ? payload.type.trim().toLowerCase()
                    : "";
            const eventType = rawEvent || "dm_reply";
            const text =
              typeof payload.body === "string"
                ? payload.body
                : typeof payload.text === "string"
                  ? payload.text
                  : typeof socialData.text === "string"
                    ? socialData.text
                    : typeof socialData.message === "string"
                      ? socialData.message
                      : "";
            const senderHandle =
              typeof payload.senderHandle === "string" && payload.senderHandle.trim()
                ? payload.senderHandle.trim()
                : typeof payload.from_handle === "string" && payload.from_handle.trim()
                  ? payload.from_handle.trim()
                  : typeof socialData.from_handle === "string" && socialData.from_handle.trim()
                    ? socialData.from_handle.trim()
                    : typeof payload.handle === "string" && payload.handle.trim()
                      ? payload.handle.trim()
                      : typeof socialData.handle === "string" && socialData.handle.trim()
                        ? socialData.handle.trim()
                        : typeof socialData.toHandle === "string" && socialData.toHandle.trim()
                          ? socialData.toHandle.trim()
                          : typeof payload.sender === "string" && payload.sender.trim()
                            ? payload.sender.trim()
                            : "";
            const senderEmail =
              typeof payload.email === "string" && payload.email.includes("@")
                ? payload.email.trim().toLowerCase()
                : typeof socialData.email === "string" && socialData.email.includes("@")
                  ? socialData.email.trim().toLowerCase()
                  : null;
            const normalizedHandle =
              platform === "linkedin"
                ? normalizeLinkedinSlug(senderHandle) ?? senderHandle.trim().replace(/^@+/, "")
                : senderHandle.trim().replace(/^@+/, "");
            const qualifiedHandle = `${platform}:${normalizedHandle}`;
            const socialAppId = parseBrandAppId(payload.appId ?? payload.app, "ntwrk");
            const socialCity = typeof payload.city === "string" && payload.city.trim()
              ? payload.city.trim().toLowerCase()
              : "nyc";
            const campaignId =
              typeof payload.campaignId === "string" && payload.campaignId.trim()
                ? payload.campaignId.trim()
                : null;
            const socialCampaignId = campaignId;
            const inboundChannel: InboundChannel =
              platform === "hinge" || platform === "bumble" || platform === "tinder" || platform === "bumble_bff"
                ? "dating"
                : "social";
            const classified = classifyInboundMessage({
              channel: inboundChannel,
              appId: socialAppId,
              eventType: rawEvent,
              text,
              from: normalizedHandle || senderEmail,
            });
            const isSpamReport = eventType === "spam_report" || eventType === "spam" || eventType === "report_spam";
            const isConnectionAccepted =
              eventType === "connection_accepted" ||
              eventType === "connection.accepted" ||
              eventType === "invitation.accepted";
            const isInvitationAccepted = isConnectionAccepted;
            const isConnectionDeclined =
              eventType === "connection_declined" || eventType === "connection.declined";
            const isMinorSignal = classified.isMinor || (text.length > 0 && detectUnderageText(text).isMinor);
            const isOoo = classified.isOoo;
            const isHostile = classified.isHostileReport || isSpamReport;
            const isRefusal =
              !isOoo &&
              text.length > 0 &&
              (isOutreachRefusalText(text) || isBareNoRefusalText(text));
            const isStop =
              !isOoo &&
              (classified.isHardStop ||
                isGlobalOptOutText(text) ||
                isRefusal ||
                isSpamReport ||
                isConnectionDeclined ||
                eventType === "stop");
            const isSoftDecline = !isOoo && !isStop && classified.isSoftDecline;
            const isObjection = !isOoo && !isStop && classified.isObjection;
            const isPositive = !isOoo && !isStop && (classified.isPositive || isInvitationAccepted);
            const nowMs = clock.now();
            const hasValidHandle =
              normalizedHandle.length > 0 && normalizedHandle.toLowerCase() !== "unknown";
            const qualifiedHash = hasValidHandle
              ? (keyedContactHash("handle", qualifiedHandle, env) ?? qualifiedHandle)
              : null;
            const bareHash = hasValidHandle
              ? (keyedContactHash("handle", normalizedHandle, env) ?? normalizedHandle)
              : null;
            const legacyQualifiedHash =
              hasValidHandle && senderHandle !== normalizedHandle
                ? keyedContactHash("handle", `${platform}:${senderHandle}`, env)
                : null;
            const contactHashes = hasValidHandle
              ? Array.from(
                  new Set([
                    ...canonicalContactHashes("handle", senderHandle || normalizedHandle, env, platform),
                    ...[qualifiedHash, bareHash, legacyQualifiedHash].filter((v): v is string => Boolean(v)),
                  ]),
                )
              : [];
            const suppressHashes = contactHashes;
            const primaryHandleHash = contactHashes[0] ?? qualifiedHash;
            const interactionHash =
              qualifiedHash ??
              (senderEmail ? keyedContactHash("email", senderEmail, env) : null) ??
              `social:${platform}:anon`;
            const storedSocialPlatform:
              | (typeof CANONICAL_OUTREACH_PLATFORMS)[number]
              | "email"
              | "discord"
              | "gmail_local" =
              platform === "discord" || platform === "email" || platform === "gmail_local"
                ? platform
                : CANONICAL_OUTREACH_PLATFORMS.includes(
                      platform as (typeof CANONICAL_OUTREACH_PLATFORMS)[number],
                    )
                  ? (platform as (typeof CANONICAL_OUTREACH_PLATFORMS)[number])
                  : "x";

            let breakerTripped = false;
            if (isHostile) {
              const hostileOutcome = classified.hostileOutcome ?? "reported";
              await opts.store
                .recordPlatformInteraction({
                  campaignId,
                  platform: storedSocialPlatform,
                  channelAccountId: null,
                  contactHash: interactionHash,
                  direction: "inbound",
                  interactionKind: rawEvent || "hostile_report",
                  reportRiskScore: hostileOutcome === "reported" ? 100 : 60,
                  outcome: hostileOutcome,
                })
                .catch(() => undefined);
              if (hostileOutcome === "reported" || isSpamReport) {
                if (isSpamReport) {
                  const snap = compliance.recordSocialSpamReport(platform);
                  breakerTripped = snap.state === "open";
                } else {
                  compliance.recordHttpOutcome(`social:${platform}`, {
                    ok: false,
                    status: 429,
                    spamComplaint: true,
                  });
                }
                if (hasValidHandle) {
                  await suppressContactCrossChannel({
                    contactHashes,
                    handle: senderHandle || normalizedHandle,
                    platform,
                    email: senderEmail,
                    phoneE164: typeof payload.phone === "string" ? payload.phone : null,
                    reason: isSpamReport ? "social_spam_report" : `social_${rawEvent || "reported"}`,
                    sourceChannel: platform,
                    isMinor: false,
                    markStopped: true,
                  });
                }
                await incrementBanditStopForCampaign({
                  campaignId,
                  channel: platform,
                  contactHashes: suppressHashes,
                });
                await compliance.persistState(opts.store).catch(() => undefined);
              }
            } else if ((isStop || isMinorSignal || isSoftDecline) && hasValidHandle) {
              const reason = isMinorSignal
                ? "social_minor_signal"
                : isConnectionDeclined
                  ? "social_connection_declined"
                  : isSoftDecline
                    ? "social_soft_decline"
                    : isRefusal
                      ? "social_polite_refusal"
                      : "social_stop_webhook";
              await suppressContactCrossChannel({
                contactHashes,
                handle: senderHandle || normalizedHandle,
                platform,
                email: senderEmail,
                phoneE164: typeof payload.phone === "string" ? payload.phone : null,
                reason,
                sourceChannel: platform,
                isMinor: isMinorSignal,
                markStopped: true,
              });
              await opts.store
                .recordPlatformInteraction({
                  campaignId,
                  platform: storedSocialPlatform,
                  channelAccountId: null,
                  contactHash: interactionHash,
                  direction: "inbound",
                  interactionKind: isMinorSignal ? "minor_disclosure" : isSoftDecline ? "soft_decline" : "stop",
                  reportRiskScore: isMinorSignal ? 100 : isStop ? 80 : 25,
                  outcome: isSoftDecline ? "declined" : "stopped",
                })
                .catch(() => undefined);
              if (isStop || isMinorSignal) {
                compliance.recordHttpOutcome(`social:${platform}`, { ok: true, stopped: true });
              }
              if (isMinorSignal) {
                analytics.recordSafetyViolation("teen_violation");
              }
              if (isStop || isMinorSignal) {
                await incrementBanditStopForCampaign({
                  campaignId,
                  channel: platform,
                  contactHashes: suppressHashes,
                });
              }
              await compliance.persistState(opts.store).catch(() => undefined);
            } else if (isObjection) {
              const rendered = renderSocialPlaybookReply("operator", "x", text);
              await opts.store
                .recordPlatformInteraction({
                  campaignId,
                  platform: storedSocialPlatform,
                  channelAccountId: null,
                  contactHash: interactionHash,
                  direction: "inbound",
                  interactionKind: "objection_reply",
                  reportRiskScore: 15,
                  outcome: "declined",
                })
                .catch(() => undefined);
              await opts.store
                .recordOperatorAudit({
                  actor: `webhook:${platform}`,
                  action: "social_objection_reply_prepared",
                  targetType: "social",
                  targetId: interactionHash,
                  detail: {
                    platform,
                    objectionKey: classified.objectionKey ?? rendered.objection,
                    disclosedAi: rendered.disclosedAi,
                  },
                })
                .catch(() => undefined);
            } else if (!isOoo && (isPositive || text.length > 0)) {
              await opts.store
                .recordPlatformInteraction({
                  campaignId,
                  platform: storedSocialPlatform,
                  channelAccountId: null,
                  contactHash: interactionHash,
                  direction: "inbound",
                  interactionKind: isInvitationAccepted ? "invitation_accepted" : "reply",
                  reportRiskScore: 0,
                  outcome: isPositive ? "replied_positive" : "sent",
                })
                .catch(() => undefined);
              if (isPositive) {
                await reconcileInboundReply({
                  senderEmail,
                  senderHandle: normalizedHandle,
                  channel: platform,
                  text,
                  isReadyToJoin: classified.isReadyToJoin,
                  existing: null,
                  fallbackCampaignId: campaignId ?? undefined,
                });
              }
            }

            let connectionAdvanced = false;
            let enrichedEmail: string | null = null;
            let objectionKey: string | null = null;
            let autoReplyText: string | null = null;
            let autoReplyDispatched = false;
            let intakeRecorded = false;

            if (isConnectionAccepted && hasValidHandle && primaryHandleHash) {
              connectionAdvanced = true;
              await opts.store
                .recordPlatformInteraction({
                  campaignId: socialCampaignId,
                  platform: storedSocialPlatform,
                  channelAccountId: null,
                  contactHash: primaryHandleHash,
                  direction: "inbound",
                  interactionKind: "connection_accepted",
                  reportRiskScore: 0,
                  outcome: "replied_positive",
                })
                .catch(() => undefined);
              if (platform === "linkedin") {
                const linkedinUrl = `https://www.linkedin.com/in/${normalizedHandle}`;
                const enriched = await apolloAdapter
                  .enrichPerson({
                    linkedinUrl,
                    campaignId: socialCampaignId ?? undefined,
                    city: socialCity,
                  })
                  .catch(() => null);
                if (enriched?.ok && enriched.person?.workEmail) {
                  enrichedEmail = enriched.person.workEmail;
                }
              }
            } else if (!isStop && !isMinorSignal && !isHostile && !isOoo && hasValidHandle && text.trim().length > 0) {
              objectionKey = matchSocialObjection(text, socialAppId);
              const personaForApp =
                socialAppId === "slop"
                  ? "sloane"
                  : socialAppId === "peon"
                    ? "peon"
                    : socialAppId === "friends"
                      ? "venn"
                      : "operator";
              const playbookChannel: SocialPlaybookChannel =
                platform === "linkedin" || platform === "instagram" || platform === "reddit"
                  ? platform
                  : "x";
              if (objectionKey && objectionKey !== "opt_out_stop" && objectionKey !== "underage_or_minor") {
                const rendered = renderSocialPlaybookReply(personaForApp, playbookChannel, text);
                autoReplyText = rendered.reply;
                if (
                  (platform === "x" ||
                    platform === "instagram" ||
                    platform === "reddit" ||
                    platform === "linkedin" ||
                    platform === "discord") &&
                  (resolveMockBaseUrl(env) !== null || env.MARKETING_LIVE_SEND === "1")
                ) {
                  const replyReceipt = await socialAdapters
                    .dispatch({
                      platform,
                      action: "dm",
                      text: rendered.reply,
                      recipientHandle: normalizedHandle,
                      isDm: true,
                      hasRecordedConsent: true,
                      campaignId: socialCampaignId ?? undefined,
                      idempotencyKey: `social-auto-reply:${platform}:${normalizedHandle}:${nowMs}`,
                    })
                    .catch(() => null);
                  autoReplyDispatched = Boolean(replyReceipt?.ok);
                }
              }
              const scored = await intakeBridge
                .scoreAndRecordCandidate({
                  campaignId: socialCampaignId,
                  city: socialCity,
                  targetAppId: socialAppId,
                  sourcePlatform: platform,
                  contactIdentifier: `${platform}:${normalizedHandle}`,
                  identifierKind: "handle",
                  statedAge: null,
                  replyOrBioText: text,
                  explicitPositiveSignal: objectionKey === "ready_to_join" || (objectionKey === null && isPositive),
                  persist: true,
                })
                .catch(() => null);
              intakeRecorded = Boolean(scored?.candidate);
            }

            const { dayOfWeek, hour } = toCityLocalDayHour(nowMs, socialCity);
            analytics.ingestOutreachTelemetry({
              occurredAt: nowMs,
              appId: socialAppId,
              city: socialCity,
              channel: platform,
              localDayOfWeek: dayOfWeek,
              localHour: hour,
              sent: 0,
              delivered: 0,
              clicked: 0,
              replied: isOoo || isStop || isMinorSignal || isHostile || isSoftDecline || isObjection ? 0 : 1,
              converted: 0,
              stopped: isStop || isMinorSignal || (isHostile && classified.hostileOutcome === "reported") ? 1 : 0,
              bounced: 0,
              rateLimited429: 0,
            });
            eventHub.publish("outreach", {
              action: "webhook_social",
              platform,
              eventType,
              classification: classified.kind,
              isStop: isStop || isMinorSignal,
              isMinor: isMinorSignal,
              isSpamReport,
              breakerTripped,
              connectionAdvanced,
            });
            return jsonResponse({
              ok: true,
              platform,
              ...(hasExplicitEventType ? { eventType } : {}),
              isStop: isStop || isMinorSignal,
              ...(isMinorSignal ? { isMinor: true } : {}),
              ...(isSpamReport ? { isSpamReport: true, breakerTripped } : {}),
              ...(connectionAdvanced ? { connectionAdvanced: true, enrichedEmail } : {}),
              ...(objectionKey ? { objection: objectionKey, autoReplyText, autoReplyDispatched } : {}),
              ...(hasExplicitEventType && intakeRecorded ? { intakeRecorded: true } : {}),
              ...(isOoo ? { isOoo: true } : {}),
              ...(isHostile ? { hostileOutcome: classified.hostileOutcome } : {}),
            });
          }

          if (path === "/api/webhooks/network-attribution" || path === "/api/webhooks/attribution") {
            const sigHeader =
              request.headers.get("x-network-attribution-signature") ??
              request.headers.get("x-attribution-signature") ??
              request.headers.get("x-webhook-signature");
            const authHeader = request.headers.get("authorization");
            const expectedBearer = (env.MARKETING_ATTRIBUTION_TOKEN ?? env.MARKETING_TOKEN)?.trim();
            const bearerOk =
              Boolean(expectedBearer) &&
              Boolean(authHeader) &&
              authHeader!.startsWith("Bearer ") &&
              (() => {
                const supplied = Buffer.from(authHeader!.slice("Bearer ".length).trim(), "utf8");
                const target = Buffer.from(expectedBearer!, "utf8");
                return supplied.length === target.length && timingSafeEqual(supplied, target);
              })();
            const secret = env.MARKETING_ATTRIBUTION_SECRET ?? env.MARKETING_WEBHOOK_SECRET;
            const hmacOk = verifyWebhookHmac(rawText, sigHeader, secret, deployedEnv);
            if (!hmacOk && !bearerOk) {
              return jsonResponse({ error: "Invalid network attribution signature" }, 401);
            }
            if (payload.isAdultVerified !== true) {
              return jsonResponse({ ok: true, ignored: "not_adult_verified" });
            }
            const rawApp = payload.app ?? payload.appId ?? "ntwrk";
            const appId = parseBrandAppId(rawApp, "ntwrk");
            if (appId !== rawApp) return jsonResponse({ error: "Invalid attribution app" }, 400);
            const member = payload.memberIdHash ?? payload.memberId;
            const memberId = typeof member === "string" ? member.trim() : "";
            const at = typeof payload.at === "string" ? Date.parse(payload.at) : payload.at;
            const occurredAt = typeof at === "number" && Number.isFinite(at) && at <= clock.now() ? at : clock.now();
            const attrObj =
              payload.attribution && typeof payload.attribution === "object" && !Array.isArray(payload.attribution)
                ? (payload.attribution as Record<string, unknown>)
                : {};
            const qrBatchCode =
              (typeof attrObj.qrCode === "string" && attrObj.qrCode.trim()) ||
              (typeof attrObj.qrBatch === "string" && attrObj.qrBatch.trim()) ||
              null;
            const utmCampaign =
              typeof attrObj.utmCampaign === "string" && attrObj.utmCampaign.trim()
                ? attrObj.utmCampaign.trim()
                : null;
            const utmSource =
              typeof attrObj.utmSource === "string" && attrObj.utmSource.trim()
                ? attrObj.utmSource.trim()
                : null;
            const utmMedium =
              typeof attrObj.utmMedium === "string" && attrObj.utmMedium.trim()
                ? attrObj.utmMedium.trim()
                : null;
            const desireLaneRaw =
              typeof attrObj.desireLane === "string" && attrObj.desireLane.trim()
                ? attrObj.desireLane.trim()
                : null;
            const rawCity =
              (typeof payload.city === "string" && payload.city.trim()) ||
              (typeof attrObj.city === "string" && attrObj.city.trim()) ||
              "nyc";
            const city = rawCity.toLowerCase();
            const rawEventKind =
              typeof payload.eventKind === "string" && payload.eventKind.trim()
                ? payload.eventKind.trim().toLowerCase()
                : "signup_verified_adult";
            const allowedT3Kinds = new Set([
              "signup_verified_adult",
              "onboarding_completed",
              "first_proposal_received",
              "first_match_accepted",
              "irl_meeting_confirmed",
              "second_meetup_retained",
              "intro_or_hire_unlocked",
              "t3_match_verified",
            ]);
            const isExternalConversion = rawEventKind === "external_prospect_converted";
            if (!isExternalConversion && !allowedT3Kinds.has(rawEventKind)) {
              return jsonResponse({ error: "Invalid attribution event" }, 400);
            }
            const resolvedEventKind = (isExternalConversion ? "signup_verified_adult" : rawEventKind) as
              | "signup_verified_adult"
              | "onboarding_completed"
              | "first_proposal_received"
              | "first_match_accepted"
              | "irl_meeting_confirmed"
              | "second_meetup_retained"
              | "intro_or_hire_unlocked"
              | "t3_match_verified";
            const rawDedupe =
              (typeof payload.dedupeKey === "string" && payload.dedupeKey.trim()) ||
              request.headers.get("x-idempotency-key")?.trim() ||
              "";
            const dedupeKey = "net-attr:" + createHash("sha256")
              .update(JSON.stringify([appId, rawEventKind, rawDedupe || memberId || rawText])).digest("hex");
            const activeCampaigns = (await opts.store.listCampaigns({ status: "active", limit: 50 }))
              .filter(c => c.appId === appId || c.appId === "all");
            const matchedCampaign = utmCampaign
              ? activeCampaigns.find(c => c.id === utmCampaign || c.slug.toLowerCase() === utmCampaign.toLowerCase())
              : activeCampaigns.find(c => c.city.toLowerCase() === city);
            const campaignId = matchedCampaign?.id ?? null;

            let armId: string | null = null;
            if (campaignId && typeof opts.store.listBanditArms === "function") {
              const arms = await opts.store.listBanditArms(campaignId);
              const matchedArm =
                (utmSource
                  ? arms.find((a) => a.armKey === utmSource || a.track === utmSource)
                  : undefined) ??
                resolveBanditArmForChannel(arms, {
                  channel: utmSource ?? utmMedium ?? null,
                  qrBatchCode,
                  desireLane: desireLaneRaw,
                  appId,
                }) ??
                arms[0];
              armId = matchedArm?.id ?? null;
            }

            const memberHash = memberId
              ? createHash("sha256").update(JSON.stringify([appId, memberId])).digest("hex").slice(0, 32)
              : "";
            const entrySurface =
              typeof attrObj.entrySurface === "string" && attrObj.entrySurface.trim()
                ? attrObj.entrySurface.trim()
                : isExternalConversion
                  ? "external_matchmaker"
                  : "web";
            const invitedByFriend =
              attrObj.invitedByFriend === true ||
              payload.invitedByFriend === true ||
              entrySurface === "referral" ||
              entrySurface === "bring_a_friend" ||
              utmSource === "bring_a_friend_qr" ||
              utmSource === "friend_referral";

            let replayed = false;
            let banditApplied = false;
            if (campaignId) {
              const attrEv = await opts.store.recordAttributionEvent({
                campaignId,
                armId,
                desireLane: desireLaneRaw,
                qrBatchCode,
                eventKind: resolvedEventKind,
                city,
                appId,
                count: 1,
                dedupeKey,
                metadata: {
                  source: "network_attribution_webhook",
                  occurredAt,
                  sourceEventKind: rawEventKind,
                  ...(isExternalConversion ? { externalProspectConverted: true } : {}),
                  ...(invitedByFriend ? { invitedByFriend: true } : {}),
                  actorKey: memberHash || dedupeKey,
                  memberId: memberHash,
                  channel: qrBatchCode ? "qr" : invitedByFriend ? "referral" : utmSource ?? "network",
                  utmSource: utmSource ?? "",
                  utmMedium: utmMedium ?? "",
                  utmCampaign: utmCampaign ?? "",
                  entrySurface,
                },
              });
              replayed = attrEv.replayed === true;
              if (!replayed) {
                if (qrBatchCode && resolvedEventKind === "signup_verified_adult") {
                  await opts.store.incrementQrBatchStats(qrBatchCode, { verifiedSignups: 1 });
                }
                const applied = await applyAttributionToBandit(opts.store, attrEv, clock).catch(() => false);
                banditApplied = Boolean(applied);
                analytics.invalidateCache();
              } else {
                banditApplied = attrEv.banditApplied === true;
              }
            } else if (isWebhookReplayed(dedupeKey)) {
              replayed = true;
            } else {
              await markWebhookProcessed(dedupeKey);
              const stage = mapAttributionToFunnelStage(resolvedEventKind);
              if (stage) analytics.ingestFunnelEvent({
                eventId: dedupeKey,
                actorKey: memberHash || dedupeKey,
                stage,
                occurredAt,
                isAdultVerified: true,
                appId,
                city,
                channel: qrBatchCode ? "qr" : invitedByFriend ? "referral" : utmSource ?? "network",
              });
            }
            if (!replayed) {
              eventHub.publish("attribution", {
                action: "webhook_network_attribution",
                eventKind: rawEventKind,
                appId,
                city,
                campaignId,
                qrBatchCode,
                dedupeKey,
              });
            }
            return jsonResponse({
              ok: true,
              recorded: !replayed,
              source: "network_attribution",
              eventKind: rawEventKind,
              appId,
              city,
              campaignId,
              dedupeKey,
              banditApplied,
              ...(replayed ? { replayed: true } : {}),
            });
          }

          if (path === "/api/webhooks/dub") {
            const sigHeader = request.headers.get("dub-signature") ?? request.headers.get("x-webhook-signature");
            if (!verifyWebhookHmac(rawText, sigHeader, env.DUB_WEBHOOK_SECRET ?? env.MARKETING_WEBHOOK_SECRET, deployedEnv)) {
              return jsonResponse({ error: "Invalid webhook signature" }, 401);
            }
            const dataObj =
              payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)
                ? (payload.data as Record<string, unknown>)
                : payload;
            const linkObj =
              dataObj.link && typeof dataObj.link === "object" && !Array.isArray(dataObj.link)
                ? (dataObj.link as Record<string, unknown>)
                : null;
            const clickObj =
              dataObj.click && typeof dataObj.click === "object" && !Array.isArray(dataObj.click)
                ? (dataObj.click as Record<string, unknown>)
                : null;
            const batchCode =
              (typeof dataObj.qrBatchCode === "string" && dataObj.qrBatchCode.trim()) ||
              (typeof payload.qrBatchCode === "string" && payload.qrBatchCode.trim()) ||
              (typeof linkObj?.externalId === "string" && linkObj.externalId.trim()) ||
              (typeof linkObj?.key === "string" && linkObj.key.trim()) ||
              (typeof dataObj.key === "string" && dataObj.key.trim()) ||
              (typeof dataObj.slug === "string" && dataObj.slug.trim()) ||
              (typeof payload.slug === "string" && payload.slug.trim()) ||
              null;
            const rawCity =
              typeof dataObj.city === "string"
                ? dataObj.city
                : typeof clickObj?.city === "string"
                  ? clickObj.city
                  : typeof payload.city === "string"
                    ? payload.city
                    : "nyc";
            const city = rawCity.trim().toLowerCase() || "nyc";
            const appId = parseBrandAppId(dataObj.appId ?? payload.appId, "ntwrk");
            const rawCampaignId =
              typeof dataObj.campaignId === "string" && dataObj.campaignId.trim()
                ? dataObj.campaignId.trim()
                : typeof payload.campaignId === "string" && payload.campaignId.trim()
                  ? payload.campaignId.trim()
                  : null;
            const campaignId =
              rawCampaignId ?? (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0]?.id;
            const visitorId =
              (typeof dataObj.visitorId === "string" && dataObj.visitorId) ||
              (typeof clickObj?.id === "string" && clickObj.id) ||
              (typeof payload.visitorId === "string" && payload.visitorId) ||
              `dub-${clock.now()}`;
            const rawDubEventId =
              (typeof payload.id === "string" && payload.id.trim()) ||
              (typeof dataObj.id === "string" && dataObj.id.trim()) ||
              (typeof clickObj?.id === "string" && clickObj.id.trim()) ||
              request.headers.get("x-webhook-id")?.trim() ||
              request.headers.get("svix-id")?.trim() ||
              "";
            const dubDedupeKey = rawDubEventId
              ? `dub:${rawDubEventId}`
              : `dub:sha256:${createHash("sha256").update(rawText).digest("hex").slice(0, 32)}`;
            let dubReplayed = false;
            if (campaignId) {
              const attrEv = await opts.store.recordAttributionEvent({
                campaignId,
                qrBatchCode: batchCode,
                eventKind: batchCode ? "qr_scan" : "link_click",
                city,
                appId,
                count: 1,
                dedupeKey: dubDedupeKey,
                metadata: {
                  source: "dub_webhook",
                  slug: batchCode ?? "",
                  actorKey: visitorId,
                  channel: batchCode ? "qr" : "shortlink",
                },
              });
              dubReplayed = attrEv.replayed === true;
              if (!dubReplayed) {
                if (batchCode) {
                  await opts.store.incrementQrBatchStats(batchCode, { scans: 1 });
                }
                await applyAttributionToBandit(opts.store, attrEv, clock).catch(() => undefined);
                analytics.invalidateCache();
              }
            } else {
              if (batchCode) {
                await opts.store.incrementQrBatchStats(batchCode, { scans: 1 });
              }
              analytics.ingestFunnelEvent({
                eventId: rawDubEventId || `dub-${clock.now()}`,
                actorKey: visitorId,
                stage: "link_click",
                occurredAt: clock.now(),
                appId,
                city,
                channel: batchCode ? "qr" : "shortlink",
                campaignId,
              });
            }
            if (!dubReplayed) {
              eventHub.publish("attribution", { action: "webhook_dub", batchCode, city });
            }
            return jsonResponse({ ok: true, batchCode, city, ...(dubReplayed ? { replayed: true } : {}) });
          }

          if (path === "/api/webhooks/luma") {
            if (!verifyLumaWebhook(rawText, request.headers, env.LUMA_WEBHOOK_SECRET ?? env.MARKETING_WEBHOOK_SECRET, deployedEnv, clock.now())) {
              return jsonResponse({ error: "Invalid webhook signature" }, 401);
            }
            const dataObj =
              payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)
                ? (payload.data as Record<string, unknown>)
                : payload;
            const eventObj =
              dataObj.event && typeof dataObj.event === "object" && !Array.isArray(dataObj.event)
                ? (dataObj.event as Record<string, unknown>)
                : null;
            const guestObj =
              dataObj.guest && typeof dataObj.guest === "object" && !Array.isArray(dataObj.guest)
                ? (dataObj.guest as Record<string, unknown>)
                : null;
            const rawCity =
              typeof dataObj.city === "string"
                ? dataObj.city
                : typeof eventObj?.city === "string"
                  ? eventObj.city
                  : typeof payload.city === "string"
                    ? payload.city
                    : "nyc";
            const city = rawCity.trim().toLowerCase() || "nyc";
            const appId = parseBrandAppId(dataObj.appId ?? payload.appId, "friends");
            const rawCampaignId =
              typeof dataObj.campaignId === "string" && dataObj.campaignId.trim()
                ? dataObj.campaignId.trim()
                : typeof payload.campaignId === "string" && payload.campaignId.trim()
                  ? payload.campaignId.trim()
                  : null;
            const campaignId =
              rawCampaignId ?? (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0]?.id;
            const eventId =
              (typeof dataObj.event_api_id === "string" && dataObj.event_api_id) ||
              (typeof eventObj?.api_id === "string" && eventObj.api_id) ||
              (typeof dataObj.eventId === "string" && dataObj.eventId) ||
              (typeof payload.eventId === "string" && payload.eventId) ||
              "";
            const rawGuestId =
              (typeof dataObj.api_id === "string" && dataObj.api_id.trim()) ||
              (typeof dataObj.guest_api_id === "string" && dataObj.guest_api_id.trim()) ||
              (typeof guestObj?.api_id === "string" && guestObj.api_id.trim()) ||
              (typeof dataObj.guestId === "string" && dataObj.guestId.trim()) ||
              (typeof payload.guestId === "string" && payload.guestId.trim()) ||
              "";
            const rawGuestEmail =
              typeof dataObj.user_email === "string" && dataObj.user_email.trim()
                ? dataObj.user_email.trim()
                : typeof dataObj.email === "string" && dataObj.email.trim()
                  ? dataObj.email.trim()
                  : typeof guestObj?.user_email === "string" && guestObj.user_email.trim()
                    ? guestObj.user_email.trim()
                    : typeof guestObj?.email === "string" && guestObj.email.trim()
                      ? guestObj.email.trim()
                      : rawGuestId.includes("@")
                        ? rawGuestId
                        : "";
            const guestId = rawGuestEmail
              ? `guest:${(keyedContactHash("email", rawGuestEmail, env) ?? createHash("sha256").update(rawGuestEmail.toLowerCase()).digest("hex")).slice(0, 24)}`
              : rawGuestId || `luma-${clock.now()}`;
            const rawLumaId =
              (typeof payload.id === "string" && payload.id.trim()) ||
              (typeof dataObj.id === "string" && dataObj.id.trim()) ||
              request.headers.get("x-webhook-id")?.trim() ||
              "";
            const lumaDedupeKey = rawLumaId
              ? `luma:${rawLumaId}`
              : eventId && (rawGuestId || rawGuestEmail)
                ? `luma:${eventId}:${guestId}`
                : `luma:sha256:${createHash("sha256").update(rawText).digest("hex").slice(0, 32)}`;
            let lumaReplayed = false;
            if (campaignId) {
              const attrEv = await opts.store.recordAttributionEvent({
                campaignId,
                eventKind: "cta_triggered",
                city,
                appId,
                count: 1,
                dedupeKey: lumaDedupeKey,
                metadata: {
                  source: "luma_webhook",
                  eventId,
                  actorKey: guestId,
                  channel: "luma",
                },
              });
              lumaReplayed = attrEv.replayed === true;
              if (!lumaReplayed) {
                await applyAttributionToBandit(opts.store, attrEv, clock).catch(() => undefined);
                analytics.invalidateCache();
              }
            } else {
              analytics.ingestFunnelEvent({
                eventId: rawLumaId || `luma-${clock.now()}`,
                actorKey: guestId,
                stage: "cta_triggered",
                occurredAt: clock.now(),
                appId,
                city,
                channel: "luma",
                campaignId,
              });
            }
            let intakeCandidateId: string | null = null;
            if (!lumaReplayed && (rawGuestEmail || rawGuestId)) {
              const eventTitle =
                (typeof eventObj?.name === "string" && eventObj.name.trim()) ||
                (typeof dataObj.event_title === "string" && dataObj.event_title.trim()) ||
                (typeof payload.eventTitle === "string" && payload.eventTitle.trim()) ||
                "The Network Launch Event";
              const rsvpNote =
                (typeof dataObj.note === "string" && dataObj.note.trim()) ||
                (typeof guestObj?.note === "string" && guestObj.note.trim()) ||
                undefined;
              const statedAgeRaw =
                typeof dataObj.statedAge === "number"
                  ? dataObj.statedAge
                  : typeof guestObj?.age === "number"
                    ? guestObj.age
                    : typeof payload.statedAge === "number"
                      ? payload.statedAge
                      : undefined;
              const scored = await scoreLumaRsvpCandidate(intakeBridge, {
                campaignId: campaignId ?? null,
                city,
                targetAppId: appId,
                sourcePlatform: "luma",
                contactIdentifier: rawGuestEmail || rawGuestId,
                identifierKind: rawGuestEmail ? "email" : "handle",
                eventTitle,
                rsvpNote,
                statedAge: statedAgeRaw ?? null,
              }).catch(() => null);
              if (scored?.candidate?.id) {
                intakeCandidateId = scored.candidate.id;
              }
            }
            if (!lumaReplayed) {
              eventHub.publish("attribution", { action: "webhook_luma", city, eventId, guestId, intakeCandidateId });
            }
            return jsonResponse({
              ok: true,
              source: "luma",
              eventId,
              guestId,
              ...(intakeCandidateId ? { intakeCandidateId } : {}),
              ...(lumaReplayed ? { replayed: true } : {}),
            });
          }

          if (path === "/api/webhooks/blooio") {
            const blooioSecret = env.BLOOIO_WEBHOOK_SECRET ?? env.MARKETING_WEBHOOK_SECRET;
            if (!verifyBlooioWebhook(rawText, request.headers, blooioSecret, deployedEnv, clock.now())) {
              return jsonResponse({ error: "Invalid webhook signature" }, 401);
            }
            const dataObj =
              payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)
                ? (payload.data as Record<string, unknown>)
                : payload;
            const eventType = (
              (typeof payload.event === "string" && payload.event) ||
              (typeof payload.type === "string" && payload.type) ||
              "message.received"
            ).toLowerCase();
            const contactObj =
              dataObj.contact && typeof dataObj.contact === "object" && !Array.isArray(dataObj.contact)
                ? (dataObj.contact as Record<string, unknown>)
                : null;
            const fromRaw =
              (typeof dataObj.sender === "string" && dataObj.sender.trim()) ||
              (typeof contactObj?.identifier === "string" && contactObj.identifier.trim()) ||
              (typeof dataObj.external_id === "string" && dataObj.external_id.trim()) ||
              (typeof dataObj.from === "string" && dataObj.from.trim()) ||
              (typeof payload.from === "string" && payload.from.trim()) ||
              (typeof payload.external_id === "string" && payload.external_id.trim()) ||
              "";
            const normalizedFrom = fromRaw ? normalizeE164Phone(fromRaw) : null;
            const text =
              (typeof dataObj.text === "string" && dataObj.text) ||
              (typeof dataObj.body === "string" && dataObj.body) ||
              (typeof payload.text === "string" && payload.text) ||
              "";
            const messageId =
              (typeof dataObj.message_id === "string" && dataObj.message_id) ||
              (typeof dataObj.id === "string" && dataObj.id) ||
              null;
            const rawBlooioEventId =
              (typeof payload.id === "string" && payload.id.trim()) ||
              (typeof dataObj.event_id === "string" && dataObj.event_id.trim()) ||
              request.headers.get("x-webhook-id")?.trim() ||
              request.headers.get("svix-id")?.trim() ||
              "";
            const blooioDedupeKey = rawBlooioEventId
              ? `blooio:evt:${rawBlooioEventId}`
              : messageId
                ? `blooio:${eventType}:${messageId}`
                : `blooio:sha256:${createHash("sha256").update(rawText).digest("hex").slice(0, 32)}`;
            if (isWebhookReplayed(blooioDedupeKey)) {
              return jsonResponse({
                ok: true,
                provider: "blooio",
                eventType,
                dedupeKey: blooioDedupeKey,
                replayed: true,
              });
            }
            const blooioClassified = classifyInboundMessage({
              channel: "imessage",
              eventType,
              text,
              from: normalizedFrom,
            });
            const isMinorSignal = blooioClassified.isMinor || (text.length > 0 && detectUnderageText(text).isMinor);
            const isOoo = blooioClassified.isOoo;
            const isStop =
              !isOoo &&
              (blooioClassified.isHardStop ||
                isGlobalOptOutText(text) ||
                isOutreachRefusalText(text) ||
                isBareNoRefusalText(text) ||
                eventType.includes("stop") ||
                eventType.includes("opt_out"));
            const nowMs = clock.now();
            let platformSuppression: string | null = null;
            if ((isStop || isMinorSignal) && normalizedFrom) {
              const keyedPhoneHash = keyedContactHash("phone", normalizedFrom, env);
              const legacyPhoneHash = env.PLATFORM_HASH_KEY
                ? computeMarketingPhoneHash(normalizedFrom, env.PLATFORM_HASH_KEY)
                : null;
              const phoneHash = keyedPhoneHash ?? legacyPhoneHash ?? normalizedFrom;
              const cancelHashes = Array.from(
                new Set(
                  [phoneHash, keyedPhoneHash, legacyPhoneHash, normalizedFrom].filter(
                    (value): value is string => Boolean(value),
                  ),
                ),
              );
              const reason = isMinorSignal ? "blooio_minor_signal" : "blooio_stop_webhook";
              compliance.suppression.suppress({
                kind: "phone",
                value: normalizedFrom,
                scope: "global",
                reason,
                source: "blooio",
                isMinor: isMinorSignal,
              });
              const stopRes = await recordContactOptOut(opts.store, bridge, {
                suppression: {
                  contactHash: phoneHash,
                  reason,
                  sourceChannel: "blooio",
                  isMinor: isMinorSignal,
                  minorPhoneE164: isMinorSignal ? normalizedFrom : null,
                },
                cancellation: {
                  contactHashes: cancelHashes,
                  reason,
                },
                platform: { phone: normalizedFrom, reason: isMinorSignal ? "marketing_minor_stop" : reason },
                aliases: [{ contactHash: legacyPhoneHash, minorPhoneE164: isMinorSignal ? normalizedFrom : null }],
                platformHashKey: env.PLATFORM_HASH_KEY,
              });
              platformSuppression = stopRes.platformSuppression;
              await suppressContactCrossChannel({
                contactHashes: cancelHashes,
                phoneE164: normalizedFrom,
                reason,
                sourceChannel: "blooio",
                isMinor: isMinorSignal,
              });
              compliance.recordHttpOutcome("paid:sms_voice:blooio", { ok: true, stopped: true });
              if (isMinorSignal) {
                analytics.recordSafetyViolation("teen_violation");
              }
              await incrementBanditStopForCampaign({
                contactHashes: cancelHashes,
                channel: "sms_opted_in",
              });
              await compliance.persistState(opts.store).catch(() => undefined);
              analytics.invalidateCache();
            }
            if (!isOoo && !isStop && !isMinorSignal && normalizedFrom && blooioClassified.isPositive) {
              await reconcileInboundReply({
                senderPhone: normalizedFrom,
                channel: "sms_opted_in",
                text,
                isReadyToJoin: blooioClassified.isReadyToJoin,
                existing: null,
              });
            }
            const smsCity = typeof dataObj.city === "string" ? dataObj.city : "nyc";
            const { dayOfWeek, hour } = toCityLocalDayHour(nowMs, smsCity);
            analytics.ingestOutreachTelemetry({
              occurredAt: nowMs,
              appId: "ntwrk",
              city: smsCity,
              channel: "sms_opted_in",
              localDayOfWeek: dayOfWeek,
              localHour: hour,
              sent: 0,
              delivered: eventType.includes("deliver") ? 1 : 0,
              clicked: 0,
              replied: text && !isOoo && !isStop && !isMinorSignal ? 1 : 0,
              converted: 0,
              stopped: isStop || isMinorSignal ? 1 : 0,
              bounced: eventType.includes("fail") || eventType.includes("bounce") ? 1 : 0,
              rateLimited429: 0,
            });
            await opts.store.recordOperatorAudit({
              actor: "webhook:blooio",
              action: isMinorSignal ? "blooio_minor_suppressed" : isStop ? "blooio_stop" : "blooio_event",
              targetType: "webhook",
              targetId: messageId ?? "blooio",
              detail: { eventType, isStop: isStop || isMinorSignal, isMinor: isMinorSignal, platformSuppression },
            });
            eventHub.publish("outreach", { action: "webhook_blooio", eventType, isStop: isStop || isMinorSignal, isMinor: isMinorSignal });
            if ((isStop || isMinorSignal) && platformSuppression === "unavailable") {
              return jsonResponse(
                {
                  ok: false,
                  provider: "blooio",
                  eventType,
                  isStop: isStop || isMinorSignal,
                  isMinor: isMinorSignal,
                  platformSuppression,
                  error: "Platform suppression is unavailable.",
                },
                503,
              );
            }
            await markWebhookProcessed(blooioDedupeKey);
            return jsonResponse({ ok: true, provider: "blooio", eventType, isStop: isStop || isMinorSignal, isMinor: isMinorSignal, platformSuppression, dedupeKey: blooioDedupeKey });
          }

          if (path === "/api/webhooks/tremendous") {
            const sigHeader =
              request.headers.get("tremendous-webhook-signature") ??
              request.headers.get("x-webhook-signature");
            const tremendousSecret = env.TREMENDOUS_WEBHOOK_SECRET ?? env.MARKETING_WEBHOOK_SECRET;
            if (!verifyWebhookHmac(rawText, sigHeader, tremendousSecret, deployedEnv)) {
              return jsonResponse({ error: "Invalid webhook signature" }, 401);
            }
            const eventType =
              typeof payload.event === "string" && payload.event.trim()
                ? payload.event.trim()
                : typeof payload.type === "string" && payload.type.trim()
                  ? payload.type.trim()
                  : "REWARDS.DELIVERED";
            const inner =
              payload.payload && typeof payload.payload === "object" && !Array.isArray(payload.payload)
                ? (payload.payload as Record<string, unknown>)
                : payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)
                  ? (payload.data as Record<string, unknown>)
                  : payload;
            const resource =
              inner.resource && typeof inner.resource === "object" && !Array.isArray(inner.resource)
                ? (inner.resource as Record<string, unknown>)
                : inner;
            const rewardId =
              (typeof resource.id === "string" && resource.id) ||
              (typeof inner.order_id === "string" && inner.order_id) ||
              `tremendous-${clock.now()}`;
            let resolvedOrderId =
              (typeof resource.order_id === "string" && resource.order_id.trim()) ||
              (typeof inner.order_id === "string" && inner.order_id.trim()) ||
              null;
            let taskRefId =
              (typeof resource.external_id === "string" && resource.external_id.trim()) ||
              (typeof inner.external_id === "string" && inner.external_id.trim()) ||
              (typeof payload.taskId === "string" && payload.taskId.trim()) ||
              null;
            const upperEvent = eventType.toUpperCase();
            const isFailureEvent =
              upperEvent === "REWARDS.DELIVERY.FAILED" ||
              upperEvent.includes("FAIL") ||
              upperEvent.includes("CANCEL");
            const isSuccessEvent =
              upperEvent === "REWARDS.DELIVERY.SUCCEEDED" ||
              upperEvent === "REWARDS.DELIVERED";
            if (
              (isFailureEvent || isSuccessEvent) &&
              !taskRefId &&
              !resolvedOrderId &&
              typeof resource.id === "string" &&
              resource.id.trim().length > 0 &&
              (activeMockBase || env.TREMENDOUS_API_KEY?.trim())
            ) {
              const trmKey = env.TREMENDOUS_API_KEY?.trim() || "mock-tremendous-key";
              const isSandboxKey =
                env.TREMENDOUS_ENV?.trim().toLowerCase() === "sandbox" ||
                trmKey.startsWith("TEST_");
              const rewardLookupBase = activeMockBase
                ? `${activeMockBase}/ops/tremendous/api/v2/rewards`
                : isSandboxKey
                  ? "https://testflight.tremendous.com/api/v2/rewards"
                  : "https://api.tremendous.com/api/v2/rewards";
              try {
                const lookupRes = await (opts.discoveryFetch ?? fetch)(
                  `${rewardLookupBase}/${encodeURIComponent(resource.id.trim())}`,
                  {
                    headers: {
                      authorization: `Bearer ${trmKey}`,
                      accept: "application/json",
                    },
                    signal: AbortSignal.timeout(5_000),
                  },
                );
                if (lookupRes.ok) {
                  const lookupJson = (await lookupRes.json().catch(() => ({}))) as {
                    reward?: { order_id?: string; external_id?: string };
                    order_id?: string;
                    external_id?: string;
                  };
                  const rObj = lookupJson.reward ?? lookupJson;
                  if (typeof rObj.order_id === "string" && rObj.order_id.trim()) {
                    resolvedOrderId = rObj.order_id.trim();
                  }
                  if (typeof rObj.external_id === "string" && rObj.external_id.trim()) {
                    taskRefId = rObj.external_id.trim();
                  }
                }
              } catch {
                // Best-effort reward lookup; fall through to direct budget entry reconciliation.
              }
            }
            let reconciled = false;
            if (isFailureEvent) {
              if (taskRefId) {
                const pendingClaim = await opts.store.readPendingFiatPayout(taskRefId).catch(() => null);
                if (pendingClaim) {
                  await opts.store
                    .finishFiatPayout(pendingClaim, {
                      kind: "no_effect",
                      claim: pendingClaim,
                      externalRef: rewardId,
                    })
                    .catch(() => undefined);
                  reconciled = true;
                }
              }
              if (!reconciled) {
                const entries = await opts.store.listBudgetEntries({ entryType: "commit", limit: 200 });
                const matched = entries.find(
                  (e) =>
                    e.externalRef === rewardId ||
                    (resolvedOrderId !== null && e.externalRef === resolvedOrderId) ||
                    (taskRefId !== null && (e.taskId === taskRefId || e.idempotencyKey === taskRefId)),
                );
                if (matched) {
                  await opts.store
                    .authorizeSpend({
                      campaignId: matched.campaignId,
                      taskId: matched.taskId,
                      adapterId: matched.adapterId,
                      tier: matched.tier,
                      amountCents: matched.amountCents,
                      entryType: "refund",
                      idempotencyKey: `tremendous_refund:${rewardId}`,
                      externalRef: rewardId,
                    })
                    .catch(() => undefined);
                  reconciled = true;
                }
              }
            }
            await opts.store.recordOperatorAudit({
              actor: "webhook:tremendous",
              action: "tremendous_webhook",
              targetType: "payout",
              targetId: rewardId,
              detail: { eventType, taskRefId, resolvedOrderId, reconciled },
            });
            eventHub.publish("campaign", { action: "webhook_tremendous", eventType, rewardId, resolvedOrderId, reconciled });
            return jsonResponse({
              ok: true,
              provider: "tremendous",
              eventType,
              rewardId,
              ...(resolvedOrderId ? { orderId: resolvedOrderId } : {}),
              reconciled,
            });
          }

          if (path === "/api/webhooks/rentahuman") {
            const sigHeader =
              request.headers.get("x-rentahuman-signature") ??
              request.headers.get("x-webhook-signature");
            const rahSecret = env.RENTAHUMAN_WEBHOOK_SECRET ?? env.MARKETING_WEBHOOK_SECRET;
            if (!verifyWebhookHmac(rawText, sigHeader, rahSecret, deployedEnv)) {
              return jsonResponse({ error: "Invalid webhook signature" }, 401);
            }
            const dataObj =
              payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)
                ? (payload.data as Record<string, unknown>)
                : payload;
            const eventType =
              typeof payload.event === "string" && payload.event.trim()
                ? payload.event.trim()
                : typeof payload.type === "string" && payload.type.trim()
                  ? payload.type.trim()
                  : "bounty.updated";
            const bountyId =
              (typeof dataObj.bounty_id === "string" && dataObj.bounty_id) ||
              (typeof dataObj.bountyId === "string" && dataObj.bountyId) ||
              (typeof dataObj.id === "string" && dataObj.id) ||
              `rah-${clock.now()}`;
            const status = typeof dataObj.status === "string" ? dataObj.status : null;
            const normalizedStatus = status?.trim().toLowerCase() ?? "";
            const dealIdHint =
              (typeof dataObj.dealId === "string" && dataObj.dealId.trim()) ||
              (typeof payload.dealId === "string" && payload.dealId.trim()) ||
              null;
            const taskIdHint =
              (typeof dataObj.taskId === "string" && dataObj.taskId.trim()) ||
              (typeof payload.taskId === "string" && payload.taskId.trim()) ||
              null;
            const rawRahEventId =
              (typeof payload.id === "string" && payload.id.trim()) ||
              request.headers.get("x-webhook-id")?.trim() ||
              request.headers.get("svix-id")?.trim() ||
              "";
            const rahDedupeKey = rawRahEventId
              ? `rentahuman:evt:${rawRahEventId}`
              : `rentahuman:${eventType}:${bountyId}:${normalizedStatus || "none"}`;
            if (isWebhookReplayed(rahDedupeKey)) {
              return jsonResponse({
                ok: true,
                provider: "rentahuman",
                eventType,
                bountyId,
                status,
                dedupeKey: rahDedupeKey,
                replayed: true,
              });
            }
            let reconciledEntity: string | null = null;
            if (normalizedStatus === "completed" || normalizedStatus === "approved") {
              if (dealIdHint) {
                const deal = await opts.store.getBdDeal(dealIdHint);
                if (deal && deal.stage === "kit_shipped") {
                  await opts.store.updateBdDeal(deal.id, { stage: "audited" }).catch(() => undefined);
                  reconciledEntity = `bd_deal:${deal.id}`;
                }
              } else {
                const deals = await opts.store.listBdDeals({ stage: "kit_shipped", limit: 200 });
                const matchedDeal = deals.find((d) => d.notes?.includes(bountyId));
                if (matchedDeal) {
                  await opts.store.updateBdDeal(matchedDeal.id, { stage: "audited" }).catch(() => undefined);
                  reconciledEntity = `bd_deal:${matchedDeal.id}`;
                }
              }
            } else if ((normalizedStatus === "cancelled" || normalizedStatus === "canceled" || normalizedStatus === "disputed") && taskIdHint) {
              const task = await opts.store.getTask(taskIdHint);
              if (task && task.status !== "paid" && task.status !== "cancelled") {
                await opts.store
                  .updateTask(task.id, { status: normalizedStatus === "disputed" ? "disputed" : "cancelled" })
                  .catch(() => undefined);
                reconciledEntity = `task:${task.id}`;
              }
            }
            await opts.store.recordOperatorAudit({
              actor: "webhook:rentahuman",
              action: "rentahuman_webhook",
              targetType: "bounty",
              targetId: bountyId,
              detail: { eventType, status, reconciledEntity },
            });
            eventHub.publish("task", { action: "webhook_rentahuman", eventType, bountyId, status, reconciledEntity });
            await markWebhookProcessed(rahDedupeKey);
            return jsonResponse({ ok: true, provider: "rentahuman", eventType, bountyId, status, reconciledEntity, dedupeKey: rahDedupeKey });
          }

          if (path === "/api/webhooks/beacon") {
            const sigHeader =
              request.headers.get("x-beacon-signature") ??
              request.headers.get("x-telemetry-signature") ??
              request.headers.get("x-webhook-signature");
            const beaconSecret = env.MARKETING_BEACON_SECRET || env.MARKETING_WEBHOOK_SECRET;
            const beaconSigned =
              Boolean(beaconSecret?.trim()) && verifyWebhookHmac(rawText, sigHeader, beaconSecret, true);
            if (!verifyWebhookHmac(rawText, sigHeader, beaconSecret, deployedEnv)) {
              return jsonResponse({ error: "Invalid webhook signature" }, 401);
            }
            const eventsList = Array.isArray(payload.events)
              ? (payload.events as Record<string, unknown>[])
              : [payload];
            if (eventsList.length > MAX_BEACON_BATCH_SIZE) {
              return jsonResponse(
                { error: `Beacon batch exceeds maximum of ${MAX_BEACON_BATCH_SIZE} events.`, code: "BATCH_TOO_LARGE" },
                400,
              );
            }
            if (!eventsList.length) return jsonResponse({ error: "Empty beacon batch" }, 400);
            const resolvedKinds: Array<(typeof BEACON_KINDS)[keyof typeof BEACON_KINDS]> = [];
            for (const item of eventsList) {
              if (!item || typeof item !== "object" || Array.isArray(item)
                || (item.appId !== undefined && !VALID_BRAND_APPS.has(item.appId as BrandAppId))) {
                return jsonResponse({ error: "Invalid beacon item" }, 400);
              }
              const name = item.event ?? item.eventKind;
              if (typeof name !== "string" || !Object.hasOwn(BEACON_KINDS, name.toLowerCase())) {
                return jsonResponse({ error: "Unknown beacon event" }, 400);
              }
              const eventKind = BEACON_KINDS[name.toLowerCase() as keyof typeof BEACON_KINDS];
              resolvedKinds.push(eventKind);
              if (SERVER_VERIFIED_BEACON_EVENTS.has(eventKind) && !beaconSigned) {
                return jsonResponse(
                  {
                    error: `Event '${eventKind}' requires a signed server beacon secret.`,
                    code: "UNSIGNED_VERIFIED_EVENT",
                  },
                  401,
                );
              }
            }
            const defaultCampaignId = (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0]?.id;
            let recorded = 0;
            let replayedCount = 0;
            let itemIdx = 0;
            for (const item of eventsList) {
              const idx = itemIdx;
              itemIdx += 1;
              const city = typeof item.city === "string" ? item.city.trim().toLowerCase() : "nyc";
              const appId = parseBrandAppId(item.appId, "ntwrk");
              const eventKind = resolvedKinds[idx];
              const campaignId =
                typeof item.campaignId === "string" && item.campaignId.trim()
                  ? item.campaignId.trim()
                  : defaultCampaignId;
              const qrBatchCode =
                typeof item.qrBatchCode === "string"
                  ? item.qrBatchCode
                  : typeof item.qrBatch === "string"
                    ? item.qrBatch
                    : null;
              const actorKey =
                typeof item.visitorId === "string"
                  ? item.visitorId
                  : typeof item.visitHash === "string"
                    ? item.visitHash
                    : `beacon-${clock.now()}-${idx}`;
              const channel =
                typeof item.utmSource === "string" && item.utmSource ? item.utmSource : "web";
              const explicitBeaconId =
                (typeof item.dedupeKey === "string" && item.dedupeKey.trim()) ||
                (typeof item.eventId === "string" && item.eventId.trim()) ||
                (typeof item.id === "string" && item.id.trim()) ||
                "";
              const rawOccurred =
                (typeof item.occurredAt === "string" && item.occurredAt.trim()) ||
                (typeof item.timestamp === "string" && item.timestamp.trim()) ||
                (typeof item.timestamp === "number" && Number.isFinite(item.timestamp) ? String(item.timestamp) : "") ||
                "";
              const beaconDedupeKey = explicitBeaconId
                ? `beacon:${explicitBeaconId}`
                : rawOccurred
                  ? `beacon:${eventKind}:${actorKey}:${rawOccurred}`
                  : `beacon:sha256:${createHash("sha256").update(`${idx}:${JSON.stringify(item)}`).digest("hex").slice(0, 32)}`;
              if (campaignId) {
                const attrEv = await opts.store.recordAttributionEvent({
                  campaignId,
                  qrBatchCode,
                  eventKind,
                  city,
                  appId,
                  count: 1,
                  dedupeKey: beaconDedupeKey,
                  metadata: {
                    source: "beacon",
                    ...(eventKind === "cta_triggered" && typeof item.cta === "string" ? { cta: item.cta } : {}),
                    actorKey,
                    channel,
                    utmSource: typeof item.utmSource === "string" ? item.utmSource : "",
                    utmCampaign: typeof item.utmCampaign === "string" ? item.utmCampaign : "",
                  },
                });
                if (attrEv.replayed === true) {
                  replayedCount += 1;
                  continue;
                }
                if (qrBatchCode && eventKind === "qr_scan") {
                  await opts.store.incrementQrBatchStats(qrBatchCode, { scans: 1 });
                }
                await applyAttributionToBandit(opts.store, attrEv, clock).catch(() => undefined);
                analytics.invalidateCache();
              } else {
                if (isWebhookReplayed(beaconDedupeKey)) {
                  replayedCount += 1;
                  continue;
                }
                await markWebhookProcessed(beaconDedupeKey);
                const stage = mapAttributionToFunnelStage(eventKind);
                if (stage) analytics.ingestFunnelEvent({
                  eventId: beaconDedupeKey,
                  actorKey,
                  stage,
                  occurredAt: clock.now(),
                  isAdultVerified: eventKind === "signup_verified_adult",
                  appId,
                  city,
                  channel,
                });
              }
              recorded += 1;
            }
            if (recorded > 0) {
              eventHub.publish("analytics", { action: "webhook_beacon", recorded });
            }
            return jsonResponse({ ok: true, recorded, ...(replayedCount > 0 ? { replayed: replayedCount } : {}) });
          }

          return jsonResponse({ error: `Unknown webhook route: ${path}` }, 404);
        } catch (err) {
          return mapErrorToResponse(err);
        }
      }

      if (path.startsWith("/api/")) {
        const unauthorized = requireAuth(request);
        if (unauthorized) return unauthorized;
        if (path !== "/api/events") {
          const parsedEnvLimit = Number(env.MARKETING_API_RATE_LIMIT_PER_MIN);
          const apiLimitPerMin =
            opts.apiRateLimitPerMin ??
            (Number.isFinite(parsedEnvLimit) && parsedEnvLimit > 0 ? parsedEnvLimit : 600);
          const apiBurst = opts.apiRateLimitBurst ?? Math.max(1, Math.min(150, apiLimitPerMin));
          const apiRl = compliance.checkRouteRateLimit("api_global", apiLimitPerMin, 60_000, apiBurst);
          if (!apiRl.allowed) {
            return new Response(
              JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: apiRl.retryAfterMs }),
              {
                status: 429,
                headers: {
                  "Content-Type": "application/json; charset=utf-8",
                  "Retry-After": String(Math.max(1, Math.ceil(apiRl.retryAfterMs / 1000))),
                },
              },
            );
          }
        }
      } else {
        return jsonResponse({ error: "Not found" }, 404);
      }

      try {
        // SSE stream
        if (method === "GET" && path === "/api/events") {
          return eventHub.createStreamResponse(request.signal);
        }

        const origin = request.headers.get("origin");
        const localOperator = localBind && !isDeployedEnvironment(env) && isLoopbackHttpUrl(url.origin) &&
          (origin === null || origin === url.origin);
        if ((method === "GET" && path === "/api/gmail/status") ||
            (method === "POST" && (path === "/api/gmail/status/check" || path === "/api/gmail/setup/chrome" || path === "/api/gmail/setup/account"))) {
          if (!localOperator) throw new HttpValidationError(403, "LOCAL_ONLY", "Open the marketing console on this computer to set up Chrome.");
          if (method === "POST" && path === "/api/gmail/status/check") {
            const probeRl = compliance.checkRouteRateLimit("gmail_status_check", 20, 60_000, 5);
            if (!probeRl.allowed) {
              return new Response(
                JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: probeRl.retryAfterMs }),
                {
                  status: 429,
                  headers: {
                    "Content-Type": "application/json; charset=utf-8",
                    "Retry-After": String(Math.max(1, Math.ceil(probeRl.retryAfterMs / 1000))),
                  },
                },
              );
            }
          }
          if (method === "POST" && Object.keys(await readJsonBody(request)).length > 0) {
            throw new HttpValidationError(400, "INVALID_SETUP_REQUEST", "This action takes no parameters.");
          }
          if (path === "/api/gmail/setup/chrome" || path === "/api/gmail/setup/account") {
            const settings = path === "/api/gmail/setup/chrome";
            try {
              if (settings) await gmailSetup.openChromeSettings();
              else await gmailSetup.openGmailAccount();
            } catch {
              const address = settings ? "chrome://inspect/#remote-debugging" : "https://mail.google.com/";
              throw new HttpValidationError(503, "CHROME_OPEN_FAILED", `Copy ${address} into Chrome's address bar.`);
            }
            return jsonResponse({ ok: true });
          }
          try {
            const rawStatus =
              method === "GET" || !gmailAccount
                ? await gmailSetup.status(false)
                : await (gmailCheck ??= gmailSetup.status(true).finally(() => { gmailCheck = undefined; }));
            return jsonResponse({
              ...rawStatus,
              chromeRunning: rawStatus.cdpReachable,
              reason: rawStatus.takeoverReason ?? rawStatus.setupHint ?? null,
            });
          } catch {
            throw new HttpValidationError(503, "GMAIL_CHECK_FAILED", "The Chrome connection check could not finish. Try again.");
          }
        }
        if (method === "POST" && (path === "/api/gmail/draft" || path === "/api/gmail/send")) {
          if (!localOperator) {
            throw new HttpValidationError(403, "LOCAL_ONLY", "Local Gmail automation is only available on the local marketing console.");
          }
          const rl = compliance.checkRouteRateLimit("gmail_local", 30, 60_000, 10);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const body = parseGmailDraftOrSend(await readJsonBody(request));
          let resolvedCampaign = null;
          if (body.campaignId) {
            resolvedCampaign = await opts.store.getCampaign(body.campaignId);
            if (!resolvedCampaign) {
              throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${body.campaignId}`);
            }
          } else {
            resolvedCampaign =
              (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0] ??
              (await opts.store.listCampaigns({ limit: 1 }))[0] ??
              null;
          }
          if (resolvedCampaign?.riskDial === "lockdown") {
            throw new PolicyViolationError(
              "CAMPAIGN_LOCKDOWN",
              "inv_lockdown_halts_outbound",
              `Campaign '${resolvedCampaign.id}' is in emergency lockdown; Gmail outbound is halted.`,
            );
          }
          const mode = path === "/api/gmail/send" ? (body.mode ?? "send") : "draft";
          const sending = mode === "send" && !body.forceDryRun;
          const campaignId = resolvedCampaign?.id;
          const key = sending ? `manual-gmail-${createHash("sha256").update(JSON.stringify([
            campaignId, body.agentId, body.humanId, body.account, body.accountIndex, body.to.toLowerCase(),
            body.subject, body.text, body.attachments, request.headers.get("idempotency-key"),
          ])).digest("hex")}` : undefined;
          let outreachId: string | null = null;
          let existing = key ? await opts.store.getOutreachMessage(key) : null;
          if (existing?.sentAt && existing.externalRef) {
            return jsonResponse({
              ok: true, mode: "send", status: "sent", provider: "gmail_local", account: body.account ?? null,
              externalRef: existing.externalRef, threadId: existing.externalRef.startsWith("gmail:thread:")
                ? existing.externalRef.slice("gmail:thread:".length) : null, reason: "Previously sent.",
              executedAt: existing.sentAt, outreachId: existing.id,
            });
          }
          const emailHmac = keyedContactHash("email", body.to, env) ?? body.to.toLowerCase();
          const linked = body.humanId ? await opts.store.getHuman(body.humanId) : null;
          if (body.humanId && (!linked || (linked.contactEmail && linked.contactEmail.toLowerCase() !== body.to.toLowerCase()))) {
            throw new HttpValidationError(409, "RECIPIENT_MISMATCH", "The contact does not match the email recipient.");
          }
          const recordGmailAttempt = async (desiredStatus: "gmail_pending" | "blocked_stop" | "blocked_policy") => {
            if (!campaignId || !resolvedCampaign || !key) throw new HttpValidationError(409, "CAMPAIGN_REQUIRED", "Select a campaign before sending.");
            if (!existing) {
              const agents = await opts.store.listAgents({ limit: 10 });
              const agentId = body.agentId ?? agents.find(a => a.personaId === "operator")?.id ?? agents[0]?.id;
              if (!agentId) throw new HttpValidationError(409, "AGENT_REQUIRED", "Select an agent before sending.");
              const human = linked ?? await opts.store.getHumanByHmac(emailHmac) ?? await opts.store.upsertHuman({
                handleOrEmailHmac: emailHmac, displayLabel: body.to, channel: "gmail_local", role: "agency",
                city: body.city ?? resolvedCampaign.city, contactEmail: body.to,
              });
              existing = await opts.store.createOutreachMessage({
                id: key, campaignId, agentId, humanId: human.id, channel: "gmail_local", tier: 1,
                subject: desiredStatus === "gmail_pending" ? body.subject : desiredStatus === "blocked_stop" ? "Blocked STOP" : "Blocked policy",
                bodySummary: desiredStatus === "gmail_pending" ? body.text : "Local policy prevented this send.",
                leakCheckPass: true, desiredStatus, gmailRecipient: body.to,
              });
            }
            return existing;
          };
          const ensureOutreach = async () => {
            const row = await recordGmailAttempt("gmail_pending");
            if (!await opts.store.transitionGmailDraft(row.id, "gmail_pending", "gmail_opening")) {
              throw new HttpValidationError(409, "GMAIL_SEND_UNRESOLVED", "Check the outreach record and Gmail before retrying.");
            }
            outreachId = row.id;
          };
          const result = await gmailAdapter.dispatch({
            to: body.to,
            subject: body.subject,
            text: body.text,
            idempotencyKey: key,
            beforeSend: key ? ensureOutreach : undefined,
            account: body.account,
            accountIndex: body.accountIndex,
            mode,
            campaignId: resolvedCampaign?.id ?? body.campaignId,
            humanId: body.humanId,
            city: body.city,
            isCommercial: body.isCommercial,
            isCold: body.isCold,
            attachments: body.attachments,
            attachmentRoot: env.MARKETING_GMAIL_ATTACHMENTS_ROOT,
            requireAttachmentRoot: true,
            forceDryRun: body.forceDryRun,
          });
          if (result.mode === "needs_takeover") {
            eventHub.publish("compliance", {
              action: "gmail_needs_takeover",
              account: result.account,
              reason: result.reason,
            });
          }
          if (key && result.ok && result.mode === "send") {
            outreachId = key;
            const row = await opts.store.getOutreachMessage(key);
            if (row?.status === "gmail_opening") await opts.store.transitionGmailDraft(key, "gmail_opening", "gmail_review");
            const completed = await opts.store.finishGmailDraft(key, "sent", "gmail_review", result.externalRef, body.isCold === true);
            if (!completed) throw new HttpValidationError(409, "GMAIL_RECONCILIATION_REQUIRED", "Gmail accepted this send. Check the outreach record.");
          } else if (key && outreachId) {
            await opts.store.transitionGmailDraft(key, "gmail_opening",
              result.mode === "blocked_stop" || result.mode === "blocked_policy" ? result.mode : "gmail_uncertain");
          } else if (key && resolvedCampaign && linked && (result.mode === "blocked_stop" || result.mode === "blocked_policy")) {
            outreachId = (await recordGmailAttempt(result.mode)).id;
          } else if (!sending && resolvedCampaign && !body.forceDryRun && result.ok && result.mode === "draft") {
            const human = linked ?? await opts.store.getHumanByHmac(emailHmac) ?? await opts.store.upsertHuman({
              handleOrEmailHmac: emailHmac, displayLabel: body.to, channel: "gmail_local", role: "agency",
              city: body.city ?? resolvedCampaign.city, contactEmail: body.to,
            });
            const agents = await opts.store.listAgents({ limit: 10 });
            const agentId = body.agentId ?? agents.find(a => a.personaId === "operator")?.id ?? agents[0]?.id;
            if (agentId) outreachId = (await opts.store.createOutreachMessage({
              campaignId: resolvedCampaign.id, agentId, humanId: human.id, channel: "gmail_local",
              tier: 1, subject: body.subject, bodySummary: body.text, leakCheckPass: true, desiredStatus: "drafted",
              externalRef: result.externalRef,
            })).id;
          }
          await compliance.persistState(opts.store).catch(() => undefined);
          const recipientAuditHash =
            keyedContactHash("email", body.to, env) ??
            createHash("sha256").update(body.to.trim().toLowerCase()).digest("hex");
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: mode === "send" ? "gmail_local_send" : "gmail_local_draft",
            targetType: "gmail_local",
            targetId: result.externalRef ?? outreachId ?? `email:${recipientAuditHash.slice(0, 24)}`,
            detail: { ok: result.ok, mode: result.mode, status: result.status, reason: result.reason, outreachId },
          });
          analytics.invalidateCache();
          eventHub.publish("outreach", {
            action: result.ok && result.mode === "send" ? "gmail_sent" : result.mode === "draft" ? "gmail_drafted" : "gmail_checked",
            ok: result.ok,
            mode: result.mode,
            status: result.status,
            outreachId,
          });
          const httpStatus = result.ok
            ? 200
            : result.mode === "blocked_stop" || result.mode === "blocked_policy"
              ? 403
              : result.mode === "needs_takeover"
                ? 409
                : 400;
          return jsonResponse({ ...result, outreachId }, httpStatus);
        }
        if (method === "POST" && path === "/api/gmail/poll") {
          if (!localOperator) {
            throw new HttpValidationError(403, "LOCAL_ONLY", "Local Gmail polling is only available on the local marketing console.");
          }
          const rl = compliance.checkRouteRateLimit("gmail_poll", 20, 60_000, 5);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const body = parseGmailPoll(await readJsonBody(request));
          const query =
            body.query ??
            (body.sinceDays ? `in:inbox newer_than:${body.sinceDays}d` : undefined);
          const result = await processGmailPollEvents({
            query,
            limit: body.limit,
            accountIndex: body.accountIndex,
            campaignId: body.campaignId,
          });
          return jsonResponse(
            {
              ...result,
              polled: result.scanned,
            },
            result.ok ? 200 : result.status === "needs_takeover" ? 409 : 400,
          );
        }
        if (method === "POST" && path === "/api/gmail/resolve-takeover") {
          if (!localOperator) {
            throw new HttpValidationError(403, "LOCAL_ONLY", "Local Gmail takeover resolution is only available locally.");
          }
          gmailAdapter.resolveTakeover();
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "gmail_takeover_resolved",
            targetType: "gmail_local",
            targetId: gmailAccount ?? "default",
            detail: {},
          });
          eventHub.publish("compliance", { action: "gmail_takeover_resolved" });
          return jsonResponse({ ok: true, status: await gmailAdapter.getStatus({ probeBrowser: false }) });
        }

        const enrichBanditArms = async (
          arms: readonly BanditArm[],
          prefetched?: { campaigns?: readonly Campaign[] },
        ) => {
          const allCampaigns = prefetched?.campaigns ?? (await opts.store.listCampaigns({ limit: 200 }));
          const byId = new Map(allCampaigns.map((c) => [c.id, c]));
          return arms.map((arm) => {
            const camp = byId.get(arm.campaignId);
            const targetCpaCents =
              getCityPack(camp?.city ?? "nyc")?.budgetDefaults.targetCpaCents ?? 858;
            const cpaCents =
              arm.signups > 0 ? Math.round(arm.spendCents / arm.signups) : null;
            const stopRate =
              arm.totalContacts > 0
                ? Number((arm.stopEvents / arm.totalContacts).toFixed(4))
                : 0;
            return {
              ...arm,
              cpaCents,
              stopRate,
              targetCpaCents,
              ftcFailCount: 0,
            };
          });
        };

        if (method === "GET" && path === "/api/overview") {
          const campaignId = url.searchParams.get("campaignId") ?? undefined;
          const [overview, rawBanditArms, compliancePayload, allCampaigns, safetyViolations] = await Promise.all([
            opts.store.getOverview(campaignId),
            opts.store.listBanditArms(campaignId ? { campaignId, limit: 100 } : { limit: 100 }),
            buildCompliancePayload(),
            opts.store.listCampaigns({ limit: 200 }),
            analytics.getSafetyViolationCount(),
          ]);
          const banditArms = await enrichBanditArms(rawBanditArms, { campaigns: allCampaigns });
          const lockdownCount = allCampaigns.filter((c) => c.riskDial === "lockdown").length;
          const emergencyLockdown = lockdownCount > 0;
          return jsonResponse({
            ...overview,
            emergencyLockdown,
            lockdownCount,
            safetyViolations,
            tracks: NYC_MONTH1_BUDGET_TRACKS,
            banditArms,
            daemon: daemon.getStatus(),
            adapters: paidAdapters.listStatus(),
            socialAdapters: socialAdapters.getStatus(),
            adAdapters: adAdapters.getStatus(),
            slopCash: slopCashBridge.status(),
            compliance: compliancePayload,
            directory: {
              agencies: VETTED_NYC_AGENCIES.length,
              platforms: SELF_SERVICE_PLATFORMS.length,
              printers: NYC_LOCAL_PRINTERS.length,
            },
          });
        }
        if (method === "GET" && path === "/api/ops-summary") {
          const campaignId = url.searchParams.get("campaignId") ?? undefined;
          const [overview, rawBanditArms, demandSignals, desireLanes, llmUsage, compliancePayload, allCampaigns, safetyViolations] =
            await Promise.all([
              opts.store.getOverview(campaignId),
              opts.store.listBanditArms(campaignId ? { campaignId, limit: 100 } : { limit: 100 }),
              bridge.getDemandAndPressure().catch(() => []),
              buildDesireLanesPayload(),
              buildLlmUsagePayload({ campaignId }),
              buildCompliancePayload(),
              opts.store.listCampaigns({ limit: 200 }),
              analytics.getSafetyViolationCount(),
            ]);
          const [cities, corePressure, banditArms] = await Promise.all([
            buildCitiesPayload({ signals: demandSignals, safetyViolations }),
            buildCorePressurePayload(demandSignals),
            enrichBanditArms(rawBanditArms, { campaigns: allCampaigns }),
          ]);
          const lockdownCount = allCampaigns.filter((c) => c.riskDial === "lockdown").length;
          const emergencyLockdown = lockdownCount > 0;
          return jsonResponse({
            overview: {
              ...overview,
              emergencyLockdown,
              lockdownCount,
              safetyViolations,
              tracks: NYC_MONTH1_BUDGET_TRACKS,
              banditArms,
              daemon: daemon.getStatus(),
              adapters: paidAdapters.listStatus(),
              socialAdapters: socialAdapters.getStatus(),
              adAdapters: adAdapters.getStatus(),
              slopCash: slopCashBridge.status(),
              compliance: compliancePayload,
            },
            cities,
            desireLanes,
            llmUsage,
            corePressure,
            compliance: compliancePayload,
            simEnabled: !deployedEnv,
            gmailDraftsEnabled: Boolean(localOperator && gmailAccount),
          });
        }

        if (method === "GET" && path === "/api/compliance") {
          return jsonResponse(await buildCompliancePayload());
        }
        const breakerResetMatch = /^\/api\/compliance\/breakers\/([^/]+)\/reset$/.exec(path);
        if (method === "POST" && breakerResetMatch?.[1]) {
          const scope = decodeURIComponent(breakerResetMatch[1]);
          const snapshot = compliance.resetBreaker(scope);
          await compliance.persistBreakers(opts.store).catch(() => undefined);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "breaker_reset",
            targetType: "circuit_breaker",
            targetId: scope,
            detail: { state: snapshot.state },
          });
          eventHub.publish("compliance", { action: "breaker_reset", scope });
          return jsonResponse({ ok: true, scope, status: snapshot.state, snapshot });
        }

        if (method === "GET" && path === "/api/analytics/overview") {
          const filter = parseAnalyticsFilter(url.searchParams);
          return jsonResponse(await analytics.getOverviewSnapshot(bridge, filter));
        }
        if (method === "GET" && path === "/api/analytics/supply-demand") {
          const city = url.searchParams.get("city")?.trim().toLowerCase() || undefined;
          const supplyDemandCells = await analytics.getSupplyDemandCells(bridge, city);
          return jsonResponse({
            supplyDemandCells,
            kFloor: supplyDemandKFloor,
            kMin: supplyDemandKFloor,
          });
        }
        if (method === "GET" && path === "/api/analytics/funnel") {
          const filter = parseAnalyticsFilter(url.searchParams);
          return jsonResponse(await analytics.getFunnel(filter));
        }
        if (method === "GET" && path === "/api/analytics/cohorts") {
          const filter = parseAnalyticsFilter(url.searchParams);
          return jsonResponse(await analytics.getCohorts(filter));
        }
        if (method === "GET" && path === "/api/analytics/attribution") {
          const filter = parseAnalyticsFilter(url.searchParams);
          const rawModel = url.searchParams.get("model")?.trim() ?? "last_touch";
          const model: AttributionModel =
            rawModel === "first_touch" || rawModel === "linear" ? rawModel : "last_touch";
          return jsonResponse(await analytics.getAttribution(model, filter));
        }
        if (method === "GET" && path === "/api/analytics/heatmap") {
          const filter = parseAnalyticsFilter(url.searchParams);
          return jsonResponse(await analytics.getHeatmap(filter));
        }
        if (method === "GET" && path === "/api/analytics/timeseries") {
          const filter = parseAnalyticsFilter(url.searchParams);
          const rawGran = url.searchParams.get("granularity")?.trim() ?? "day";
          const granularity: "hour" | "day" | "week" =
            rawGran === "hour" || rawGran === "week" ? rawGran : "day";
          return jsonResponse(await analytics.getTimeSeries(granularity, filter));
        }
        if (method === "GET" && path === "/api/analytics/anomalies") {
          const filter = parseAnalyticsFilter(url.searchParams);
          return jsonResponse(await analytics.getAnomalies(filter));
        }
        if ((method === "POST" || method === "GET") && path === "/api/analytics/slice") {
          const parsedSlice = method === "POST" ? parseAnalyticsSlice(await readJsonBody(request)) : {};
          const metric = (parsedSlice.metric ?? url.searchParams.get("metric") ?? "site_visits") as SliceMetric;
          const granRaw = parsedSlice.granularity ?? url.searchParams.get("granularity") ?? "day";
          const granularity: SliceGranularity =
            granRaw === "hour" || granRaw === "week" || granRaw === "total" ? granRaw : "day";
          const groupByRaw = parsedSlice.groupBy ?? (url.searchParams.get("groupBy")?.split(",").filter(Boolean) ?? []);
          const groupBy = groupByRaw.slice(0, 2) as SliceDimension[];
          const formatRaw = parsedSlice.format ?? url.searchParams.get("format") ?? "json";
          const filter = parsedSlice.filter
            ? (parsedSlice.filter as AnalyticsFilter)
            : parseAnalyticsFilter(url.searchParams);
          const result = await analytics.querySlice({ metric, granularity, groupBy, filter });
          if (formatRaw === "csv") {
            return new Response(analytics.exportSliceCsv(result), {
              status: 200,
              headers: {
                "Content-Type": "text/csv; charset=utf-8",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
              },
            });
          }
          return jsonResponse(result);
        }

        if (method === "GET" && path === "/api/trajectories") {
          const limitRaw = Number(url.searchParams.get("limit") ?? 50);
          const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.round(limitRaw)) : 50;
          const appId = (url.searchParams.get("appId")?.trim() || undefined) as TrajectoryApp | undefined;
          const kind = (url.searchParams.get("kind")?.trim() || undefined) as TrajectoryKind | undefined;
          const status = (url.searchParams.get("status")?.trim() || undefined) as TrajectoryStatus | undefined;
          const flag = url.searchParams.get("flag")?.trim() || undefined;
          const [apiTraj, simTraj] = await Promise.all([
            analytics.listTrajectories({ appId, kind, status, flag, limit }),
            gameSession.isInitialized()
              ? gameSession.listSimTrajectories(limit)
              : Promise.resolve({ traces: [], hotTail: [] }),
          ]);
          const seen = new Set<string>();
          const traces = [...apiTraj.traces, ...simTraj.traces]
            .filter((t) => {
              if (seen.has(t.traceId)) return false;
              seen.add(t.traceId);
              return true;
            })
            .sort((a, b) => b.startedAt - a.startedAt)
            .slice(0, limit);
          const hotTail = [...apiTraj.hotTail, ...simTraj.hotTail]
            .sort((a, b) => b.startedAt - a.startedAt)
            .slice(0, limit);
          return jsonResponse({ traces, hotTail, driver: apiTraj.driver });
        }
        const trajectoryDetailMatch = /^\/api\/trajectories\/([^/]+)$/.exec(path);
        if (method === "GET" && trajectoryDetailMatch?.[1]) {
          const traceId = decodeURIComponent(trajectoryDetailMatch[1]);
          const decrypt = url.searchParams.get("decrypt") === "1" || url.searchParams.get("decrypt") === "true";
          const apiDetail = await analytics.readTrace(traceId, decrypt);
          if (apiDetail.spans.length > 0 || apiDetail.manifest) {
            return jsonResponse(apiDetail);
          }
          if (gameSession.isInitialized()) {
            const simDetail = await gameSession.readSimTrace(traceId, decrypt);
            return jsonResponse({ traceId, ...simDetail });
          }
          return jsonResponse({ traceId, manifest: null, spans: [] });
        }

        if (path === "/api/sim/state" || path === "/api/sim/command" || path.startsWith("/api/sim/mock/")) {
          if (deployedEnv) {
            return jsonResponse(
              {
                error: "Interactive simulation routes are disabled in staging/production.",
                code: "SIM_DISABLED_IN_DEPLOYED_ENV",
              },
              403,
            );
          }
        }
        if (method === "GET" && path === "/api/sim/state") {
          return jsonResponse(await gameSession.getState());
        }
        if (method === "POST" && path === "/api/sim/command") {
          const cmd = parseSimCommand(await readJsonBody(request));
          const res = await gameSession.dispatchCommand(cmd);
          return jsonResponse(res, res.ok ? 200 : 400);
        }
        if (method === "GET" && path === "/api/sim/mock/traffic") {
          const service = url.searchParams.get("service")?.trim() || undefined;
          const statusRaw = url.searchParams.get("status");
          const status = statusRaw !== null && Number.isFinite(Number(statusRaw)) ? Number(statusRaw) : undefined;
          const limitRaw = Number(url.searchParams.get("limit") ?? 60);
          const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.round(limitRaw)) : 60;
          return jsonResponse(gameSession.getMockTraffic({ service, status, limit }));
        }
        const mockStateMatch = /^\/api\/sim\/mock\/state\/([^/]+)$/.exec(path);
        if (method === "GET" && mockStateMatch?.[1]) {
          const service = decodeURIComponent(mockStateMatch[1]);
          const state = await gameSession.getMockServiceState(service);
          return jsonResponse({ service, state });
        }

        if (path.startsWith("/api/emulators")) {
          if (deployedEnv) {
            return jsonResponse(
              {
                error: "Emulator control routes are disabled in staging/production.",
                code: "EMULATORS_DISABLED_IN_DEPLOYED_ENV",
              },
              403,
            );
          }
          const mockBase = resolveEmulatorBaseUrl();
          const proxyMock = async (
            targetPath: string,
            init?: { method?: string; body?: unknown },
          ): Promise<Response> => {
            if (!mockBase) {
              return jsonResponse(
                {
                  ok: false,
                  emulateActive: false,
                  error: "No embedded or configured mock-services emulator is running. Start with MARKETING_EMULATE=1 or start a simulation session.",
                  code: "EMULATOR_NOT_RUNNING",
                },
                503,
              );
            }
            const cleanBase = mockBase.replace(/\/+$/, "");
            const targetUrl = `${cleanBase}${targetPath}`;
            const res = await emulatorFetch(targetUrl, {
              method: init?.method ?? "GET",
              headers: init?.body !== undefined ? { "Content-Type": "application/json" } : undefined,
              body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
            });
            const text = await res.text();
            let parsed: unknown;
            try {
              parsed = text ? JSON.parse(text) : {};
            } catch {
              parsed = { raw: text };
            }
            return jsonResponse(parsed, res.status);
          };

          if (method === "GET" && path === "/api/emulators/manifest") {
            const manifestPath = resolve(dirname(fileURLToPath(import.meta.url)), "../../../emulators/manifest.json");
            let manifest: Record<string, unknown> = { version: "0.3.4", services: {} };
            try {
              const raw = await readFile(manifestPath, "utf8");
              manifest = JSON.parse(raw) as Record<string, unknown>;
            } catch {
              manifest = { version: "0.3.4", services: {} };
            }
            return jsonResponse({
              ok: true,
              emulateActive: Boolean(mockBase),
              embedded: Boolean(embeddedMock),
              mockBaseUrl: mockBase,
              manifest,
            });
          }

          if (method === "GET" && path === "/api/emulators/status") {
            if (!mockBase) {
              return jsonResponse({
                ok: true,
                emulateActive: false,
                embedded: false,
                mockBaseUrl: null,
                activeFaults: [],
                requestCount: 0,
                webhooks: [],
              });
            }
            const cleanBase = mockBase.replace(/\/+$/, "");
            const [faultsRes, reqsRes, trafficRes, whRes] = await Promise.all([
              emulatorFetch(`${cleanBase}/__control/fault`)
                .then((r) => r.json() as Promise<Record<string, unknown>>)
                .catch((): Record<string, unknown> => ({ faults: [] })),
              emulatorFetch(`${cleanBase}/__control/requests?limit=1`)
                .then((r) => r.json() as Promise<Record<string, unknown>>)
                .catch((): Record<string, unknown> => ({})),
              emulatorFetch(`${cleanBase}/_mock/traffic?limit=1`)
                .then((r) => r.json() as Promise<Record<string, unknown>>)
                .catch((): Record<string, unknown> => ({})),
              emulatorFetch(`${cleanBase}/_mock/webhooks`)
                .then((r) => r.json() as Promise<Record<string, unknown>>)
                .catch((): Record<string, unknown> => ({ subscriptions: [] })),
            ]);
            const faultsObj = faultsRes;
            const reqsObj = reqsRes;
            const trafficStats =
              trafficRes.stats && typeof trafficRes.stats === "object" && !Array.isArray(trafficRes.stats)
                ? (trafficRes.stats as Record<string, unknown>)
                : null;
            const trafficTotal = typeof trafficStats?.total === "number" ? trafficStats.total : 0;
            const ctrlTotal = typeof reqsObj.total === "number" ? reqsObj.total : 0;
            const whObj = whRes;
            return jsonResponse({
              ok: true,
              emulateActive: true,
              embedded: Boolean(embeddedMock),
              mockBaseUrl: mockBase,
              activeFaults: Array.isArray(faultsObj.armed)
                ? faultsObj.armed
                : Array.isArray(faultsObj.faults)
                  ? faultsObj.faults
                  : Array.isArray(faultsObj.rules)
                    ? faultsObj.rules
                    : [],
              requestCount: Math.max(ctrlTotal, trafficTotal),
              webhooks: Array.isArray(whObj.subscriptions) ? whObj.subscriptions : [],
            });
          }

          if (method === "GET" && path === "/api/emulators/requests") {
            if (!mockBase) {
              return jsonResponse({ ok: true, emulateActive: false, requests: [], entries: [], total: 0 });
            }
            const cleanBase = mockBase.replace(/\/+$/, "");
            const service = url.searchParams.get("service")?.trim() || undefined;
            const status = url.searchParams.get("status")?.trim() || undefined;
            const limit = url.searchParams.get("limit")?.trim() || "100";
            const ctrlQs = new URLSearchParams({ limit });
            const trafficQs = new URLSearchParams({ limit });
            if (service) trafficQs.set("service", service);
            if (status) trafficQs.set("status", status);
            const [ctrlData, trafficData] = await Promise.all([
              emulatorFetch(`${cleanBase}/__control/requests?${ctrlQs.toString()}`)
                .then((r) => r.json() as Promise<Record<string, unknown>>)
                .catch((): Record<string, unknown> => ({ requests: [] })),
              emulatorFetch(`${cleanBase}/_mock/traffic?${trafficQs.toString()}`)
                .then((r) => r.json() as Promise<Record<string, unknown>>)
                .catch((): Record<string, unknown> => ({ entries: [] })),
            ]);
            const inferServiceFromPath = (reqPath: string): string => {
              const segs = reqPath.split("/").filter(Boolean);
              if (segs.length === 0) return "mock";
              if (segs[0] === "ops" && segs[1]) return segs[1];
              if (segs[0] === "wda" && segs[1] === "adb") return "devices";
              return segs[0] ?? "mock";
            };
            const trafficEntries = Array.isArray(trafficData.entries)
              ? (trafficData.entries as Array<Record<string, unknown>>)
              : [];
            const ctrlRequests = Array.isArray(ctrlData.requests)
              ? (ctrlData.requests as Array<Record<string, unknown>>)
              : [];
            const normalized =
              trafficEntries.length > 0
                ? trafficEntries.map((entry) => ({
                    ...entry,
                    service:
                      typeof entry.service === "string" && entry.service.trim()
                        ? entry.service
                        : inferServiceFromPath(typeof entry.path === "string" ? entry.path : ""),
                    status: typeof entry.status === "number" ? entry.status : 200,
                    latencyMs:
                      typeof entry.latencyMs === "number"
                        ? entry.latencyMs
                        : typeof entry.durationMs === "number"
                          ? entry.durationMs
                          : 0,
                  }))
                : ctrlRequests
                    .map((entry) => {
                      const entryPath = typeof entry.path === "string" ? entry.path : "";
                      const inferred =
                        typeof entry.service === "string" && entry.service.trim()
                          ? entry.service
                          : inferServiceFromPath(entryPath);
                      const entryStatus =
                        typeof entry.status === "number"
                          ? entry.status
                          : typeof entry.statusCode === "number"
                            ? entry.statusCode
                            : 200;
                      return {
                        ...entry,
                        service: inferred,
                        status: entryStatus,
                        latencyMs: typeof entry.latencyMs === "number" ? entry.latencyMs : 0,
                      };
                    })
                    .filter((entry) => (!service || entry.service === service) && (!status || String(entry.status) === status));
            return jsonResponse({
              ok: true,
              emulateActive: true,
              requests: normalized,
              entries: trafficEntries,
              total: normalized.length,
            });
          }

          if (method === "GET" && path === "/api/emulators/state") {
            if (!mockBase) {
              return jsonResponse({ ok: true, emulateActive: false, state: {} });
            }
            const service = url.searchParams.get("service")?.trim();
            const qs = service ? `?service=${encodeURIComponent(service)}` : "";
            return proxyMock(`/__control/state${qs}`);
          }

          if (path === "/api/emulators/fault") {
            if (method === "GET") {
              if (!mockBase) {
                return jsonResponse({ ok: true, emulateActive: false, faults: [], rules: [] });
              }
              return proxyMock("/__control/fault");
            }
            if (method === "POST") {
              const body = await readJsonBody(request);
              const res = await proxyMock("/__control/fault", { method: "POST", body });
              eventHub.publish("compliance", { action: "emulator_fault_set", service: body.service ?? "*" });
              return res;
            }
            if (method === "DELETE") {
              const id = url.searchParams.get("id")?.trim();
              const qs = id ? `?id=${encodeURIComponent(id)}` : "";
              const res = await proxyMock(`/__control/fault${qs}`, { method: "DELETE" });
              eventHub.publish("compliance", { action: "emulator_fault_cleared", id: id ?? null });
              return res;
            }
          }

          if (method === "GET" && path === "/api/emulators/citizens") {
            if (!mockBase) {
              return jsonResponse({ ok: true, emulateActive: false, total: 0, citizens: [] });
            }
            return proxyMock(`/__control/citizens${url.search}`);
          }

          if (method === "POST" && path === "/api/emulators/citizens") {
            const body = await readJsonBody(request);
            return proxyMock("/__control/citizens", { method: "POST", body });
          }

          if (method === "POST" && path === "/api/emulators/citizens/tick") {
            const body = await readJsonBody(request).catch(() => ({}));
            const res = await proxyMock("/__control/citizens/tick", { method: "POST", body });
            eventHub.publish("outreach", { action: "emulator_citizens_ticked" });
            return res;
          }

          const citizenTriggerMatch = /^\/api\/emulators\/citizens\/([^/]+)\/trigger$/.exec(path);
          if (method === "POST" && citizenTriggerMatch?.[1]) {
            const citizenId = decodeURIComponent(citizenTriggerMatch[1]);
            const body = await readJsonBody(request);
            const res = await proxyMock(
              `/__control/citizens/${encodeURIComponent(citizenId)}/trigger`,
              { method: "POST", body },
            );
            eventHub.publish("outreach", {
              action: "emulator_citizen_triggered",
              citizenId,
              triggerAction: body.action ?? null,
            });
            return res;
          }

          const citizenGetMatch = /^\/api\/emulators\/citizens\/([^/]+)$/.exec(path);
          if (method === "GET" && citizenGetMatch?.[1]) {
            const citizenId = decodeURIComponent(citizenGetMatch[1]);
            return proxyMock(`/__control/citizens/${encodeURIComponent(citizenId)}`);
          }

          if (method === "POST" && path === "/api/emulators/reset") {
            const body = await readJsonBody(request).catch(() => ({}));
            const res = await proxyMock("/__control/reset", { method: "POST", body });
            if (mockBase && serverBaseUrl) {
              await registerEmbeddedWebhooks(mockBase, serverBaseUrl).catch(() => undefined);
            }
            eventHub.publish("overview", { action: "emulator_reset" });
            return res;
          }

          if (method === "POST" && path === "/api/emulators/simulate/webhook") {
            const body = await readJsonBody(request);
            const res = await proxyMock("/_mock/webhooks/trigger", { method: "POST", body });
            eventHub.publish("outreach", { action: "emulator_webhook_triggered", service: body.service ?? null });
            return res;
          }

          if (method === "POST" && path === "/api/emulators/simulate/gmail-inject") {
            const body = await readJsonBody(request);
            const normalizedBody: Record<string, unknown> = {
              ...body,
              ...(typeof body.fromEmail !== "string" && typeof body.from === "string" && body.from.trim()
                ? { fromEmail: body.from.trim() }
                : {}),
              ...(typeof body.snippet !== "string" && typeof body.body === "string" && body.body.trim()
                ? { snippet: body.body.trim() }
                : {}),
            };
            const res = await proxyMock("/_mock/gmail/inject", { method: "POST", body: normalizedBody });
            eventHub.publish("outreach", { action: "emulator_gmail_injected" });
            return res;
          }

          if (method === "POST" && path === "/api/emulators/simulate/dtmf") {
            const body = await readJsonBody(request);
            const res = await proxyMock("/_mock/twilio/dtmf", { method: "POST", body });
            eventHub.publish("bd_deal", { action: "emulator_dtmf_simulated" });
            return res;
          }

          if (method === "POST" && path === "/api/emulators/simulate/social-inbound") {
            const body = await readJsonBody(request);
            const res = await proxyMock("/_mock/social/inbound", { method: "POST", body });
            eventHub.publish("outreach", { action: "emulator_social_inbound", platform: body.platform ?? "x" });
            return res;
          }

          if (method === "POST" && path === "/api/emulators/simulate/llm-script") {
            const body = await readJsonBody(request);
            return proxyMock("/_mock/llm/script", { method: "POST", body });
          }

          if (method === "POST" && path === "/api/emulators/simulate/device-telemetry") {
            const body = await readJsonBody(request);
            const res = await proxyMock("/_mock/devices/telemetry", { method: "POST", body });
            eventHub.publish("device", { action: "emulator_device_telemetry" });
            return res;
          }

          if (method === "POST" && path === "/api/emulators/simulate/clock") {
            const body = await readJsonBody(request);
            return proxyMock("/_mock/clock", { method: "POST", body });
          }

          return jsonResponse({ error: `Unknown emulator route: ${method} ${path}` }, 404);
        }

        // Multi-city launch seeding (POST /api/seed/:city, including /api/seed/nyc)
        const seedCityMatch = /^\/api\/seed\/([^/]+)$/.exec(path);
        if (method === "POST" && seedCityMatch?.[1]) {
          const rawCity = decodeURIComponent(seedCityMatch[1]);
          const city = parseCityParam(rawCity, "city");
          const parsedBody = parseSeedCity(await readJsonBody(request));
          const seeded = await seedCityLaunch(opts.store, city, {
            monthlyBudgetCents: parsedBody.monthlyBudgetCents,
            dailyCapCents: parsedBody.dailyCapCents,
            maxTaskCents: parsedBody.maxTaskCents,
            env,
          });
          if (parsedBody.riskDial !== undefined || parsedBody.billingArmed !== undefined) {
            seeded.campaign = await opts.store.setRiskDial(
              seeded.campaign.id,
              parsedBody.riskDial ?? seeded.campaign.riskDial,
              parsedBody.billingArmed,
            );
          }
          const currentArms = await opts.store.listBanditArms({ campaignId: seeded.campaign.id, limit: 100 });
          if (currentArms.length === 0) {
            for (const track of NYC_MONTH1_BUDGET_TRACKS) {
              const arm = await opts.store.upsertBanditArm({
                id: `arm-${city}-${track.track}`,
                campaignId: seeded.campaign.id,
                armKey: `${city}:${track.track}`,
                label: track.label,
                track: track.track,
                alpha: 1,
                beta: 1,
                weight: track.sharePct / 100,
                spendCents: 0,
                signups: 0,
                stopEvents: 0,
                totalContacts: 0,
                status: "active",
              });
              seeded.banditArms.push(arm);
            }
          }
          analytics.invalidateCache();
          eventHub.publish("overview", {
            action: `seed_${city}`,
            city,
            campaignId: seeded.campaign.id,
          });
          return jsonResponse({ ok: true, ...seeded }, 200);
        }

        // Directory, Multi-city Registry, Desire Lanes, LLM Usage, Suppressions, Core Pressure, Simulator
        if (method === "GET" && path === "/api/cities") {
          return jsonResponse({ cities: await buildCitiesPayload() });
        }
        const cityPatchMatch = /^\/api\/cities\/([^/]+)$/.exec(path);
        if (method === "PATCH" && cityPatchMatch?.[1]) {
          const code = parseCityParam(decodeURIComponent(cityPatchMatch[1]), "city");
          const pack = requireCityPack(code);
          const body = parseCityPackPatch(await readJsonBody(request));
          const existingOverrides = await opts.store.listCityPacksOverrides();
          const current = existingOverrides.find((o) => o.code === code);
          const nextStage = body.stage ?? current?.stage ?? pack.stage;
          const nextConfig: Record<string, unknown> = {
            ...(current?.config ?? {}),
            ...(body.config ?? {}),
            ...(body.platformActive !== undefined ? { platformActive: body.platformActive } : {}),
            ...(body.targetAdultDensity !== undefined ? { targetAdultDensity: body.targetAdultDensity } : {}),
          };
          const override = await opts.store.upsertCityPack(code, nextStage, nextConfig);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "city_pack_updated",
            targetType: "city_pack",
            targetId: code,
            detail: { stage: nextStage },
          });
          analytics.invalidateCache();
          eventHub.publish("overview", { action: "city_updated", city: code, stage: nextStage });
          return jsonResponse({ ok: true, city: code, override });
        }
        if (method === "GET" && path === "/api/directory") {
          const cityParam = url.searchParams.get("city")?.trim().toLowerCase();
          if (cityParam && cityParam !== "all") {
            const pack = requireCityPack(parseCityParam(cityParam, "city"));
            return jsonResponse({
              city: pack.code,
              cityPack: pack,
              agencies: pack.vendors.vettedAgencies,
              platforms: pack.vendors.platforms,
              printers: pack.vendors.printers,
              tracks: NYC_MONTH1_BUDGET_TRACKS,
              connectors: pack.discovery.openDataConnectors,
              corridors: pack.corridors,
            });
          }
          return jsonResponse({
            city: "all",
            agencies: VETTED_NYC_AGENCIES,
            platforms: SELF_SERVICE_PLATFORMS,
            printers: NYC_LOCAL_PRINTERS,
            tracks: NYC_MONTH1_BUDGET_TRACKS,
            weeklyRollout: NYC_MONTH1_WEEKLY_ROLLOUT,
            corridors: NYC_ACTIVATION_CORRIDORS,
            cities: listCityPacks(),
          });
        }
        if (method === "GET" && path === "/api/desire-lanes") {
          return jsonResponse(await buildDesireLanesPayload());
        }
        if (method === "GET" && path === "/api/llm/usage") {
          const dayIso = url.searchParams.get("dayIso")?.trim() || undefined;
          const agentId = url.searchParams.get("agentId")?.trim() || undefined;
          const campaignId = url.searchParams.get("campaignId")?.trim() || undefined;
          return jsonResponse(await buildLlmUsagePayload({ dayIso, agentId, campaignId }));
        }
        if (method === "GET" && path === "/api/llm/trajectories") {
          const q = parsePaginationQuery(url.searchParams);
          const agentId = url.searchParams.get("agentId")?.trim() || undefined;
          const trajectories = await opts.store.listLlmTrajectories({
            agentId,
            campaignId: q.campaignId,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ trajectories });
        }
        if (method === "GET" && path === "/api/suppressions") {
          const q = parsePaginationQuery(url.searchParams);
          const suppressions = await opts.store.listContactSuppressions(q.limit, q.offset);
          return jsonResponse({ suppressions });
        }
        if (method === "POST" && path === "/api/suppressions") {
          const body = parseContactSuppression(await readJsonBody(request));
          const phone = normalizeE164Phone(body.phone ?? "");
          const phoneContactHash = phone ? keyedContactHash("phone", phone, env) : null;
          const emailContactHash = body.email ? keyedContactHash("email", body.email, env) : null;
          const resolvedHash = body.contactHash ?? phoneContactHash ?? emailContactHash;
          if (!resolvedHash) {
            throw new HttpValidationError(
              400,
              "INVALID_CONTACT",
              "Could not normalize phone or email for contact suppression hash.",
            );
          }
          if (body.email) {
            compliance.suppression.suppress({
              kind: "email",
              value: body.email,
              scope: "global",
              reason: body.reason,
              source: body.sourceChannel,
              isMinor: body.isMinor,
            });
          }
          if (body.phone) {
            compliance.suppression.suppress({
              kind: "phone",
              value: body.phone,
              scope: "global",
              reason: body.reason,
              source: body.sourceChannel,
              isMinor: body.isMinor,
            });
          }
          compliance.suppression.suppress({
            kind: "handle",
            value: resolvedHash,
            scope: "global",
            reason: body.reason,
            source: body.sourceChannel,
            isMinor: body.isMinor,
          });
          const legacyPhoneHash = body.phone && env.PLATFORM_HASH_KEY ? computeMarketingPhoneHash(body.phone, env.PLATFORM_HASH_KEY) : null;
          const { suppression, platformSuppression } = await recordContactOptOut(opts.store, bridge, {
            suppression: {
              contactHash: resolvedHash,
              reason: body.reason,
              sourceChannel: body.sourceChannel,
              isMinor: body.isMinor,
              minorPhoneE164: resolvedHash === phoneContactHash ? phone : null,
            },
            cancellation: { contactHash: resolvedHash, contactEmail: body.email, reason: body.reason },
            platform: body.phone ? { phone: body.phone, reason: body.isMinor ? "marketing_minor_stop" : body.reason } : null,
            aliases: [
              { contactHash: phoneContactHash, minorPhoneE164: phone },
              { contactHash: legacyPhoneHash, minorPhoneE164: phone },
              { contactHash: emailContactHash },
            ],
            platformHashKey: env.PLATFORM_HASH_KEY,
          });
          await compliance.persistState(opts.store).catch(() => undefined);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "contact_suppressed",
            targetType: "contact_suppression",
            targetId: suppression.contactHash,
            detail: { reason: body.reason, isMinor: body.isMinor, platformSuppression },
          });
          analytics.invalidateCache();
          eventHub.publish("human", {
            action: "suppressed",
            contactHash: suppression.contactHash,
            isMinor: suppression.isMinor,
          });
          if (platformSuppression === "unavailable") {
            return jsonResponse({ ok: false, suppression, platformSuppression, error: "Platform suppression is unavailable." }, 503);
          }
          return jsonResponse({ ok: true, suppression, platformSuppression }, 201);
        }
        const suppressionDeleteMatch = /^\/api\/suppressions\/([^/]+)$/.exec(path);
        if (method === "DELETE" && suppressionDeleteMatch?.[1]) {
          if (!localOperator || deployedEnv) {
            throw new HttpValidationError(
              403,
              "LOCAL_ONLY",
              "Suppression removal is only permitted on the local development marketing server.",
            );
          }
          const contactHash = decodeURIComponent(suppressionDeleteMatch[1]).trim();
          const result = await opts.store.deleteContactSuppression(contactHash);
          if (result.refusedMinor) {
            throw new HttpValidationError(
              403,
              "MINOR_SUPPRESSION_PERMANENT",
              "Minor suppressions are permanent and cannot be removed.",
            );
          }
          if (!result.deleted) {
            throw new HttpValidationError(404, "NOT_FOUND", `Suppression not found: ${contactHash}`);
          }
          compliance.removeSuppression(contactHash);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "contact_suppression_removed",
            targetType: "contact_suppression",
            targetId: contactHash,
            detail: {},
          });
          analytics.invalidateCache();
          eventHub.publish("compliance", {
            action: "suppression_removed",
            contactHash,
          });
          return jsonResponse({ ok: true, deleted: true, contactHash });
        }
        if (method === "GET" && path === "/api/core-pressure") {
          return jsonResponse(await buildCorePressurePayload());
        }
        if (method === "GET" && path === "/api/bridge/supply-deficits") {
          const cityParam = url.searchParams.get("city")?.trim().toLowerCase() || null;
          const [deficits, sourcing] = await Promise.all([
            typeof bridge.getSupplyDeficits === "function"
              ? bridge.getSupplyDeficits(cityParam).catch(() => [])
              : Promise.resolve([]),
            fetchAnonymizedSourcingDemand(cityParam, { env }).catch(() => ({
              ok: false,
              status: 0,
              skipped: true,
              data: undefined,
            })),
          ]);
          const demandMultipliers = computeDemandSteeringWeights(deficits);
          return jsonResponse({
            ok: true,
            city: cityParam,
            deficits,
            demandMultipliers,
            sourcingDemand: sourcing.ok ? (sourcing.data?.demand ?? []) : [],
          });
        }
        if (method === "POST" && path === "/api/simulate/launch") {
          if (deployedEnv) {
            throw new HttpValidationError(
              403,
              "SIM_DISABLED_IN_DEPLOYED_ENV",
              "Simulation launch is disabled in staging/production.",
            );
          }
          const rl = compliance.checkRouteRateLimit("simulate_launch", 30, 60_000, 10);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const body = parseSimRequest(await readJsonBody(request));
          const days = Math.min(30, body.days ?? (body.quick ? 10 : 30));
          const seeds = (body.seeds ?? [11]).slice(0, 4);
          const summary = await runMarketingSim({
            seed: seeds[0],
            days,
            cities: body.cities,
            monthlyBudgetCents: body.monthlyBudgetCents,
            quick: body.quick,
          });
          return jsonResponse({ ok: true, summary }, 200);
        }

        // Campaigns
        if (method === "GET" && path === "/api/campaigns") {
          const q = parsePaginationQuery(url.searchParams);
          const appIdRaw = url.searchParams.get("appId")?.trim();
          const campaigns = await opts.store.listCampaigns({
            city: q.city,
            appId: (appIdRaw || undefined) as Campaign["appId"] | undefined,
            status: (q.status || undefined) as Campaign["status"] | undefined,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ campaigns });
        }
        if (method === "POST" && path === "/api/campaigns") {
          const body = parseCreateCampaign(await readJsonBody(request));
          const campaign = await opts.store.createCampaign(body);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "campaign_created",
            targetType: "campaign",
            targetId: campaign.id,
            detail: { slug: campaign.slug, city: campaign.city, appId: campaign.appId },
          });
          analytics.invalidateCache();
          eventHub.publish("campaign", { action: "created", id: campaign.id });
          return jsonResponse({ campaign }, 201);
        }
        const riskDialMatch = /^\/api\/campaigns\/([^/]+)\/risk-dial$/.exec(path);
        if (method === "POST" && riskDialMatch?.[1]) {
          const id = decodeURIComponent(riskDialMatch[1]);
          const body = parseRiskDialUpdate(await readJsonBody(request));
          const campaign = await opts.store.setRiskDial(id, body.riskDial, body.billingArmed);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "risk_dial_changed",
            targetType: "campaign",
            targetId: campaign.id,
            detail: { riskDial: campaign.riskDial, billingArmed: campaign.billingArmed },
          });
          analytics.invalidateCache();
          eventHub.publish("campaign", {
            action: "risk_dial",
            id: campaign.id,
            riskDial: campaign.riskDial,
            billingArmed: campaign.billingArmed,
          });
          return jsonResponse({ campaign });
        }
        const campaignPatchMatch = /^\/api\/campaigns\/([^/]+)$/.exec(path);
        if ((method === "PATCH" || method === "PUT") && campaignPatchMatch?.[1]) {
          const id = decodeURIComponent(campaignPatchMatch[1]);
          const body = parseUpdateCampaign(await readJsonBody(request));
          const campaign = await opts.store.updateCampaign(id, body);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "campaign_updated",
            targetType: "campaign",
            targetId: campaign.id,
            detail: {
              status: campaign.status,
              riskDial: campaign.riskDial,
              billingArmed: campaign.billingArmed,
              slopCashEnabled: campaign.slopCashEnabled,
              monthlyBudgetCents: campaign.monthlyBudgetCents,
            },
          });
          analytics.invalidateCache();
          eventHub.publish("campaign", { action: "updated", id: campaign.id });
          return jsonResponse({ campaign });
        }

        // Agents
        if (method === "GET" && path === "/api/agents") {
          const q = parsePaginationQuery(url.searchParams);
          const agents = await opts.store.listAgents({ limit: q.limit, offset: q.offset });
          return jsonResponse({ agents });
        }
        if (method === "POST" && path === "/api/agents") {
          const body = parseCreateAgent(await readJsonBody(request));
          const agent = await agentManager.registerAgent(body);
          eventHub.publish("agent", { action: "registered", id: agent.id });
          return jsonResponse({ agent }, 201);
        }
        const agentProviderMatch = /^\/api\/agents\/([^/]+)\/provider$/.exec(path);
        if (method === "POST" && agentProviderMatch?.[1]) {
          const id = decodeURIComponent(agentProviderMatch[1]);
          const body = parseAgentProvider(await readJsonBody(request));
          const existing = await opts.store.getAgent(id);
          if (!existing) throw new HttpValidationError(404, "NOT_FOUND", `Agent not found: ${id}`);
          const failover =
            body.failoverProvider === undefined ? existing.failoverProvider : body.failoverProvider;
          const agent = await opts.store.updateAgent(id, {
            provider: body.provider,
            failoverProvider: failover,
            sessionRef: `sub:${body.provider}:${existing.personaId}`,
          });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "agent_provider_switched",
            targetType: "agent",
            targetId: agent.id,
            detail: { provider: body.provider, failoverProvider: failover },
          });
          eventHub.publish("agent", { action: "provider_switched", id: agent.id, provider: body.provider });
          return jsonResponse({ agent });
        }
        const agentPatchMatch = /^\/api\/agents\/([^/]+)$/.exec(path);
        if (method === "PATCH" && agentPatchMatch?.[1]) {
          const id = decodeURIComponent(agentPatchMatch[1]);
          const body = parseAgentPatch(await readJsonBody(request));
          const existing = await opts.store.getAgent(id);
          if (!existing) throw new HttpValidationError(404, "NOT_FOUND", `Agent not found: ${id}`);
          const patch: Partial<Omit<MarketingAgent, "id" | "personaId">> = {};
          if (body.provider !== undefined) {
            patch.provider = body.provider;
            patch.sessionRef = `sub:${body.provider}:${existing.personaId}`;
          }
          if (body.dailyTurnCap !== undefined) {
            patch.dailyTurnCap = body.dailyTurnCap;
          }
          const agent = await opts.store.updateAgent(id, patch);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "agent_updated",
            targetType: "agent",
            targetId: agent.id,
            detail: { provider: agent.provider, dailyTurnCap: agent.dailyTurnCap },
          });
          eventHub.publish("agent", { action: "updated", id: agent.id });
          return jsonResponse({ agent });
        }
        const agentTickMatch = /^\/api\/agents\/([^/]+)\/tick$/.exec(path);
        if (method === "POST" && agentTickMatch?.[1]) {
          const rl = compliance.checkRouteRateLimit("agent_tick", 60, 60_000, 15);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const id = decodeURIComponent(agentTickMatch[1]);
          const body = parseAgentTick(await readJsonBody(request));
          const targetContact =
            body.targetHumanId || body.targetStopped !== undefined || body.lastMessageText
              ? {
                  id: body.targetHumanId ?? undefined,
                  stopped: body.targetStopped,
                  lastMessageText: body.lastMessageText,
                }
              : null;
          const result = await agentManager.dispatchTurn(id, body.prompt, {
            campaignId: body.campaignId ?? null,
            channel: body.channel,
            targetContact,
            untrustedContext: body.untrustedContext,
            lockdown: body.lockdown,
            allowFailover: body.allowFailover,
            dryRun: body.dryRun,
          });
          eventHub.publish("agent", { action: "tick", id, ok: result.ok });
          return jsonResponse(result, result.ok ? 200 : 403);
        }
        const agentPauseMatch = /^\/api\/agents\/([^/]+)\/pause$/.exec(path);
        if (method === "POST" && agentPauseMatch?.[1]) {
          const id = decodeURIComponent(agentPauseMatch[1]);
          const agent = await agentManager.pauseAgent(id);
          eventHub.publish("agent", { action: "paused", id: agent.id });
          return jsonResponse({ agent });
        }
        const agentResumeMatch = /^\/api\/agents\/([^/]+)\/resume$/.exec(path);
        if (method === "POST" && agentResumeMatch?.[1]) {
          const id = decodeURIComponent(agentResumeMatch[1]);
          const agent = await agentManager.resumeAgent(id);
          eventHub.publish("agent", { action: "resumed", id: agent.id });
          return jsonResponse({ agent });
        }

        // Devices
        if (method === "GET" && path === "/api/devices") {
          const q = parsePaginationQuery(url.searchParams);
          const devices = await opts.store.listDevices({ limit: q.limit, offset: q.offset });
          return jsonResponse({ devices });
        }
        if (method === "POST" && path === "/api/devices") {
          const body = parseCreateDevice(await readJsonBody(request));
          const device = await opts.store.upsertDevice({ ...body, preserveCounters: true });
          eventHub.publish("device", { action: "registered", id: device.id });
          return jsonResponse({ device }, 201);
        }
        if (method === "POST" && path === "/api/devices/scan") {
          const scan = await deviceBridge.scanConnectedDevices();
          const upserted: DeviceNode[] = [];
          for (const scanned of scan.devices) {
            const node = toDeviceNode(scanned, clock);
            upserted.push(
              await opts.store.upsertDevice({
                id: node.id,
                label: node.label,
                platform: node.platform,
                hostMachine: node.hostMachine,
                serialOrUdid: node.serialOrUdid,
                batteryPct: node.batteryPct,
                tempC: node.tempC,
                warmupDay: node.warmupDay,
                warmupStage: node.warmupStage,
                dailyActionsUsed: node.dailyActionsUsed,
                dailyActionCap: node.dailyActionCap,
                status: node.status,
                preserveCounters: true,
              }),
            );
          }
          const diagnostics = await deviceBridge.buildSetupDiagnostics();
          eventHub.publish("device", { action: "scanned", count: upserted.length });
          return jsonResponse({ scan, devices: upserted, diagnostics });
        }
        const deviceActionMatch = /^\/api\/devices\/([^/]+)\/action$/.exec(path);
        if (method === "POST" && deviceActionMatch?.[1]) {
          const id = decodeURIComponent(deviceActionMatch[1]);
          let device = await opts.store.getDevice(id);
          if (!device) throw new HttpValidationError(404, "NOT_FOUND", `Device not found: ${id}`);
          const body = parseDeviceAction(await readJsonBody(request));
          if (
            !deviceBridge.isLiveDeviceEnabled() &&
            (body.batteryPct !== undefined || body.tempC !== undefined || body.warmupDay !== undefined)
          ) {
            device = await opts.store.updateDeviceTelemetry(device.id, {
              batteryPct: body.batteryPct ?? device.batteryPct,
              tempC: body.tempC ?? device.tempC,
              warmupDay: body.warmupDay ?? device.warmupDay,
            });
          }
          const leaseHolder = body.leaseHolder ?? "operator";
          const recordInput = {
            deviceId: device.id,
            leaseHolder,
            previewOnly: deviceBridge.isLiveDeviceEnabled() && body.dryRun === true,
            lockdown: Boolean(body.lockdown),
            targetStopped: Boolean(body.targetStopped),
            challengeDetected: body.challengeDetected,
          };
          const reservation: { holder?: string; device?: DeviceNode } = {};
          const context: DeviceActionContext = {
            ...recordInput,
            dryRun: body.dryRun,
            reserveAction: async (telemetry) => {
              const receipt = await opts.store.recordDeviceAction({ ...recordInput, telemetry });
              reservation.device = receipt.device;
              if (receipt.allowed && !recordInput.previewOnly && receipt.device.leaseHolder) reservation.holder = receipt.device.leaseHolder;
              return receipt;
            },
          };
          let result: DeviceExecutionResult;
          try {
            result = await deviceBridge.executeDeviceAction(device, body.action, context);
            if (body.challengeDetected || result.status === "needs_takeover") {
              const updated = await opts.store.recordDeviceAction({ ...recordInput, challengeDetected: true });
              reservation.device = updated.device;
              eventHub.publish("device", { action: "needs_takeover", id: device.id, status: updated.device.status });
            }
          } finally {
            if (reservation.holder) {
              reservation.device = await opts.store.releaseDeviceLease(device.id, reservation.holder);
            }
          }
          if (result.ok) eventHub.publish("device", { action: result.executed ? "executed" : "preview", id: device.id, kind: body.action.kind });
          return jsonResponse({ ...result, device: reservation.device }, result.ok ? 200 : 403);
        }
        const deviceResolveTakeoverMatch = /^\/api\/devices\/([^/]+)\/resolve-takeover$/.exec(path);
        if (method === "POST" && deviceResolveTakeoverMatch?.[1]) {
          const id = decodeURIComponent(deviceResolveTakeoverMatch[1]);
          const existing = await opts.store.getDevice(id);
          if (!existing) throw new HttpValidationError(404, "NOT_FOUND", `Device not found: ${id}`);
          const body = parseResolveDeviceTakeover(await readJsonBody(request));
          const device = await opts.store.resolveDeviceTakeover(id, body);
          if (existing.status === "needs_takeover") eventHub.publish("device", { action: "takeover_resolved", id: device.id, status: device.status });
          return jsonResponse({ ok: true, device });
        }

        // Humans & Hiring Packet
        if (method === "GET" && path === "/api/humans") {
          const q = parsePaginationQuery(url.searchParams);
          const role = url.searchParams.get("role")?.trim() || undefined;
          const stoppedParam = url.searchParams.get("stopped");
          const stopped =
            stoppedParam === "true" || stoppedParam === "1"
              ? true
              : stoppedParam === "false" || stoppedParam === "0"
                ? false
                : undefined;
          const humans = await opts.store.listHumans({
            city: q.city,
            role: role as HumanPartner["role"] | undefined,
            stopped,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ humans });
        }
        if (method === "POST" && path === "/api/humans") {
          const body = parseCreateHuman(await readJsonBody(request));
          const paidRole =
            body.role === "street_worker" || body.role === "creator" || Boolean(body.requireAdult);
          if (
            paidRole &&
            body.lowestAge !== undefined &&
            body.lowestAge !== null &&
            !adultParticipantAge(body.lowestAge)
          ) {
            analytics.recordSafetyViolation("teen_violation");
            throw new PolicyViolationError(
              "UNDERAGE_APPLICANT",
              "inv_adult_only_paid",
              `Paid marketing participant must be at least 18 years old (got ${body.lowestAge}).`,
            );
          }
          const resolvedHandleOrEmailHmac =
            body.contactEmail &&
            (!body.handleOrEmailHmac || body.handleOrEmailHmac.startsWith("email:"))
              ? (keyedContactHash("email", body.contactEmail, env) ?? body.handleOrEmailHmac)
              : body.handleOrEmailHmac;
          const human = await opts.store.upsertHuman({
            ...body,
            handleOrEmailHmac: resolvedHandleOrEmailHmac,
          });
          eventHub.publish("human", { action: "upserted", id: human.id });
          return jsonResponse({ human }, 201);
        }
        const humanStopMatch = /^\/api\/humans\/([^/]+)\/stop$/.exec(path);
        if (method === "POST" && humanStopMatch?.[1]) {
          const id = decodeURIComponent(humanStopMatch[1]);
          const { reason, phone } = parseHumanStop(await readJsonBody(request));
          const human = await recordHumanOptOut(opts.store, { id, reason });
          const rawPhone = phone ? normalizeE164Phone(phone) : null;
          const phoneContactHash = rawPhone ? keyedContactHash("phone", rawPhone, env) : null;
          const legacyPhoneHash =
            rawPhone && env.PLATFORM_HASH_KEY
              ? computeMarketingPhoneHash(rawPhone, env.PLATFORM_HASH_KEY)
              : null;
          const emailHash = human.contactEmail
            ? (keyedContactHash("email", human.contactEmail, env) ?? human.contactEmail)
            : null;
          compliance.suppression.suppress({
            kind: "handle",
            value: human.handleOrEmailHmac,
            scope: "global",
            reason,
            source: "operator_api",
            isMinor: false,
          });
          if (rawPhone) {
            compliance.suppression.suppress({
              kind: "phone",
              value: rawPhone,
              scope: "global",
              reason,
              source: "operator_api",
              isMinor: false,
            });
          }
          if (human.contactEmail) {
            compliance.suppression.suppress({
              kind: "email",
              value: human.contactEmail,
              scope: "global",
              reason,
              source: "operator_api",
              isMinor: false,
            });
          }
          const platformInput = rawPhone ? { phone: rawPhone, reason } : null;
          const stopForward = await recordContactOptOut(opts.store, bridge, {
            suppression: {
              contactHash: human.handleOrEmailHmac,
              reason,
              sourceChannel: "operator_api",
              isMinor: false,
            },
            cancellation: {
              humanIds: [human.id],
              contactHash: human.handleOrEmailHmac,
              contactEmail: human.contactEmail ?? undefined,
              reason,
            },
            platform: platformInput,
            aliases: [
              { contactHash: phoneContactHash },
              { contactHash: legacyPhoneHash },
              { contactHash: emailHash },
            ],
            platformHashKey: env.PLATFORM_HASH_KEY,
          });
          const platformSuppression = stopForward.platformSuppression;
          await incrementBanditStopForCampaign({
            humanId: human.id,
            contactHashes: [human.handleOrEmailHmac, phoneContactHash, legacyPhoneHash, emailHash],
            channel: human.channel,
          });
          await compliance.persistState(opts.store).catch(() => undefined);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "human_stopped",
            targetType: "human",
            targetId: human.id,
            detail: { reason, platformSuppression },
          });
          analytics.invalidateCache();
          eventHub.publish("human", { action: "stopped", id: human.id });
          if (platformSuppression === "unavailable") {
            return jsonResponse(
              { ok: false, human, platformSuppression, error: "Platform suppression is unavailable." },
              503,
            );
          }
          return jsonResponse({ human, platformSuppression });
        }
        const humanW9Match = /^\/api\/humans\/([^/]+)\/w9$/.exec(path);
        if (method === "POST" && humanW9Match?.[1]) {
          const id = decodeURIComponent(humanW9Match[1]);
          const existing = await opts.store.getHuman(id);
          if (!existing) throw new HttpValidationError(404, "NOT_FOUND", `Human not found: ${id}`);
          const verified = parseW9Review(await readJsonBody(request));
          const human = await opts.store.markHumanW9Verified(id, verified);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: verified ? "human_w9_verified" : "human_w9_revoked",
            targetType: "human",
            targetId: human.id,
            detail: { verified, verifiedAt: human.w9VerifiedAt ?? null },
          });
          eventHub.publish("human", { action: "w9_updated", id: human.id, w9Verified: Boolean(human.w9Verified) });
          return jsonResponse({ ok: true, human });
        }
        const humanBanMatch = /^\/api\/humans\/([^/]+)\/ban$/.exec(path);
        if (method === "POST" && humanBanMatch?.[1]) {
          const id = decodeURIComponent(humanBanMatch[1]);
          const body = parseHumanBan(await readJsonBody(request));
          const human = await opts.store.markHumanBanned(id, body.reason);
          compliance.suppression.suppress({
            kind: "handle",
            value: human.handleOrEmailHmac,
            scope: "global",
            reason: body.reason,
            source: "operator_api",
            isMinor: false,
          });
          await opts.store.recordContactSuppression({
            contactHash: human.handleOrEmailHmac,
            reason: body.reason,
            sourceChannel: "operator_api",
            isMinor: false,
          });
          if (human.contactEmail) {
            compliance.suppression.suppress({
              kind: "email",
              value: human.contactEmail,
              scope: "global",
              reason: body.reason,
              source: "operator_api",
              isMinor: false,
            });
            const emailHash = keyedContactHash("email", human.contactEmail, env) ?? human.contactEmail;
            if (emailHash !== human.handleOrEmailHmac) {
              await opts.store.recordContactSuppression({
                contactHash: emailHash,
                reason: body.reason,
                sourceChannel: "operator_api",
                isMinor: false,
              });
            }
          }
          await opts.store.cancelPendingOutreachForContact({
            humanIds: [human.id],
            contactHash: human.handleOrEmailHmac,
            contactEmail: human.contactEmail ?? undefined,
            reason: body.reason,
          });
          await compliance.persistState(opts.store).catch(() => undefined);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "human_banned",
            targetType: "human",
            targetId: human.id,
            detail: { reason: body.reason },
          });
          analytics.invalidateCache();
          eventHub.publish("human", { action: "banned", id: human.id });
          return jsonResponse({ human });
        }
        const humanScreenMatch = /^\/api\/humans\/([^/]+)\/screen$/.exec(path);
        if (method === "POST" && humanScreenMatch?.[1]) {
          const id = decodeURIComponent(humanScreenMatch[1]);
          const human = await opts.store.getHuman(id);
          if (!human) throw new HttpValidationError(404, "NOT_FOUND", `Human not found: ${id}`);
          const rawScreenBody = await readJsonBody(request);
          const body = parseHumanScreen(rawScreenBody);
          const rawPhone =
            typeof rawScreenBody.phoneE164 === "string" && rawScreenBody.phoneE164.trim()
              ? rawScreenBody.phoneE164.trim()
              : typeof Reflect.get(human, "contactPhone") === "string"
                ? String(Reflect.get(human, "contactPhone")).trim()
                : "";
          if (rawPhone) {
            const screenCampaign =
              (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0] ??
              (await opts.store.listCampaigns({ limit: 1 }))[0] ??
              null;
            const lookup = screenCampaign
              ? await verifyPhoneLineTypeViaTwilio({
                  phoneE164: rawPhone,
                  paidAdapters,
                  campaign: screenCampaign,
                  idempotencyKey: `human-screen-lookup:${human.id}:${clock.now()}`,
                  env,
                }).catch(() => null)
              : null;
            if (lookup?.phoneLineType === "voip") {
              await opts.store
                .recordOperatorAudit({
                  actor: "antifraud_screen",
                  action: "human_screen_voip_blocked",
                  targetType: "human",
                  targetId: human.id,
                  detail: { lineType: lookup.phoneLineType },
                })
                .catch(() => undefined);
              return jsonResponse(
                {
                  ok: false,
                  blocked: true,
                  code: "ANTIFRAUD_VOIP_BLOCKED",
                  reason: "voip_phone_blocked",
                  screen: { passed: false, decision: "rejected_voip" },
                },
                400,
              );
            }
          }
          const filterToken = body.filterToken ?? `SCREEN-${human.city.toUpperCase()}`;
          const replyText =
            body.replyText !== undefined
              ? body.replyText
              : [
                  filterToken,
                  body.experience ?? "",
                  body.availability ?? "",
                  body.hasSmartphone ? "has smartphone" : "",
                ]
                  .filter(Boolean)
                  .join(" ");
          const statedAge =
            body.statedAge !== undefined ? body.statedAge : (body.ageYears ?? human.lowestAge ?? null);
          const result = await crowdsourcing.screenAndAssignApplicant({
            humanId: human.id,
            replyText,
            statedAge,
            city: human.city,
            filterToken,
            hasPriorExperience:
              body.hasPriorExperience ?? Boolean(body.experience && body.experience.trim().length >= 8),
            hasIntroClip: body.hasIntroClip ?? Boolean(body.hasSmartphone),
            taskId: body.assign === false ? undefined : body.taskId,
          });
          eventHub.publish("human", { action: "screened", id: human.id, decision: result.screen.decision });
          if (result.task) {
            eventHub.publish("task", { action: "assigned", id: result.task.id, humanId: human.id });
          }
          return jsonResponse(result, result.screen.passed ? 200 : 400);
        }
        if (method === "POST" && path === "/api/hiring-packet") {
          const body = parseHiringPacket(await readJsonBody(request));
          const city = normalizeCityCode(body.city);
          const packet = crowdsourcing.buildHiringPacket(body.role, city, body.budgetCents, {
            neighborhood: body.neighborhood,
            qrBatchCode: body.qrBatchCode,
            boroughLicenceRef: body.boroughLicenceRef,
          });
          return jsonResponse({ packet });
        }

        // Tasks
        if (method === "GET" && path === "/api/tasks") {
          const q = parsePaginationQuery(url.searchParams);
          const taskKind = url.searchParams.get("taskKind")?.trim() || undefined;
          const tasks = await opts.store.listTasks({
            campaignId: q.campaignId,
            city: q.city,
            status: (q.status || undefined) as MarketingTask["status"] | undefined,
            taskKind: taskKind as MarketingTask["taskKind"] | undefined,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ tasks });
        }
        if (method === "POST" && path === "/api/tasks") {
          const body = parseCreateTask(await readJsonBody(request));
          if (
            body.tier === 4 &&
            body.assigneeAgeYears !== undefined &&
            body.assigneeAgeYears !== null &&
            !adultParticipantAge(body.assigneeAgeYears)
          ) {
            throw new PolicyViolationError(
              "UNDERAGE_OR_UNKNOWN_WORKER",
              "inv_adult_only_paid",
              `Tier 4 paid human task requires an adult participant aged 18+ (got ${body.assigneeAgeYears}).`,
            );
          }
          const task = await opts.store.createTask(body);
          eventHub.publish("task", { action: "created", id: task.id });
          return jsonResponse({ task }, 201);
        }
        const taskPayMatch = /^\/api\/tasks\/([^/]+)\/pay$/.exec(path);
        if (method === "POST" && taskPayMatch?.[1]) {
          const taskId = decodeURIComponent(taskPayMatch[1]);
          const body = parseTaskPay(await readJsonBody(request));
          const result = await crowdsourcing.payVerifiedTask(taskId, {
            adapterId: body.adapterId,
            idempotencyKey: body.idempotencyKey ?? `task-pay:${taskId}`,
            externalRef: body.externalRef,
            fromReserve: body.fromReserve,
            slopCashEnvEnabled: slopCashBridge.isEnabled(),
          });
          if (result.payoutError) {
            return jsonResponse({ error: result.payoutError, code: "PAYOUT_BLOCKED", ...result }, 403);
          }
          const action = result.payoutAuthorized ? "paid" : "payout_pending";
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: `task_${action}`,
            targetType: "task",
            targetId: taskId,
            detail: { amountCents: result.task.amountCents, adapterId: body.adapterId },
          });
          analytics.invalidateCache();
          eventHub.publish("task", { action, id: taskId, amountCents: result.task.amountCents });
          return jsonResponse({ ok: true, ...result, entry: result.budgetEntry }, result.payoutAuthorized ? 200 : 202);
        }
        const taskPatchMatch = /^\/api\/tasks\/([^/]+)$/.exec(path);
        if (method === "PATCH" && taskPatchMatch?.[1]) {
          const taskId = decodeURIComponent(taskPatchMatch[1]);
          const body = parseUpdateTask(await readJsonBody(request));
          const task = await opts.store.updateTask(taskId, {
            ...body,
            slopCashEnvEnabled: slopCashBridge.isEnabled(),
          });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "task_updated",
            targetType: "task",
            targetId: taskId,
            detail: { status: task.status, amountCents: task.amountCents },
          });
          eventHub.publish("task", { action: "updated", id: task.id, status: task.status });
          return jsonResponse({ task });
        }

        // Proofs
        if (method === "GET" && path === "/api/proofs") {
          const q = parsePaginationQuery(url.searchParams);
          const taskId = url.searchParams.get("taskId") ?? undefined;
          const verdict = url.searchParams.get("verdict")?.trim() || undefined;
          const proofs = await opts.store.listProofs({
            taskId,
            verdict: verdict as ProofSubmission["verdict"] | undefined,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ proofs });
        }
        if (method === "POST" && path === "/api/proofs") {
          const rawProofBody = await readJsonBody(request);
          const body = parseSubmitProof(rawProofBody);
          const task = await opts.store.getTask(body.taskId);
          if (!task) throw new HttpValidationError(404, "NOT_FOUND", `Task not found: ${body.taskId}`);

          if (body.checkinMediaHashes && body.checkinMediaHashes.length > 0) {
            for (const hash of body.checkinMediaHashes) {
              const dup = await opts.store.hasMediaHash(hash, task.id);
              if (dup) {
                const claim = await opts.store.createAntiFraudClaim({
                  campaignId: task.campaignId,
                  personKey: task.assigneeHumanId ?? `task:${task.id}`,
                  workerId: task.assigneeHumanId,
                  taskId: task.id,
                  phoneLineType: "unknown",
                  mediaHash: hash,
                  vestingTier: 4,
                  amountCents: task.amountCents,
                  status: "rejected",
                  reason: "duplicate_media_hash",
                });
                eventHub.publish("antifraud", { action: "duplicate_media", claimId: claim.id });
                return jsonResponse(
                  { error: "Duplicate media hash detected across tasks.", code: "DUPLICATE_MEDIA_HASH", claim },
                  400,
                );
              }
            }
          }

          const result = await crowdsourcing.submitAndEvaluateProof({
            ...body, expectedHumanId: body.expectedHumanId === undefined ? task.assigneeHumanId : body.expectedHumanId,
          });
          if (!result.approved) {
            if (!result.proof.ftcDisclosed) {
              analytics.recordSafetyViolation("ftc_violation");
            }
          }
          eventHub.publish("proof", {
            action: "submitted",
            proofId: result.proof.id,
            approved: result.approved,
          });
          if (!result.approved) {
            return jsonResponse(result, 400);
          }
          if (result.payoutError) {
            return jsonResponse(result, 403);
          }
          let workerToMemberIntake: { eligible: boolean; reason?: string; candidateId?: string | null } | undefined;
          if (rawProofBody.proposeMemberIntake === true && task.assigneeHumanId) {
            const human = await opts.store.getHuman(task.assigneeHumanId).catch(() => null);
            if (human) {
              const targetApp: "peon" | "friends" =
                rawProofBody.intakeTargetApp === "friends" ? "friends" : "peon";
              const proposal = buildWorkerToMemberIntakeCandidate({
                task,
                human,
                proof: result.proof,
                targetApp,
              });
              if (proposal.eligible && proposal.candidate) {
                const scored = await intakeBridge
                  .scoreAndRecordCandidate({
                    campaignId: proposal.candidate.campaignId,
                    city: proposal.candidate.city,
                    targetAppId: proposal.candidate.appId,
                    desireLane: proposal.candidate.desireLane,
                    sourcePlatform: proposal.candidate.sourcePlatform,
                    contactIdentifier: proposal.candidate.contactIdentifier,
                    identifierKind: proposal.candidate.identifierKind,
                    statedAge: human.lowestAge ?? task.assigneeAgeYears ?? null,
                    replyOrBioText: proposal.candidate.notes,
                    attendedIrlEvent: proposal.candidate.attendedIrlEvent,
                    valueDelivered: proposal.candidate.valueDelivered,
                  })
                  .catch(() => null);
                workerToMemberIntake = {
                  eligible: true,
                  candidateId: scored?.candidate?.id ?? null,
                };
              } else {
                workerToMemberIntake = {
                  eligible: false,
                  reason: proposal.reason,
                };
              }
            }
          }
          return jsonResponse(
            workerToMemberIntake ? { ...result, workerToMemberIntake } : result,
            201,
          );
        }
        const proofReviewMatch = /^\/api\/proofs\/([^/]+)\/review$/.exec(path);
        if (method === "POST" && proofReviewMatch?.[1]) {
          const proofId = decodeURIComponent(proofReviewMatch[1]);
          const body = parseProofReview(await readJsonBody(request));
          const proof = await opts.store.getProof(proofId);
          if (!proof) throw new HttpValidationError(404, "NOT_FOUND", `Proof not found: ${proofId}`);
          const task = await opts.store.getTask(proof.taskId);
          if (!task) throw new HttpValidationError(404, "NOT_FOUND", `Task not found: ${proof.taskId}`);
          const worker = task.assigneeHumanId ? await opts.store.getHuman(task.assigneeHumanId) : null;
          if (body.verdict === "rejected") {
            const evaluated = await opts.store.evaluateProof(proofId, {
              workerAge: worker?.lowestAge ?? task.assigneeAgeYears ?? null,
              workerBanned: Boolean(worker?.banned),
              decision: body.verdict,
              verifierNotes: body.verifierNotes ?? "operator_rejected",
            });
            if (evaluated.proof.verdict !== "rejected") return jsonResponse(evaluated, 409);
            await opts.store.recordOperatorAudit({
              actor: "operator",
              action: "proof_rejected",
              targetType: "proof",
              targetId: proofId,
              detail: { taskId: task.id, verifierNotes: body.verifierNotes ?? "operator_rejected" },
            });
            eventHub.publish("proof", { action: "reviewed", proofId, verdict: "rejected" });
            return jsonResponse(evaluated);
          }
          const evaluated = await opts.store.evaluateProof(proofId, {
            workerAge: worker?.lowestAge ?? task.assigneeAgeYears ?? null,
            workerBanned: Boolean(worker?.banned),
            verifierNotes: body.verifierNotes,
            decision: body.verdict,
          });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "proof_reviewed",
            targetType: "proof",
            targetId: proofId,
            detail: { taskId: task.id, verdict: evaluated.proof.verdict },
          });
          eventHub.publish("proof", { action: "reviewed", proofId, verdict: evaluated.proof.verdict });
          return jsonResponse(evaluated, evaluated.approved ? 200 : 400);
        }

        // Anti-Fraud
        if (method === "GET" && path === "/api/antifraud") {
          const q = parsePaginationQuery(url.searchParams);
          const personKey = url.searchParams.get("personKey")?.trim() || undefined;
          const workerId = url.searchParams.get("workerId")?.trim() || undefined;
          const claims = await opts.store.listAntiFraudClaims({
            campaignId: q.campaignId,
            personKey,
            workerId,
            status: (q.status || undefined) as AntiFraudClaim["status"] | undefined,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ claims });
        }
        const antifraudPatchMatch = /^\/api\/antifraud\/([^/]+)$/.exec(path);
        if (method === "PATCH" && antifraudPatchMatch?.[1]) {
          const id = decodeURIComponent(antifraudPatchMatch[1]);
          const patch = parseUpdateAntiFraud(await readJsonBody(request));
          const claim = await opts.store.updateAntiFraudClaim(id, patch);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "antifraud_updated",
            targetType: "antifraud_claim",
            targetId: id,
            detail: { status: claim.status, reason: claim.reason },
          });
          eventHub.publish("antifraud", { action: "updated", id: claim.id, status: claim.status });
          return jsonResponse({ claim });
        }
        if (method === "POST" && path === "/api/antifraud") {
          const parsedEval = parseAntiFraudEvaluate(await readJsonBody(request));
          const fallbackCampaignId =
            parsedEval.campaignId ??
            (await opts.store.listCampaigns({ status: "active" }))[0]?.id ??
            NYC_LAUNCH_CAMPAIGN.id;
          const body = parseCreateAntiFraud({
            ...parsedEval.raw,
            campaignId: fallbackCampaignId,
            amountCents: parsedEval.amountCents,
          });
          const campaignId = body.campaignId;
          const personKey = body.personKey;
          const workerId = body.workerId ?? null;
          const taskId = body.taskId ?? null;
          if (body.isMinor) {
            analytics.recordSafetyViolation("teen_violation");
            await opts.store.recordOperatorAudit({
              actor: "operator",
              action: "antifraud_minor_rejected",
              targetType: "antifraud_claim",
              targetId: personKey,
              detail: { campaignId, workerId, amountCents: body.amountCents },
            });
            throw new PolicyViolationError(
              "UNDERAGE_PARTICIPANT",
              "inv_adult_only_paid",
              "Minor participants are forbidden from marketing payout claims.",
            );
          }
          let phoneLineType: PhoneLineType = body.phoneLineType ?? "unknown";
          let phoneLookup: Awaited<ReturnType<typeof verifyPhoneLineTypeViaTwilio>> | null = null;
          if (body.phoneE164) {
            const lookupCampaign =
              (await opts.store.getCampaign(campaignId)) ??
              (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0] ??
              null;
            if (lookupCampaign) {
              phoneLookup = await verifyPhoneLineTypeViaTwilio({
                phoneE164: body.phoneE164,
                paidAdapters,
                campaign: lookupCampaign,
                idempotencyKey: `antifraud-lookup:${campaignId}:${personKey}:${clock.now()}`,
                env,
              });
              phoneLineType = phoneLookup.lookupExecuted ? phoneLookup.phoneLineType : "unknown";
            } else {
              phoneLineType = "unknown";
            }
          }
          const vestingTier = (body.vestingTier ?? 2) as 0 | 1 | 2 | 3 | 4;
          const amountCents = body.amountCents;
          const mediaHash = body.mediaHash ?? null;
          const { evaluation: evalRes, claim: persisted } = await opts.store.evaluateAndRecordClaim({
            campaignId,
            personKey,
            workerId,
            taskId,
            phoneLineType,
            vestingTier,
            amountCents,
            hasW9: parsedEval.hasW9,
            mediaHash,
            clusterId: parsedEval.clusterId,
            clusterQuarantined: parsedEval.clusterQuarantined,
            createdAtIso: parsedEval.createdAtIso ?? new Date(clock.now()).toISOString(),
            organicAnchorVerified: parsedEval.organicAnchorVerified,
            trustedOperator: parsedEval.trustedOperator,
            videoUrl: parsedEval.videoUrl,
            requireVideoUrl: parsedEval.requireVideoUrl,
            tripleFtc: parsedEval.tripleFtc,
            requireTripleFtc: parsedEval.requireTripleFtc,
            phoneLookupBlocked: phoneLookup?.lookupExecuted ? phoneLookup.blocked : undefined,
            smsPumpingRiskScore: phoneLookup?.lookupExecuted ? phoneLookup.smsPumpingRiskScore : undefined,
          });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "antifraud_claim_evaluated",
            targetType: "antifraud_claim",
            targetId: persisted.id,
            detail: { status: persisted.status, amountCents, campaignId },
          });
          eventHub.publish("antifraud", { action: "evaluated", id: persisted.id, status: persisted.status });
          return jsonResponse(
            { evaluation: evalRes, claim: persisted, ...(phoneLookup ? { phoneLookup } : {}) },
            evalRes.status === "rejected" ? 403 : 201,
          );
        }
        if (method === "POST" && path === "/api/antifraud/scan-sybil") {
          const parsedScan = parseAntiFraudScanSybil(await readJsonBody(request));
          const campaignId = parsedScan.campaignId;
          const storedClaims = await opts.store.listAntiFraudClaims({ campaignId, limit: 500 });
          const nodes: SybilClaimNode[] = parsedScan.claims
            ? (parsedScan.claims as unknown as SybilClaimNode[])
            : storedClaims.map((c) => ({
                id: c.id,
                personKey: c.personKey,
                workerId: c.workerId,
                mediaHash: c.mediaHash,
                payoutAccountRef: c.clusterId ?? undefined,
                paidReferred: c.amountCents > 0,
              }));
          const scan = detectSybilCluster(nodes);
          const quarantinedClaimIds: string[] = [];
          for (const cluster of scan.clusters) {
            const count = await opts.store.quarantineClaimsBatch(
              cluster.claimIds,
              cluster.clusterId,
              `sybil_ring:${cluster.reasons.join(",")}`,
            );
            if (count > 0) {
              quarantinedClaimIds.push(...cluster.claimIds);
            }
          }
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "antifraud_sybil_scan",
            targetType: "antifraud_claim",
            targetId: campaignId ?? "all",
            detail: { clustersFound: scan.clusters.length, quarantinedCount: quarantinedClaimIds.length },
          });
          eventHub.publish("antifraud", { action: "sybil_scan", quarantinedCount: quarantinedClaimIds.length });
          return jsonResponse({ scan, quarantinedClaimIds });
        }

        // Contextual Bandit
        if (method === "GET" && path === "/api/bandit") {
          const q = parsePaginationQuery(url.searchParams);
          const rawArms = await opts.store.listBanditArms({
            campaignId: q.campaignId,
            status: (q.status || undefined) as BanditArm["status"] | undefined,
            limit: q.limit,
            offset: q.offset,
          });
          const arms = await enrichBanditArms(rawArms);
          return jsonResponse({ arms });
        }
        if (method === "POST" && path === "/api/bandit") {
          const raw = await readJsonBody(request);
          const fallbackCampaignId =
            typeof raw.campaignId === "string" && raw.campaignId.trim()
              ? raw.campaignId.trim()
              : (await opts.store.listCampaigns({ status: "active" }))[0]?.id ?? NYC_LAUNCH_CAMPAIGN.id;
          const body = parseUpsertBanditArm({
            ...raw,
            campaignId: fallbackCampaignId,
            label: typeof raw.label === "string" && raw.label.trim() ? raw.label : raw.armKey,
            track: typeof raw.track === "string" && raw.track.trim() ? raw.track : "organic_play",
          });
          const arm = await opts.store.upsertBanditArm(body);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "bandit_arm_upserted",
            targetType: "bandit_arm",
            targetId: arm.id,
            detail: { armKey: arm.armKey, status: arm.status, campaignId: arm.campaignId },
          });
          eventHub.publish("bandit", { action: "upserted", id: arm.id });
          return jsonResponse({ arm }, 201);
        }
        const banditPatchMatch = /^\/api\/bandit\/([^/]+)$/.exec(path);
        if (method === "PATCH" && banditPatchMatch?.[1]) {
          const id = decodeURIComponent(banditPatchMatch[1]);
          const patch = parseUpdateBanditArm(await readJsonBody(request));
          const arm = await opts.store.updateBanditArm(id, patch);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "bandit_arm_updated",
            targetType: "bandit_arm",
            targetId: id,
            detail: { status: arm.status, weight: arm.weight },
          });
          eventHub.publish("bandit", { action: "updated", id: arm.id, status: arm.status });
          return jsonResponse({ arm });
        }
        if (method === "POST" && path === "/api/bandit/rebalance") {
          const body = parseBanditRebalance(await readJsonBody(request));
          let campaignId = body.campaignId;
          if (!campaignId) {
            const active = await opts.store.listCampaigns({ status: "active" });
            campaignId = active[0]?.id ?? NYC_LAUNCH_CAMPAIGN.id;
          }
          const campaign = await opts.store.getCampaign(campaignId);
          if (!campaign) throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${campaignId}`);
          const storedArms = await opts.store.listBanditArms({ campaignId: campaign.id, limit: 100 });
          const allocArms = storedArms.map((a) => toAllocatorBanditArm(a, campaign));
          const armById = new Map(storedArms.map((a) => [a.id, a]));
          const availableCents = Math.max(
            0,
            campaign.monthlyBudgetCents - campaign.spentCents - campaign.reservedCents,
          );
          const liveDeficits =
            typeof bridge.getSupplyDeficits === "function"
              ? await bridge.getSupplyDeficits(campaign.city).catch(() => [])
              : [];
          const daemonMultipliers = daemon.getDemandMultipliers();
          const demandMultipliers =
            liveDeficits.length > 0
              ? { ...daemonMultipliers, ...computeDemandSteeringWeights(liveDeficits) }
              : daemonMultipliers;
          const result = computeBanditAllocations({
            campaignId: campaign.id,
            arms: allocArms,
            availableCents,
            seed: body.seed ?? `${campaign.id}:${clock.now()}`,
            nowIso: new Date(clock.now()).toISOString(),
            riskDial: campaign.riskDial,
            billingArmed: campaign.billingArmed,
            dayOfCampaign: body.dayOfCampaign,
            directNoShowRate: body.directNoShowRate,
            demandMultipliers,
          });
          const batchUpdates: BanditArmBatchUpdate[] = result.decisions.map((dec) => {
            const existing = armById.get(dec.armId);
            const nextStatus: BanditArm["status"] =
              dec.state === "auto_killed" || dec.state === "halted_safety"
                ? "killed"
                : dec.state === "paused_low_roi"
                  ? "paused"
                  : "active";
            return {
              id: dec.armId,
              alpha: existing?.alpha ?? 1,
              beta: existing?.beta ?? 1,
              weight: Number((dec.nextShareBps / 10_000).toFixed(4)),
              status: nextStatus,
            };
          });
          const updatedArms = await opts.store.updateBanditArmsBatch(batchUpdates);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "bandit_rebalanced",
            targetType: "campaign",
            targetId: campaign.id,
            detail: { armsUpdated: updatedArms.length, availableCents },
          });
          eventHub.publish("bandit", { action: "rebalanced", campaignId: campaign.id, arms: updatedArms.length });
          return jsonResponse({ rebalance: result, arms: updatedArms });
        }

        // BD Pipeline (both /api/bd and /api/bd-deals aliases)
        if (method === "GET" && (path === "/api/bd" || path === "/api/bd-deals")) {
          const q = parsePaginationQuery(url.searchParams);
          const stage = url.searchParams.get("stage")?.trim() || q.status || undefined;
          const deals = await opts.store.listBdDeals({
            campaignId: q.campaignId,
            city: q.city,
            stage: stage as BdDealStage | undefined,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ deals });
        }
        if (method === "POST" && (path === "/api/bd" || path === "/api/bd-deals")) {
          const parsed = parseCreateBdDeal(await readJsonBody(request));
          // Provenance fields are earned through their own endpoints
          // (callback / contract / stage), exactly as parseBdUpdate
          // refuses them on PATCH: a create must not be able to claim
          // a live, verified, contracted state it never went through.
          const body = {
            ...parsed,
            stage: "prospect" as const,
            phoneCallbackVerified: false,
            contractHash: null,
            qrBatchId: null,
          };
          const boundsCheck = bdEngine.validateDealBoundsForWrite({
            offeredCents: body.offeredCents ?? 0,
            phoneCallbackVerified: body.phoneCallbackVerified,
            contractHash: body.contractHash,
            stage: body.stage,
            qrBatchId: body.qrBatchId,
          });
          if (!boundsCheck.allowed) {
            return jsonResponse(
              {
                ok: false,
                error: boundsCheck.reason ?? "BD deal exceeds max venue offer policy cap.",
                code: "BD_OFFER_CAP_EXCEEDED",
                bounds: boundsCheck,
              },
              403,
            );
          }
          const deal = await opts.store.createBdDeal(body);
          eventHub.publish("bd_deal", { action: "created", id: deal.id });
          return jsonResponse({ deal }, 201);
        }
        const bdStageMatch = /^\/api\/(?:bd|bd-deals)\/([^/]+)\/stage$/.exec(path);
        if (method === "POST" && bdStageMatch?.[1]) {
          const id = decodeURIComponent(bdStageMatch[1]);
          const deal = await opts.store.getBdDeal(id);
          if (!deal) throw new HttpValidationError(404, "NOT_FOUND", `BD deal not found: ${id}`);
          const body = parseBdStage(await readJsonBody(request));
          const transition = bdEngine.transitionStage(deal, body.stage, {
            notes: body.notes,
          });
          if (!transition.allowed) {
            return jsonResponse(
              { error: transition.reason ?? "Illegal BD stage transition", deal, transition },
              403,
            );
          }
          const updated = await opts.store.updateBdDeal(id, {
            expected: deal,
            stage: transition.deal.stage,
            notes: transition.deal.notes,
          });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "bd_stage_changed",
            targetType: "bd_deal",
            targetId: updated.id,
            detail: { from: deal.stage, to: updated.stage },
          });
          eventHub.publish("bd_deal", { action: "stage", id: updated.id, stage: updated.stage });
          return jsonResponse({ deal: updated, transition });
        }
        const bdCallbackMatch = /^\/api\/(?:bd|bd-deals)\/([^/]+)\/callback$/.exec(path);
        if (method === "POST" && bdCallbackMatch?.[1]) {
          const id = decodeURIComponent(bdCallbackMatch[1]);
          const deal = await opts.store.getBdDeal(id);
          if (!deal) throw new HttpValidationError(404, "NOT_FOUND", `BD deal not found: ${id}`);
          const body = parseBdCallback(await readJsonBody(request));
          if (body.pin) {
            const validPin = parseDtmfPin(body.pin, "pin");
            const verified = await bdEngine.verifyPersistedDtmfPin(id, validPin, dtmfSecret, deal.businessPhone ?? null);
            if (!verified.verified) {
              const status =
                verified.reason === "dtmf_challenge_missing_or_expired" ? 400 : 403;
              return jsonResponse({ error: verified.reason ?? "PIN mismatch", verified: false }, status);
            }
            const updated = await opts.store.updateBdDeal(id, { expected: deal, phoneCallbackVerified: true });
            await opts.store.recordOperatorAudit({
              actor: "operator",
              action: "bd_callback_verified",
              targetType: "bd_deal",
              targetId: id,
              detail: {},
            });
            eventHub.publish("bd_deal", { action: "callback_verified", id: updated.id });
            return jsonResponse({ verified: true, deal: updated });
          }
          if (body.businessPhone && deal.businessPhone && body.businessPhone !== deal.businessPhone) {
            throw new HttpValidationError(409, "BD_PHONE_MISMATCH", "Use the recorded business phone.");
          }
          const phone = deal.businessPhone || body.businessPhone;
          if (!phone) {
            throw new HttpValidationError(400, "REQUIRED_FIELD", "businessPhone is required to issue DTMF callback.");
          }
          if (body.contractHash && (!deal.phoneCallbackVerified || !deal.contractText ||
              body.contractHash !== deal.contractHash || deal.contractAcceptedAt || !deal.businessPhone)) {
            throw new HttpValidationError(409, "BD_CONTRACT_MISMATCH", "Review the current unsigned agreement.");
          }
          if (!deal.businessPhone) await opts.store.updateBdDeal(id, { expected: deal, businessPhone: phone });
          const signingKey = body.contractHash ? clickwrapSecret(id, phone, body.contractHash) : dtmfSecret;
          const issued = await bdEngine.createPersistedDtmfChallenge(id, phone, signingKey);
          const voicePin = issued.plaintextPinForVoice || issued.expectedPin || "";
          const campaign =
            (await opts.store.getCampaign(deal.campaignId)) ??
            (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0] ??
            null;
          let voiceCall: Awaited<ReturnType<typeof paidAdapters.execute<"sms_voice">>> | null = null;
          if (campaign && voicePin) {
            const normalizedPhone = normalizeE164Phone(phone) ?? phone;
            if (/^\+[1-9]\d{6,14}$/.test(normalizedPhone)) {
              const spacedPin = voicePin.split("").join(", ");
              const spokenVenueName =
                deal.venueName.replace(/\s*\(Principal:[^)]*\)/gi, "").trim() || deal.venueName;
              const gatherActionUrl = !body.contractHash && serverBaseUrl
                ? `${serverBaseUrl}/api/webhooks/twilio?dealId=${encodeURIComponent(id)}`
                : undefined;
              voiceCall = await paidAdapters.execute(
                "sms_voice",
                {
                  action: "voice",
                  toE164: normalizedPhone,
                  body: body.contractHash
                    ? `This is The Network. Only enter this code if you have reviewed and agree to the venue agreement for ${spokenVenueName}. Your confirmation code is ${spacedPin}.`
                    : `Hi, this is an automated 15-second verification call from The Network for ${spokenVenueName}. Your 6-digit verification code is ${spacedPin}. Again, ${spacedPin}. Enter all 6 digits on your keypad.`,
                  optedIn: true,
                  gatherActionUrl,
                },
                {
                  spend: spendAuthFromCampaign(campaign, 5, {
                    tier: 3,
                    useSlopCash: false,
                    env,
                  }),
                  idempotencyKey: `bd-dtmf:${id}:${issued.challenge.issuedAtIso}`,
                  campaignId: campaign.id,
                  preferredProvider: "twilio",
                },
              );
            }
          }
          const { pinHash: _redactedPinHash, ...publicChallenge } = issued.challenge;
          const safeVoiceCall = voiceCall
            ? (() => {
                const redacted = redactVoiceCallReceipt(
                  voiceCall as unknown as Record<string, unknown>,
                  voicePin,
                );
                return issued.pinRedacted ? { ...redacted, data: null } : redacted;
              })()
            : null;
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "bd_callback_issued",
            targetType: "bd_deal",
            targetId: id,
            detail: {
              expiresAtIso: issued.challenge.expiresAtIso,
              voiceDispatched: Boolean(voiceCall?.ok),
              voiceMode: voiceCall?.mode ?? null,
            },
          });
          return jsonResponse({
            challenge: publicChallenge,
            pinRedacted: issued.pinRedacted,
            ...(!issued.pinRedacted && issued.expectedPin ? { expectedPin: issued.expectedPin } : {}),
            ...(safeVoiceCall ? { voiceCall: safeVoiceCall } : {}),
          });
        }
        const bdShipKitMatch = /^\/api\/(?:bd|bd-deals)\/([^/]+)\/ship-kit$/.exec(path);
        if (method === "POST" && bdShipKitMatch?.[1]) {
          const id = decodeURIComponent(bdShipKitMatch[1]);
          const deal = await opts.store.getBdDeal(id);
          if (!deal) throw new HttpValidationError(404, "NOT_FOUND", `BD deal not found: ${id}`);
          const bounds = bdEngine.evaluateBounds(deal);
          if (!bounds.allowed) {
            return jsonResponse({ ok: false, error: bounds.reason ?? "BD deal out of bounds for kit shipment", bounds }, 403);
          }
          const body = parseBdShipKit(await readJsonBody(request));
          const kitCampaign =
            (await opts.store.getCampaign(deal.campaignId)) ??
            (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0] ??
            null;
          const result = await prepareBdKitShipment({
            deal,
            store: opts.store,
            engine: bdEngine,
            clock,
            printQty: body.printQty,
            ...(kitCampaign
              ? {
                  paidAdapters: buildBdKitPaidAdapterBridge(kitCampaign, deal),
                  dryRun: !paidAdapters.isLiveBillingEnabled() && resolveMockBaseUrl(env) === null,
                }
              : {}),
          });
          if (result.auditScheduledFor) {
            await opts.store
              .updateBdDeal(result.deal.id, { auditDueAt: result.auditScheduledFor })
              .catch(() => undefined);
          }
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "bd_kit_shipped",
            targetType: "bd_deal",
            targetId: result.deal.id,
            detail: { qrBatchId: result.qrBatch.id, printQty: body.printQty ?? null, auditDueAt: result.auditScheduledFor ?? null },
          });
          eventHub.publish("bd_deal", { action: "kit_shipped", id: result.deal.id, qrBatchId: result.qrBatch.id });
          return jsonResponse({ ok: true, ...result });
        }
        const bdSyncVenueMatch = /^\/api\/(?:bd|bd-deals)\/([^/]+)\/sync-venue$/.exec(path);
        if (method === "POST" && bdSyncVenueMatch?.[1]) {
          const id = decodeURIComponent(bdSyncVenueMatch[1]);
          const deal = await opts.store.getBdDeal(id);
          if (!deal) throw new HttpValidationError(404, "NOT_FOUND", `BD deal not found: ${id}`);
          const rawBody = await readJsonBody(request);
          const obj = rawBody;
          const syncResult = await syncVerifiedBdVenueToCore(deal, {
            neighborhood: typeof obj.neighborhood === "string" ? obj.neighborhood : undefined,
            address: typeof obj.address === "string" ? obj.address : undefined,
            category: typeof obj.category === "string" ? obj.category : undefined,
            isBarOnly: typeof obj.isBarOnly === "boolean" ? obj.isBarOnly : undefined,
            nowIso: new Date(clock.now()).toISOString(),
            env,
            fetchFn: opts.discoveryFetch,
          });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "bd_venue_synced_to_core",
            targetType: "bd_deal",
            targetId: deal.id,
            detail: { ok: syncResult.ok, skipped: Boolean(syncResult.skipped), status: syncResult.status, error: syncResult.error ?? null },
          });
          const status = syncResult.ok || syncResult.skipped ? 200 : syncResult.status >= 400 ? syncResult.status : 502;
          return jsonResponse({ ...syncResult, skipped: Boolean(syncResult.skipped) }, status);
        }
        const bdContractMatch = /^\/api\/(?:bd|bd-deals)\/([^/]+)\/contract$/.exec(path);
        if (method === "POST" && bdContractMatch?.[1]) {
          const id = decodeURIComponent(bdContractMatch[1]);
          const deal = await opts.store.getBdDeal(id);
          if (!deal) throw new HttpValidationError(404, "NOT_FOUND", `BD deal not found: ${id}`);
          const body = parseBdContract(await readJsonBody(request));
          const contract = bdEngine.generateClickwrapContract(deal, body.kind);
          const updated = await opts.store.updateBdDeal(id, {
            expected: deal,
            contractHash: contract.contractHash,
            contractText: contract.text,
          });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "bd_contract_generated",
            targetType: "bd_deal",
            targetId: updated.id,
            detail: { kind: body.kind, contractHash: contract.contractHash },
          });
          eventHub.publish("bd_deal", { action: "contract_generated", id: updated.id });
          return jsonResponse({ contract, deal: updated });
        }
        const bdClickwrapMatch = /^\/api\/(?:bd|bd-deals)\/([^/]+)\/clickwrap$/.exec(path);
        if (method === "POST" && bdClickwrapMatch?.[1]) {
          const id = decodeURIComponent(bdClickwrapMatch[1]);
          const deal = await opts.store.getBdDeal(id);
          if (!deal) throw new HttpValidationError(404, "NOT_FOUND", "Unknown venue deal.");
          const body = parseBdAcceptance(await readJsonBody(request));
          if (!deal.phoneCallbackVerified || !deal.businessPhone || !deal.contractText ||
              deal.contractAcceptedAt || deal.contractHash !== body.contractHash ||
              createHash("sha256").update(deal.contractText).digest("hex") !== body.contractHash) {
            throw new HttpValidationError(409, "BD_CONTRACT_MISMATCH", "Review the current unsigned agreement.");
          }
          const key = clickwrapSecret(id, deal.businessPhone, body.contractHash);
          const verified = await bdEngine.verifyPersistedDtmfPin(id, parseDtmfPin(body.pin), key, deal.businessPhone);
          if (!verified.verified) throw new HttpValidationError(403, "BD_CONFIRMATION_REQUIRED", "Invalid confirmation code.");
          const updated = await opts.store.updateBdDeal(id, {
            expected: deal,
            contractAcceptedAt: new Date(clock.now()).toISOString(),
          });
          await opts.store.recordOperatorAudit({
            actor: "verified_business_phone",
            action: "bd_contract_accepted",
            targetType: "bd_deal",
            targetId: id,
            detail: { contractHash: updated.contractHash, acceptedAt: updated.contractAcceptedAt },
          });
          eventHub.publish("bd_deal", { action: "contract_accepted", id });
          return jsonResponse({ deal: updated });
        }
        const bdSendMatch = /^\/api\/(?:bd|bd-deals)\/([^/]+)\/send$/.exec(path);
        if (method === "POST" && bdSendMatch?.[1]) {
          const rl = compliance.checkRouteRateLimit("bd_send", 60, 60_000, 15);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const id = decodeURIComponent(bdSendMatch[1]);
          const deal = await opts.store.getBdDeal(id);
          if (!deal) throw new HttpValidationError(404, "NOT_FOUND", `BD deal not found: ${id}`);
          const campaign = await opts.store.getCampaign(deal.campaignId);
          if (!campaign) {
            throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${deal.campaignId}`);
          }
          const body = parseBdSend(await readJsonBody(request));
          const toEmail = body.recipientEmail ?? deal.contactEmail ?? "";
          if (!toEmail) {
            throw new HttpValidationError(400, "MISSING_EMAIL", "BD deal has no contactEmail.");
          }
          const agents = await opts.store.listAgents({ limit: 10 });
          const agentId =
            body.agentId ??
            agents.find((a) => a.personaId === "operator")?.id ??
            agents[0]?.id ??
            "agent-operator";
          const defaultPitch = buildBdVenuePitch(deal);
          const subject = body.subject ?? defaultPitch.subject;
          const text = body.body ?? defaultPitch.body;
          const useLocalGmail = localOperator && gmailAdapter.isConfigured() && !body.forceDryRun;
          const requestedMode = body.mode ?? (useLocalGmail ? (gmailAdapter.isSendEnabled() ? "send" : "draft") : "send");
          const dispatched = await dispatchBdEmail({
            deal: { ...deal, contactEmail: toEmail },
            store: opts.store,
            agentId,
            subject,
            body: text,
            toEmail,
            mode: requestedMode,
            bridge,
            compliance,
            clock,
            env,
            lockdown: campaign.riskDial === "lockdown",
            forceDryRun: body.forceDryRun,
            ...(useLocalGmail
              ? { gmailLocal: gmailAdapter }
              : {
                  paidAdapters: buildEmailPaidAdapterBridge(campaign, `bd:${deal.id}`, body.forceDryRun),
                  dryRun: body.forceDryRun === true,
                }),
          });
          await compliance.persistState(opts.store).catch(() => undefined);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "bd_email_sent",
            targetType: "bd_deal",
            targetId: deal.id,
            detail: { ok: dispatched.ok, mode: dispatched.mode, transport: dispatched.transport, reason: dispatched.reason ?? null },
          });
          analytics.invalidateCache();
          eventHub.publish("bd_deal", {
            action: dispatched.ok ? "email_dispatched" : "email_blocked",
            id: dispatched.deal.id,
            stage: dispatched.deal.stage,
          });
          eventHub.publish("outreach", {
            action: "bd_email",
            id: dispatched.outreachMessageId ?? deal.id,
            ok: dispatched.ok,
          });
          const status = dispatched.ok
            ? 200
            : dispatched.blockedStatus === "blocked_stop" || dispatched.blockedStatus === "blocked_policy"
              ? 403
              : 400;
          return jsonResponse(dispatched, status);
        }
        const bdPatchMatch = /^\/api\/(?:bd|bd-deals)\/([^/]+)$/.exec(path);
        if (method === "PATCH" && bdPatchMatch?.[1]) {
          const id = decodeURIComponent(bdPatchMatch[1]);
          const existing = await opts.store.getBdDeal(id);
          if (!existing) throw new HttpValidationError(404, "NOT_FOUND", `BD deal not found: ${id}`);
          const patch = parseBdUpdate(await readJsonBody(request));
          const candidateDeal = {
            ...existing,
            offeredCents: patch.offeredCents ?? existing.offeredCents,
            qrBatchId: patch.qrBatchId !== undefined ? patch.qrBatchId : existing.qrBatchId,
          };
          const boundsCheck = bdEngine.validateDealBoundsForWrite(candidateDeal);
          if (!boundsCheck.allowed) {
            return jsonResponse(
              {
                ok: false,
                error: boundsCheck.reason ?? "BD deal exceeds max venue offer policy cap.",
                code: "BD_OFFER_CAP_EXCEEDED",
                bounds: boundsCheck,
              },
              403,
            );
          }
          const updated = await opts.store.updateBdDeal(id, { ...patch, expected: existing });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "bd_deal_updated",
            targetType: "bd_deal",
            targetId: updated.id,
            detail: { stage: updated.stage, offeredCents: updated.offeredCents },
          });
          eventHub.publish("bd_deal", { action: "updated", id: updated.id });
          return jsonResponse({ deal: updated });
        }

        // Serialized QR Batches
        if (method === "GET" && path === "/api/qr-batches") {
          const q = parsePaginationQuery(url.searchParams);
          const assignedToType = url.searchParams.get("assignedToType")?.trim() || undefined;
          const batches = await opts.store.listQrBatches({
            campaignId: q.campaignId,
            city: q.city,
            assignedToType: assignedToType as Exclude<QrBatch["assignedToType"], null> | undefined,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ batches });
        }
        if (method === "POST" && path === "/api/qr-batches") {
          const body = parseCreateQrBatch(await readJsonBody(request));
          let batch = await opts.store.createQrBatch(body);
          if (body.assignedToType === "bd_deal" && body.assignedToId) {
            const deal = await opts.store.getBdDeal(body.assignedToId);
            if (deal) {
              await opts.store.updateBdDeal(deal.id, { qrBatchId: batch.id });
            }
          }
          const campaign =
            (await opts.store.getCampaign(batch.campaignId)) ??
            (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0] ??
            null;
          let dubReceipt: Awaited<ReturnType<typeof paidAdapters.execute<"qr_links">>> | null = null;
          if (campaign) {
            dubReceipt = await paidAdapters.execute(
              "qr_links",
              {
                destinationUrl: batch.destinationUrl,
                slug: batch.batchCode.toLowerCase(),
                externalId: batch.batchCode,
                qrBatchCode: batch.batchCode,
                tags: [batch.city, "qr_poster"],
              },
              {
                spend: spendAuthFromCampaign(campaign, 1, {
                  tier: 3,
                  useSlopCash: false,
                  env,
                }),
                idempotencyKey: `qr-batch:${batch.id}`,
                campaignId: campaign.id,
                preferredProvider: "dub",
              },
            );
            const rawDataId =
              dubReceipt.data && typeof dubReceipt.data === "object"
                ? (dubReceipt.data).id ??
                  (dubReceipt.data).linkId
                : null;
            const dubId = dubReceipt.ok
              ? typeof rawDataId === "string" && rawDataId.trim()
                ? rawDataId.trim()
                : typeof dubReceipt.externalRef === "string" &&
                    dubReceipt.externalRef.trim() &&
                    !/^https?:\/\//i.test(dubReceipt.externalRef.trim())
                  ? dubReceipt.externalRef.trim()
                  : null
              : null;
            if (dubId && !batch.dubLinkId) {
              batch = await opts.store.updateQrBatch(batch.id, { dubLinkId: dubId });
            }
          }
          eventHub.publish("qr_batch", { action: "created", id: batch.id, batchCode: batch.batchCode });
          return jsonResponse({ batch, ...(dubReceipt ? { dubReceipt } : {}) }, 201);
        }
        const qrPatchMatch = /^\/api\/qr-batches\/([^/]+)$/.exec(path);
        if (method === "PATCH" && qrPatchMatch?.[1]) {
          const id = decodeURIComponent(qrPatchMatch[1]);
          const patch = parseUpdateQrBatch(await readJsonBody(request));
          const batch = await opts.store.updateQrBatch(id, patch);
          eventHub.publish("qr_batch", { action: "updated", id: batch.id });
          return jsonResponse({ batch });
        }

        // VIP Salons (both /api/vips and /api/vip-prospects aliases)
        if (method === "GET" && (path === "/api/vips" || path === "/api/vip-prospects")) {
          const q = parsePaginationQuery(url.searchParams);
          const archetype = url.searchParams.get("archetype")?.trim() || undefined;
          const prospects = await opts.store.listVipProspects({
            campaignId: q.campaignId,
            city: q.city,
            archetype,
            status: (q.status || undefined) as VipProspect["status"] | undefined,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ prospects, archetypes: vipEngine.listArchetypes() });
        }
        if (method === "POST" && (path === "/api/vips" || path === "/api/vip-prospects")) {
          const body = parseCreateVipProspect(await readJsonBody(request));
          const archetype = body.archetype || classifyVipArchetype(`${body.name} ${body.organization ?? ""}`).slug;
          const scored =
            body.prestigeScore !== undefined
              ? body.prestigeScore
              : scoreVipProspect({
                  archetypeSlug: archetype,
                  bioOrSummary: `${body.name} ${body.organization ?? ""}`,
                  primarySourceAuthority: inferSourceAuthority(body.publicSource),
                  recentWithin18Months: true,
                  inTargetCity: true,
                }).score;
          const prospect = await opts.store.createVipProspect({
            ...body,
            archetype,
            prestigeScore: scored,
          });
          eventHub.publish("vip_prospect", { action: "created", id: prospect.id });
          return jsonResponse({ prospect }, 201);
        }
        if (method === "POST" && path === "/api/vips/pipeline/run") {
          const body = parseVipPipelineRun(await readJsonBody(request));
          const deficits =
            typeof bridge.getSupplyDeficits === "function"
              ? await bridge.getSupplyDeficits(body.city ?? null).catch(() => [])
              : [];
          const deficitTags = [...new Set(deficits.flatMap((d) => d.topTags).filter(Boolean))].slice(0, 6);
          const mergedKeywords =
            body.keywords && body.keywords.length > 0
              ? body.keywords
              : deficitTags.length > 0
                ? deficitTags
                : undefined;
          const result = await apolloAdapter.runApolloVipPipeline({
            ...body,
            ...(mergedKeywords ? { keywords: mergedKeywords } : {}),
          });
          eventHub.publish("vip_prospect", {
            action: "pipeline_run",
            campaignId: result.campaignId,
            persistedCount: result.persistedCount,
            supplyDeficitsUsed: deficits.length,
          });
          return jsonResponse({ ...result, supplyDeficitsUsed: deficits.length });
        }
        const vipSendMatch = /^\/api\/(?:vip|vips|vip-prospects)\/([^/]+)\/send$/.exec(path);
        if (method === "POST" && vipSendMatch?.[1]) {
          const rl = compliance.checkRouteRateLimit("vip_send", 60, 60_000, 15);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const id = decodeURIComponent(vipSendMatch[1]);
          const prospect = await opts.store.getVipProspect(id);
          if (!prospect) throw new HttpValidationError(404, "NOT_FOUND", `VIP prospect not found: ${id}`);
          const campaign = await opts.store.getCampaign(prospect.campaignId);
          if (!campaign) {
            throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${prospect.campaignId}`);
          }
          const body = parseVipSend(await readJsonBody(request));
          const recipientEmail = body.recipientEmail ?? prospect.contactEmail ?? "";
          if (!recipientEmail) {
            return jsonResponse({ error: "VIP prospect has no verified contactEmail.", code: "MISSING_EMAIL" }, 400);
          }
          const draftText = body.body ?? prospect.inviteDraft ?? "";
          if (!draftText.trim()) {
            return jsonResponse({ error: "VIP invite draft is required before sending.", code: "MISSING_DRAFT" }, 400);
          }
          if (body.transport === "gmail_local" && !localOperator) {
            throw new HttpValidationError(
              403,
              "LOCAL_ONLY",
              "Local Gmail dispatch is only available on the local marketing console.",
            );
          }
          const preferGmailLocal =
            body.transport === "gmail_local" ||
            body.useGmailLocal === true ||
            (body.transport !== "smtp" && gmailAdapter.isConfigured());
          const useGmailLocal = preferGmailLocal && localOperator;
          const agents = await opts.store.listAgents({ limit: 10 });
          const agentId: string =
            agents.find((a) => a.personaId === "operator")?.id ??
            agents[0]?.id ??
            (null as unknown as string);
          const emailSubject = body.subject ?? `Quick intro in ${prospect.city.toUpperCase()}`;

          const isDraftOnly = body.mode === "draft";
          const mockVipActive = resolveMockBaseUrl(env) !== null;
          const liveSmtpAllowed =
            !isDraftOnly &&
            !body.forceDryRun &&
            (mockVipActive || (env.MARKETING_LIVE_SEND === "1" && paidAdapters.isLiveBillingEnabled()));

          // SMTP/non-Gmail explicit draft mode: enforce contact fence + LeakGuard + report-risk + dry-run receipt without sending live email.
          if (!useGmailLocal && isDraftOnly) {
            const gate = await gateVipOutreach({
              prospect: { ...prospect, contactEmail: recipientEmail },
              store: opts.store,
              bridge,
              clock,
              env,
              lockdown: campaign.riskDial === "lockdown",
            });
            if (!gate.allowed) {
              return jsonResponse({ ok: false, blocked: true, reason: gate.reason ?? "vip_send_blocked" }, 403);
            }
            const vipLeakGuard = createMarketingLeakGuard(env, {
              allow: [...marketingLeakAllowlist([], env)],
            });
            const vipLeakReasons = vipLeakGuard.check(`${emailSubject}\n${draftText}`);
            if (vipLeakReasons.length > 0) {
              return jsonResponse(
                {
                  ok: false,
                  blocked: true,
                  reason: `leak_guard_blocked:${vipLeakReasons.join(",")}`,
                  leakReasons: vipLeakReasons,
                },
                403,
              );
            }
            const risk = evaluateReportRisk({
              platform: "luma",
              text: draftText,
              subject: body.subject,
              hasRecipientSpecificReference: true,
              isFirstTouch: !body.isFollowup,
            });
            if (!risk.pass) {
              return jsonResponse({ ok: false, blocked: true, reason: "report_risk_exceeded", risk }, 400);
            }
            const dryReceipt = await paidAdapters.dryRun(
              "email",
              { to: recipientEmail, subject: emailSubject, text: draftText },
              `vip:${prospect.id}:${body.isFollowup ? "followup" : "initial"}`,
            );
            const vipHuman = await opts.store.upsertHuman({
              handleOrEmailHmac:
                gate.contactHash ?? keyedContactHash("email", recipientEmail, env) ?? recipientEmail.toLowerCase(),
              displayLabel: prospect.name,
              channel: "email",
              role: "vip",
              city: prospect.city,
              contactEmail: recipientEmail,
            });
            const createdOutreach = await opts.store.createOutreachMessage({
              campaignId: prospect.campaignId,
              agentId,
              humanId: vipHuman.id,
              channel: "email",
              tier: 1,
              subject: emailSubject,
              bodySummary: draftText,
              leakCheckPass: true,
              desiredStatus: "queued",
            });
            const draftOutreach = await opts.store.updateOutreachStatus(
              createdOutreach.id,
              "drafted",
              dryReceipt.externalRef ?? null,
            );
            const nextStatus =
              prospect.status === "discovered" || prospect.status === "scored" ? "drafted" : prospect.status;
            const draftProspect = await opts.store.updateVipProspect(prospect.id, {
              contactEmail: recipientEmail,
              inviteDraft: draftText,
              status: nextStatus,
            });
            await compliance.persistState(opts.store).catch(() => undefined);
            await opts.store.recordOperatorAudit({
              actor: "operator",
              action: "vip_draft_email",
              targetType: "vip_prospect",
              targetId: prospect.id,
              detail: { ok: dryReceipt.ok, mode: dryReceipt.mode, transport: "smtp" },
            });
            analytics.invalidateCache();
            eventHub.publish("vip_prospect", {
              action: "drafted",
              id: draftProspect.id,
              mode: dryReceipt.mode,
              transport: "smtp",
            });
            return jsonResponse({
              ok: dryReceipt.ok,
              mode: dryReceipt.mode,
              receipt: dryReceipt,
              outreach: draftOutreach,
              prospect: draftProspect,
              transport: "smtp",
            });
          }

          const resolvedMode = useGmailLocal
            ? (body.mode ?? (gmailAdapter.isSendEnabled() ? "send" : "draft"))
            : "send";
          const effectiveDryRun = useGmailLocal
            ? body.forceDryRun === true
            : !liveSmtpAllowed;

          type PaidEmailReceipt = Awaited<ReturnType<typeof paidAdapters.dryRun>>;
          const smtpCapture: { receipt: PaidEmailReceipt | null } = { receipt: null };
          const smtpPaidBridge = {
            execute: async (
              _tool: "email",
              payload: Record<string, unknown>,
            ): Promise<{
              ok: boolean;
              mode?: string;
              externalRef?: string | null;
              data?: Record<string, unknown>;
              reason?: string;
              error?: string;
            }> => {
              const to = typeof payload.to === "string" ? payload.to : recipientEmail;
              const subject = typeof payload.subject === "string" ? payload.subject : emailSubject;
              const text = typeof payload.text === "string" ? payload.text : draftText;
              const idemKey = `vip:${prospect.id}:${body.isFollowup ? "followup" : "initial"}`;
              const rawReceipt = liveSmtpAllowed
                ? await paidAdapters.execute(
                    "email",
                    {
                      to,
                      subject,
                      text,
                      mode: "send",
                      isCold: true,
                      city: prospect.city,
                      humanId: typeof payload.humanId === "string" ? payload.humanId : undefined,
                      headers:
                        payload.headers && typeof payload.headers === "object" && !Array.isArray(payload.headers)
                          ? (payload.headers as Record<string, string>)
                          : undefined,
                    },
                    {
                      campaignId: prospect.campaignId,
                      spend: spendAuthFromCampaign(campaign, 1, { tier: 3, useSlopCash: false, env }),
                      idempotencyKey: idemKey,
                    },
                  )
                : await paidAdapters.dryRun("email", { to, subject, text }, idemKey);
              smtpCapture.receipt = rawReceipt;
              return {
                ok: rawReceipt.ok,
                mode: rawReceipt.mode,
                externalRef: rawReceipt.externalRef,
                data: rawReceipt.data ?? undefined,
                reason: rawReceipt.reason,
                error: rawReceipt.ok ? undefined : rawReceipt.reason,
              };
            },
          };

          const hasOptOutLine = /\b(?:stop|opt[- ]?out|unsubscribe)\b/i.test(draftText);
          const dispatchBody =
            !useGmailLocal && !hasOptOutLine ? `${draftText.trim()}\n\nReply STOP to opt out.` : draftText;
          const dispatched = await dispatchVipInvite({
            prospect: { ...prospect, contactEmail: recipientEmail },
            store: opts.store,
            agentId,
            subject: emailSubject,
            body: dispatchBody,
            bridge,
            clock,
            env,
            lockdown: campaign.riskDial === "lockdown",
            mode: resolvedMode,
            engine: vipEngine,
            compliance,
            ...(useGmailLocal
              ? { gmailLocal: gmailAdapter, forceDryRun: effectiveDryRun, dryRun: effectiveDryRun }
              : { paidAdapters: smtpPaidBridge, forceDryRun: false, dryRun: false }),
          });
          await compliance.persistState(opts.store).catch(() => undefined);
          const lastSmtpReceipt = smtpCapture.receipt;
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: useGmailLocal ? "vip_send_gmail_local" : "vip_send_email",
            targetType: "vip_prospect",
            targetId: prospect.id,
            detail: {
              ok: dispatched.ok,
              mode: lastSmtpReceipt?.mode ?? dispatched.mode ?? resolvedMode,
              reason: dispatched.reason ?? null,
              transport: useGmailLocal ? "gmail_local" : "smtp",
            },
          });
          const outreach = dispatched.outreachMessageId
            ? await opts.store.getOutreachMessage(dispatched.outreachMessageId)
            : null;
          const transport = useGmailLocal ? "gmail_local" : "smtp";
          const receiptMode = lastSmtpReceipt?.mode ?? (effectiveDryRun ? "dry_run" : (dispatched.mode ?? resolvedMode));
          const receipt = lastSmtpReceipt ?? {
            ok: dispatched.ok,
            provider: transport,
            mode: receiptMode,
            externalRef: dispatched.externalRef ?? null,
            reason: dispatched.reason ?? null,
          };
          if (!dispatched.ok) {
            // Preserve LT-MKT-12 contract: pre-dispatch adapter policy refusal returns 200 without starting cooldown.
            if (!useGmailLocal && lastSmtpReceipt?.mode === "blocked_policy") {
              return jsonResponse(
                {
                  ok: false,
                  mode: "blocked_policy",
                  receipt: { ...lastSmtpReceipt, authorized: false },
                  prospect,
                  outreach,
                  transport,
                },
                200,
              );
            }
            // Preserve LT-MKT-12 uncertain transport contract: if provider call was authorized (e.g. 503), record touch so cooldown engages and return 200.
            if (!useGmailLocal && lastSmtpReceipt && lastSmtpReceipt.authorized === true) {
              const uncertainContactHash =
                dispatched.contactHash ??
                keyedContactHash("email", recipientEmail, env) ??
                recipientEmail.toLowerCase();
              await recordVipOutreachTouch(opts.store, {
                contactHash: uncertainContactHash,
                campaignId: prospect.campaignId,
                isCold: true,
                answered: false,
              });
              return jsonResponse(
                {
                  ok: false,
                  mode: lastSmtpReceipt.mode,
                  receipt: lastSmtpReceipt,
                  prospect,
                  outreach,
                  transport,
                },
                200,
              );
            }
            const reasonLower = (dispatched.reason ?? "").toLowerCase();
            const isBlocked403 =
              dispatched.blockedStatus === "blocked_stop" ||
              dispatched.blockedStatus === "blocked_policy" ||
              reasonLower.includes("blocked") ||
              reasonLower.includes("lockdown") ||
              reasonLower.includes("leak") ||
              reasonLower.includes("suppressed") ||
              reasonLower.includes("minor") ||
              reasonLower.includes("stop") ||
              reasonLower.includes("contact_fence") ||
              reasonLower.includes("banned") ||
              reasonLower.includes("quiet_hours") ||
              reasonLower.includes("cooldown");
            const status = isBlocked403 ? 403 : 400;
            return jsonResponse(
              { ...dispatched, outreach, receipt, mode: receipt.mode, transport, blocked: isBlocked403 },
              status,
            );
          }

          let finalProspect = dispatched.prospect;
          if (!isDraftOnly && finalProspect.status !== "invited") {
            finalProspect = await opts.store.updateVipProspect(prospect.id, {
              contactEmail: recipientEmail,
              inviteDraft: draftText,
              status: "invited",
            });
            if (dispatched.contactHash) {
              await recordVipOutreachTouch(opts.store, {
                contactHash: dispatched.contactHash,
                campaignId: prospect.campaignId,
                isCold: true,
                answered: false,
              });
            }
          }
          analytics.invalidateCache();
          eventHub.publish("vip_prospect", {
            action: receipt.mode === "send" || receipt.mode === "live" || finalProspect.status === "invited" ? "invited" : "drafted",
            id: finalProspect.id,
            mode: receipt.mode,
            transport,
          });
          return jsonResponse({
            ...dispatched,
            prospect: finalProspect,
            outreach,
            receipt,
            mode: receipt.mode,
            transport,
          });
        }
        const vipFollowUpMatch = /^\/api\/(?:vip|vips|vip-prospects)\/([^/]+)\/follow-up$/.exec(path);
        if (method === "POST" && vipFollowUpMatch?.[1]) {
          const id = decodeURIComponent(vipFollowUpMatch[1]);
          const prospect = await opts.store.getVipProspect(id);
          if (!prospect) throw new HttpValidationError(404, "NOT_FOUND", `VIP prospect not found: ${id}`);
          const body = parseVipFollowUp(await readJsonBody(request));
          const lastSentAtIso = await resolveVipLastSentAtIso(opts.store, prospect, env);
          const prepared = prepareVipFollowUp(prospect, {
            senderName: body.senderName ?? "The Operator",
            lastSentAtIso,
            clock,
            engine: vipEngine,
          });
          if (!prepared.allowed) {
            return jsonResponse({ ok: false, ...prepared }, 400);
          }
          if (body.send === true) {
            const recipientEmail = body.recipientEmail ?? prospect.contactEmail ?? "";
            if (!recipientEmail) {
              throw new HttpValidationError(400, "MISSING_EMAIL", "VIP prospect has no verified contactEmail.");
            }
            const campaign = await opts.store.getCampaign(prospect.campaignId);
            if (!campaign) {
              throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${prospect.campaignId}`);
            }
            const agents = await opts.store.listAgents({ limit: 10 });
            const agentId =
              agents.find((a) => a.personaId === "operator")?.id ?? agents[0]?.id ?? "agent-operator";
            const useLocalGmail = localOperator && gmailAdapter.isConfigured() && !body.forceDryRun;
            const followUpMode =
              body.mode ?? (useLocalGmail ? (gmailAdapter.isSendEnabled() ? "send" : "draft") : "send");
            const dispatched = await dispatchVipInvite({
              prospect: { ...prospect, contactEmail: recipientEmail },
              store: opts.store,
              agentId,
              subject: prepared.subject ?? `Following up — ${prospect.city.toUpperCase()} intro`,
              body: prepared.body ?? prospect.inviteDraft ?? "",
              bridge,
              clock,
              env,
              lockdown: campaign.riskDial === "lockdown",
              mode: followUpMode,
              engine: vipEngine,
              ...(useLocalGmail
                ? { gmailLocal: gmailAdapter, dryRun: false }
                : {
                    paidAdapters: buildEmailPaidAdapterBridge(campaign, `vip-followup:${prospect.id}`, body.forceDryRun),
                    dryRun: body.forceDryRun === true,
                  }),
            });
            await opts.store.recordOperatorAudit({
              actor: "operator",
              action: "vip_followup_sent",
              targetType: "vip_prospect",
              targetId: prospect.id,
              detail: { ok: dispatched.ok, reason: dispatched.reason ?? null },
            });
            analytics.invalidateCache();
            eventHub.publish("vip_prospect", {
              action: dispatched.ok ? "followup_dispatched" : "followup_blocked",
              id: dispatched.prospect.id,
            });
            const status = dispatched.ok
              ? 200
              : dispatched.reason?.includes("blocked") || dispatched.reason?.includes("lockdown")
                ? 403
                : 400;
            return jsonResponse(
              { ok: dispatched.ok, followup: prepared, dispatch: dispatched, prospect: dispatched.prospect },
              status,
            );
          }
          const updated = await opts.store.updateVipProspect(id, {
            inviteDraft: prepared.body ?? prospect.inviteDraft,
            ...(body.recipientEmail ? { contactEmail: body.recipientEmail } : {}),
          });
          eventHub.publish("vip_prospect", { action: "followup_prepared", id: updated.id });
          return jsonResponse({ ok: true, followup: prepared, prospect: updated });
        }
        const vipPatchMatch = /^\/api\/(?:vip|vips|vip-prospects)\/([^/]+)$/.exec(path);
        if (method === "PATCH" && vipPatchMatch?.[1]) {
          const id = decodeURIComponent(vipPatchMatch[1]);
          const existing = await opts.store.getVipProspect(id);
          if (!existing) throw new HttpValidationError(404, "NOT_FOUND", `VIP prospect not found: ${id}`);
          const patch = parseUpdateVip(await readJsonBody(request));
          if (patch.status && patch.status !== existing.status) {
            const check = transitionVipStatus(existing, patch.status);
            if (!check.allowed) {
              return jsonResponse({ error: check.reason ?? "Invalid VIP status transition", check }, 403);
            }
          }
          const prospect = await opts.store.updateVipProspect(id, patch);
          eventHub.publish("vip_prospect", { action: "updated", id: prospect.id, status: prospect.status });
          return jsonResponse({ prospect });
        }
        const vipInviteMatch = /^\/api\/(?:vip|vips|vip-prospects)\/([^/]+)\/invite$/.exec(path);
        if (method === "POST" && vipInviteMatch?.[1]) {
          const id = decodeURIComponent(vipInviteMatch[1]);
          const prospect = await opts.store.getVipProspect(id);
          if (!prospect) throw new HttpValidationError(404, "NOT_FOUND", `VIP prospect not found: ${id}`);
          const body = parseVipInvite(await readJsonBody(request));
          if (!body.proofOfWork1Line || isWeakOrFallbackProofOfWorkHook(body.proofOfWork1Line)) {
            return jsonResponse(
              {
                error:
                  "proofOfWork1Line must reference a specific public achievement (>= 14 chars, no raw DB slugs).",
                code: "WEAK_VIP_HOOK",
              },
              400,
            );
          }
          const firstName = prospect.name.split(/\s+/)[0] ?? prospect.name;
          const invite = vipEngine.buildAndValidateVipInvite({
            firstName,
            archetypeSlug: prospect.archetype,
            city: prospect.city,
            neighborhood: body.neighborhood,
            proofOfWork1Line: body.proofOfWork1Line,
            senderName: body.senderName,
            dateLabel: body.dateLabel,
            offerMode: body.offerMode,
            bilateralPeerSummary: body.bilateralPeerSummary,
            sharedExactProblem: body.sharedExactProblem,
            confirmedCoSeatedRoles: body.confirmedCoSeatedRoles,
          });
          if (!invite.valid) {
            return jsonResponse({ error: "VIP invite failed validation", invite }, 400);
          }
          const updated = await opts.store.updateVipProspect(id, {
            inviteDraft: invite.body,
            status: "drafted",
          });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "vip_invite_drafted",
            targetType: "vip_prospect",
            targetId: updated.id,
            detail: { offerMode: body.offerMode ?? "curated_table" },
          });
          eventHub.publish("vip_prospect", { action: "invite_drafted", id: updated.id });
          return jsonResponse({ invite, prospect: updated });
        }

        // Pass 4: Apollo Enrichment & Credits
        if (method === "POST" && path === "/api/apollo/search") {
          const rl = compliance.checkRouteRateLimit("apollo", 60, 60_000, 15);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const body = parseApolloSearch(await readJsonBody(request));
          const result = await apolloAdapter.searchPeople(body);
          eventHub.publish("vip_prospect", {
            action: "apollo_search",
            ok: result.ok,
            count: result.candidates.length,
          });
          return jsonResponse(result, result.ok ? 200 : 429);
        }
        if (method === "POST" && path === "/api/apollo/enrich") {
          const rl = compliance.checkRouteRateLimit("apollo", 60, 60_000, 15);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const body = parseApolloEnrich(await readJsonBody(request));
          const result = await apolloAdapter.enrichPerson(body);
          eventHub.publish("vip_prospect", {
            action: "apollo_enrich",
            ok: result.ok,
            cacheHit: result.cacheHit,
          });
          const reason = result.blockedReason ?? "";
          const forbidden = reason.includes("minor") || reason.includes("suppressed")
            || reason.startsWith("platform_") || reason === "contact_fence_blocked";
          return jsonResponse(result, result.ok ? 200 : forbidden ? 403 : 400);
        }
        if (method === "GET" && path === "/api/apollo/credits") {
          const usage = await apolloAdapter.getCreditUsage();
          return jsonResponse({ ok: true, usage });
        }

        const parseExtendedPlaybookPlatform = (rawValue: string): OutreachPlaybookPlatform => {
          const normalized = rawValue.trim().toLowerCase();
          if (
            EXTENDED_OUTREACH_PLATFORMS.includes(
              normalized as (typeof EXTENDED_OUTREACH_PLATFORMS)[number],
            )
          ) {
            return normalized as OutreachPlaybookPlatform;
          }
          return parseCanonicalPlatform(rawValue, "platform");
        };
        const playbookDraftMatch = /^\/api\/playbooks\/([^/]+)\/draft$/.exec(path);
        if (method === "POST" && playbookDraftMatch?.[1]) {
          const rawPlatform = decodeURIComponent(playbookDraftMatch[1]);
          assertNotCraigslistOutbound(rawPlatform, true);
          const platform = parseExtendedPlaybookPlatform(rawPlatform);
          const body = parsePlaybookDraft(await readJsonBody(request));
          const draft = buildPlatformDraft({ platform, ...body });
          return jsonResponse({ ok: draft.risk.pass, playbook: getPlatformPlaybook(platform), draft });
        }
        if (method === "POST" && path === "/api/playbooks/dispatch") {
          const raw = await readJsonBody(request);
          const rawPlatform = typeof raw.platform === "string" ? raw.platform.trim() : "";
          if (!rawPlatform) {
            throw new HttpValidationError(400, "REQUIRED_FIELD", "platform is required.");
          }
          assertNotCraigslistOutbound(rawPlatform, true);
          const platform = parseExtendedPlaybookPlatform(rawPlatform);
          const city =
            raw.city !== undefined && raw.city !== null
              ? parseCityParam(raw.city, "city")
              : "nyc";
          const contactIdentifier =
            typeof raw.contactIdentifier === "string" ? raw.contactIdentifier.trim() : "";
          if (!contactIdentifier) {
            throw new HttpValidationError(400, "REQUIRED_FIELD", "contactIdentifier is required.");
          }
          const rawKind = typeof raw.identifierKind === "string" ? raw.identifierKind.trim() : "handle";
          const identifierKind: "handle" | "email" | "phone" =
            rawKind === "email" || rawKind === "phone" ? rawKind : "handle";
          const interactionKind =
            typeof raw.interactionKind === "string" && raw.interactionKind.trim()
              ? raw.interactionKind.trim()
              : "outreach_dm";
          const explicitCampaignId =
            typeof raw.campaignId === "string" && raw.campaignId.trim() ? raw.campaignId.trim() : undefined;
          let campaign = null;
          if (explicitCampaignId) {
            campaign = await opts.store.getCampaign(explicitCampaignId);
            if (!campaign) {
              throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${explicitCampaignId}`);
            }
          } else {
            campaign = (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0] ?? null;
          }
          const campaignId = campaign?.id ?? null;
          const lockdown = Boolean(raw.lockdown) || campaign?.riskDial === "lockdown";

          const isBff = typeof raw.isBff === "boolean" ? raw.isBff : undefined;
          const isReplyFollowup =
            typeof raw.isReplyFollowup === "boolean" ? raw.isReplyFollowup : undefined;
          const isCold = typeof raw.isCold === "boolean" ? raw.isCold : true;
          const explicitUrlRequested =
            typeof raw.explicitUrlRequested === "boolean" ? raw.explicitUrlRequested : undefined;
          const dryRun = typeof raw.dryRun === "boolean" ? raw.dryRun : true;

          let subject = typeof raw.subject === "string" && raw.subject.trim() ? raw.subject.trim() : undefined;
          let bodyText = typeof raw.bodyText === "string" ? raw.bodyText.trim() : "";
          if (!bodyText) {
            const draftInput = parsePlaybookDraft({
              city,
              recipientName: typeof raw.recipientName === "string" ? raw.recipientName : contactIdentifier,
              specificContext: typeof raw.specificContext === "string" ? raw.specificContext : "",
              senderName: typeof raw.senderName === "string" ? raw.senderName : undefined,
              peerSummary: typeof raw.peerSummary === "string" ? raw.peerSummary : undefined,
              neighborhood: typeof raw.neighborhood === "string" ? raw.neighborhood : undefined,
              dayLabel: typeof raw.dayLabel === "string" ? raw.dayLabel : undefined,
              timeLabel: typeof raw.timeLabel === "string" ? raw.timeLabel : undefined,
              activity: typeof raw.activity === "string" ? raw.activity : undefined,
              mode: typeof raw.mode === "string" ? raw.mode : undefined,
              isBff,
              isReplyFollowup,
            });
            const built = buildPlatformDraft({ platform, ...draftInput });
            bodyText = built.body;
            subject = subject ?? built.subject;
          }

          const supportedSocial = new Set<SocialPlatform>([
            "x",
            "instagram",
            "tiktok",
            "reddit",
            "linkedin",
            "discord",
            "hinge",
            "bumble",
            "tinder",
            "bumble_bff",
          ]);
          const matchId =
            typeof raw.matchId === "string" && raw.matchId.trim() ? raw.matchId.trim() : undefined;
          const contactAuditHash =
            keyedContactHash(identifierKind, contactIdentifier, env) ??
            createHash("sha256").update(contactIdentifier.trim().toLowerCase()).digest("hex");
          const result = await dispatchPlatformTouch({
            store: opts.store,
            bridge,
            compliance,
            clock,
            env,
            campaignId,
            platform,
            channelAccountId:
              typeof raw.channelAccountId === "string" && raw.channelAccountId.trim()
                ? raw.channelAccountId.trim()
                : null,
            city,
            contactIdentifier,
            identifierKind,
            interactionKind,
            subject,
            bodyText,
            isCold,
            isBff,
            explicitUrlRequested,
            lockdown,
            dryRun,
            gmailLocal: localOperator && gmailAdapter.isConfigured() ? gmailAdapter : undefined,
            socialDispatch: supportedSocial.has(platform as SocialPlatform)
              ? async (dispatchInput) => {
                  const res = await socialAdapters.dispatch({
                    platform: dispatchInput.platform as SocialPlatform,
                    action: dispatchInput.action,
                    text: dispatchInput.text,
                    title: dispatchInput.title,
                    recipientHandle: dispatchInput.recipientHandle,
                    isDm: dispatchInput.isDm,
                    isConnectionRequest: dispatchInput.isConnectionRequest,
                    matchId: dispatchInput.matchId ?? matchId,
                    hasRecordedConsent: dispatchInput.hasRecordedConsent,
                    campaignId: dispatchInput.campaignId ?? undefined,
                    idempotencyKey: `playbook-dispatch:${platform}:${contactAuditHash.slice(0, 24)}:${clock.now()}`,
                  });
                  return {
                    ok: res.ok,
                    externalRef: res.externalRef,
                    error: res.ok ? undefined : res.reason,
                    needsTakeover: res.needsTakeover,
                    shadowbanned: res.shadowbanned,
                  };
                }
              : undefined,
          });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "playbook_dispatched",
            targetType: "playbook",
            targetId: result.interaction?.id ?? `${platform}:${contactAuditHash.slice(0, 24)}`,
            detail: {
              platform,
              allowed: result.allowed,
              reason: result.reason ?? null,
              dryRun,
            },
          });
          eventHub.publish("outreach", {
            action: "playbook_dispatched",
            platform,
            allowed: result.allowed,
          });
          return jsonResponse(
            { ok: result.allowed, ...result },
            result.allowed ? 200 : 403,
          );
        }
        if (method === "POST" && path === "/api/playbooks/linkedin/connect") {
          const raw = await readJsonBody(request);
          const rawHandle =
            typeof raw.handle === "string" && raw.handle.trim()
              ? raw.handle.trim()
              : typeof raw.linkedinUrl === "string" && raw.linkedinUrl.trim()
                ? raw.linkedinUrl.trim()
                : typeof raw.contactIdentifier === "string" && raw.contactIdentifier.trim()
                  ? raw.contactIdentifier.trim()
                  : "";
          const slug = normalizeLinkedinSlug(rawHandle);
          if (!slug) {
            throw new HttpValidationError(400, "REQUIRED_FIELD", "handle or linkedinUrl is required.");
          }
          const city = parseCityParam(raw.city ?? "nyc", "city");
          const message =
            typeof raw.message === "string" && raw.message.trim()
              ? raw.message.trim().slice(0, 300)
              : typeof raw.note === "string" && raw.note.trim()
                ? raw.note.trim().slice(0, 300)
                : `Hi — saw your work in ${city.toUpperCase()} and would love to connect.`;
          const explicitCampaignId =
            typeof raw.campaignId === "string" && raw.campaignId.trim() ? raw.campaignId.trim() : null;
          const campaign = explicitCampaignId
            ? await opts.store.getCampaign(explicitCampaignId)
            : (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0] ?? null;
          if (explicitCampaignId && !campaign) {
            throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${explicitCampaignId}`);
          }
          const lockdown = Boolean(raw.lockdown) || campaign?.riskDial === "lockdown";
          const dryRun = typeof raw.dryRun === "boolean" ? raw.dryRun : false;
          const result = await dispatchPlatformTouch({
            store: opts.store,
            bridge,
            compliance,
            clock,
            env,
            campaignId: campaign?.id ?? null,
            platform: "linkedin",
            city,
            contactIdentifier: rawHandle,
            identifierKind: "handle",
            interactionKind: "connection_note",
            bodyText: message,
            isCold: true,
            lockdown,
            dryRun,
            socialDispatch: async (dispatchInput) => {
              const res = await socialAdapters.dispatch({
                platform: "linkedin",
                action: "connect",
                text: dispatchInput.text,
                recipientHandle: slug,
                isDm: false,
                hasRecordedConsent: true,
                campaignId: dispatchInput.campaignId ?? undefined,
                idempotencyKey: `linkedin-connect:${slug}:${clock.now()}`,
              });
              return {
                ok: res.ok,
                externalRef: res.externalRef,
                error: res.ok ? undefined : res.reason,
                needsTakeover: res.needsTakeover,
                shadowbanned: res.shadowbanned,
              };
            },
          });
          eventHub.publish("outreach", {
            action: "linkedin_connect_dispatched",
            platform: "linkedin",
            allowed: result.allowed,
          });
          return jsonResponse({ ok: result.allowed, handle: slug, ...result }, result.allowed ? 200 : 403);
        }
        if (method === "POST" && path === "/api/playbooks/lint") {
          const body = parsePlaybookLint(await readJsonBody(request));
          const risk = evaluateReportRisk(body);
          return jsonResponse(
            { ok: risk.pass, platform: body.platform, risk },
            risk.pass ? 200 : 400,
          );
        }
        if (method === "POST" && path === "/api/playbooks/interact") {
          const body = parsePlatformInteract(await readJsonBody(request));
          const contactHash =
            body.contactHash ??
            (body.contactIdentifier
              ? keyedContactHash("handle", `${body.platform}:${body.contactIdentifier}`, env) ?? body.contactIdentifier
              : null);
          if (!contactHash) {
            throw new HttpValidationError(400, "REQUIRED_FIELD", "contactHash or contactIdentifier is required.");
          }
          const risk =
            body.text &&
            EXTENDED_OUTREACH_PLATFORMS.includes(
              body.platform as (typeof EXTENDED_OUTREACH_PLATFORMS)[number],
            )
              ? evaluateReportRisk({
                  platform: body.platform as OutreachPlaybookPlatform,
                  text: body.text,
                  isFirstTouch: body.isFirstTouch,
                  hasRecipientSpecificReference: body.hasRecipientSpecificReference,
                  isBff: body.isBff,
                })
              : null;
          const interaction = await opts.store.recordPlatformInteraction({
            campaignId: body.campaignId ?? null,
            platform: body.platform,
            channelAccountId: body.channelAccountId ?? null,
            contactHash,
            direction: body.direction ?? "outbound",
            interactionKind: body.interactionKind,
            reportRiskScore: risk ? risk.score : 0,
            outcome: body.outcome ?? (risk && !risk.pass ? "blocked_risk" : "sent"),
          });
          eventHub.publish("outreach", {
            action: "platform_interaction",
            id: interaction.id,
            platform: interaction.platform,
            outcome: interaction.outcome,
          });
          return jsonResponse({ ok: !risk || risk.pass, interaction, ...(risk ? { risk } : {}) }, 201);
        }
        if (method === "GET" && path === "/api/playbooks/health") {
          const platformParam = url.searchParams.get("platform");
          const campaignId = url.searchParams.get("campaignId") ?? undefined;
          const platforms = platformParam
            ? [parseExtendedPlaybookPlatform(platformParam)]
            : [...CANONICAL_OUTREACH_PLATFORMS];
          const nowMs = clock.now();
          const health = await Promise.all(
            platforms.map(async (platform) => {
              const storedHealthPlatform:
                | (typeof CANONICAL_OUTREACH_PLATFORMS)[number]
                | "discord" =
                platform === "discord"
                  ? "discord"
                  : CANONICAL_OUTREACH_PLATFORMS.includes(
                        platform as (typeof CANONICAL_OUTREACH_PLATFORMS)[number],
                      )
                    ? (platform as (typeof CANONICAL_OUTREACH_PLATFORMS)[number])
                    : "x";
              const interactions = await opts.store.listPlatformInteractions({
                platform: storedHealthPlatform,
                campaignId,
                limit: 50,
              });
              return evaluatePlatformHealth(platform, interactions, nowMs);
            }),
          );
          return jsonResponse({ ok: true, platforms: health });
        }

        // Pass 4: Out-of-Network -> In-Network Quality Intake Bridge
        if (method === "GET" && path === "/api/intake") {
          const q = parsePaginationQuery(url.searchParams);
          const candidates = await opts.store.listIntakeCandidates({
            campaignId: q.campaignId,
            city: q.city,
            status: (q.status || undefined) as IntakeCandidateStatus | undefined,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ candidates });
        }
        if (method === "POST" && path === "/api/intake/score") {
          const body = parseIntakeScore(await readJsonBody(request));
          const scored = await intakeBridge.scoreAndRecordCandidate(body);
          if (scored.isMinorSignal) {
            analytics.recordSafetyViolation("teen_violation");
          }
          eventHub.publish("human", {
            action: "intake_scored",
            candidateId: scored.candidate?.id ?? null,
            score: scored.qualityScore,
            isMinorSignal: scored.isMinorSignal,
          });
          return jsonResponse(scored, scored.isMinorSignal ? 403 : 200);
        }
        const intakePromoteMatch = /^\/api\/intake\/([^/]+)\/promote$/.exec(path);
        if (method === "POST" && intakePromoteMatch?.[1]) {
          const candidateId = decodeURIComponent(intakePromoteMatch[1]);
          const rawPromoteBody = await readJsonBody(request);
          const body = parseIntakePromote(rawPromoteBody);
          const wantDeliver = rawPromoteBody.deliver === true;
          const recipientAddress =
            typeof rawPromoteBody.recipientAddress === "string" ? rawPromoteBody.recipientAddress.trim() : "";
          const promoted =
            wantDeliver && recipientAddress
              ? await promoteAndDeliverCandidate(intakeBridge, candidateId, {
                  ...body,
                  recipientAddress,
                  dryRun: rawPromoteBody.dryRun !== false && !paidAdapters.isLiveBillingEnabled(),
                  ...(localOperator && gmailAdapter.isConfigured() ? { gmailLocal: gmailAdapter } : {}),
                })
              : await intakeBridge.promoteCandidate(candidateId, body);
          if (promoted.allowed) {
            eventHub.publish("human", { action: "intake_promoted", candidateId, delivered: wantDeliver });
          }
          const status = promoted.allowed
            ? 200
            : promoted.blockedReason === "intake_candidate_not_found"
              ? 404
              : 403;
          return jsonResponse(promoted, status);
        }

        if (method === "GET" && path === "/api/channels") {
          const q = parsePaginationQuery(url.searchParams);
          const agentId = url.searchParams.get("agentId")?.trim() || undefined;
          const channel = url.searchParams.get("channel")?.trim() || undefined;
          const channels = await opts.store.listChannelAccounts({
            agentId,
            channel: channel as OutreachChannel | undefined,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ channels });
        }
        if (method === "POST" && path === "/api/channels") {
          const body = parseCreateChannel(await readJsonBody(request));
          const channel = await opts.store.upsertChannelAccount(body);
          eventHub.publish("agent", { action: "channel_upserted", id: channel.id, channel: channel.channel });
          return jsonResponse({ channel }, 201);
        }
        if (method === "GET" && path === "/api/budget-ledger") {
          const q = parsePaginationQuery(url.searchParams);
          const taskId = url.searchParams.get("taskId")?.trim() || undefined;
          const entryType = url.searchParams.get("entryType")?.trim() || undefined;
          const entries = await opts.store.listBudgetLedger({
            campaignId: q.campaignId,
            taskId,
            entryType: entryType as BudgetEntryType | undefined,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ entries });
        }
        if (method === "POST" && path === "/api/budget-ledger/spend") {
          const body = parseBudgetSpend(await readJsonBody(request));
          if (body.taskId && (!body.entryType || body.entryType === "commit")) {
            throw new HttpValidationError(403, "TASK_PAYMENT_REQUIRED", "Use the task payment action to commit a task payout.");
          }
          const result = await opts.store.authorizeSpend({
            campaignId: body.campaignId,
            taskId: body.taskId ?? null,
            adapterId: body.adapterId,
            tier: body.tier ?? 3,
            amountCents: body.amountCents,
            entryType: body.entryType ?? "commit",
            idempotencyKey: body.idempotencyKey,
            externalRef: body.externalRef ?? null,
            useSlopCash: body.useSlopCash,
            slopCashEnvEnabled: slopCashBridge.isEnabled(),
            fromReserve: body.fromReserve,
          });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "budget_spend_authorized",
            targetType: "campaign",
            targetId: body.campaignId,
            detail: { entryType: result.entry.entryType, amountCents: result.entry.amountCents, replayed: result.replayed },
          });
          analytics.invalidateCache();
          eventHub.publish("campaign", { action: "budget_updated", id: body.campaignId });
          return jsonResponse(result, result.replayed ? 200 : 201);
        }

        // Video Factory (both /api/videos and /api/video-assets aliases)
        if (method === "GET" && (path === "/api/videos" || path === "/api/video-assets")) {
          const q = parsePaginationQuery(url.searchParams);
          const agentId = url.searchParams.get("agentId")?.trim() || undefined;
          const stage = url.searchParams.get("stage")?.trim() || q.status || undefined;
          const assets = await opts.store.listVideoAssets({
            campaignId: q.campaignId,
            agentId,
            stage: stage as VideoAssetStage | undefined,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ assets });
        }
        if (method === "GET" && (path === "/api/videos/pacing" || path === "/api/video-assets/pacing")) {
          const campaignId = url.searchParams.get("campaignId")?.trim() || undefined;
          const assets = await opts.store.listVideoAssets({ campaignId, limit: 200 });
          return jsonResponse({ ok: true, pacing: computeStoredWeeklyVideoPacing(assets) });
        }
        if (method === "POST" && (path === "/api/videos" || path === "/api/video-assets")) {
          const body = parseCreateVideoAsset(await readJsonBody(request));
          const asset = await opts.store.createVideoAsset(body);
          eventHub.publish("video_asset", { action: "created", id: asset.id });
          return jsonResponse({ asset }, 201);
        }
        if (method === "POST" && path === "/api/videos/lint") {
          const rawLint = await readJsonBody(request);
          const body = parseVideoLint(rawLint);
          const personaId: PersonaId =
            body.personaId && body.personaId in PERSONA_VIDEO_BIBLES ? body.personaId : "sloane";
          const bible = PERSONA_VIDEO_BIBLES[personaId];
          const explicitSpoken =
            typeof rawLint.spokenFtcDisclosure === "string" || rawLint.spokenFtcDisclosure === null
              ? rawLint.spokenFtcDisclosure
              : undefined;
          const explicitVisual =
            typeof rawLint.visualFtcOverlay === "string" || rawLint.visualFtcOverlay === null
              ? rawLint.visualFtcOverlay
              : undefined;
          const explicitToggle =
            typeof rawLint.nativePaidToggle === "boolean" ? rawLint.nativePaidToggle : undefined;
          const hasTextDisclosure = Boolean(body.ftcDisclosureText && body.ftcDisclosureText.trim());
          const manifest: VideoScriptManifest = {
            id: body.id,
            personaId,
            appId: body.appId ?? bible.appId,
            productionTier: 1,
            title: body.title,
            durationSec: body.durationSec,
            hookText: body.hookText,
            visualBeats: body.visualBeats,
            dialogue: body.dialogue,
            punchline: body.punchline,
            ctaText: body.ctaText ?? bible.domain,
            sponsored: body.sponsored,
            ftcDisclosureText: body.ftcDisclosureText,
            spokenFtcDisclosure:
              explicitSpoken !== undefined
                ? explicitSpoken
                : body.sponsored && hasTextDisclosure
                  ? body.ftcDisclosureText
                  : null,
            visualFtcOverlay:
              explicitVisual !== undefined
                ? explicitVisual
                : body.sponsored && hasTextDisclosure
                  ? body.ftcDisclosureText
                  : null,
            nativePaidToggle:
              explicitToggle !== undefined
                ? explicitToggle
                : body.sponsored
                  ? hasTextDisclosure
                  : undefined,
            estimatedRenderCents: 0,
          };
          const lint = lintVideoScript(manifest);
          return jsonResponse({ lint }, lint.pass ? 200 : 400);
        }
        const videoStageMatch = /^\/api\/(?:videos|video-assets)\/([^/]+)\/stage$/.exec(path);
        if (method === "POST" && videoStageMatch?.[1]) {
          const id = decodeURIComponent(videoStageMatch[1]);
          const asset = await opts.store.getVideoAsset(id);
          if (!asset) throw new HttpValidationError(404, "NOT_FOUND", `Video asset not found: ${id}`);
          const body = parseVideoStage(await readJsonBody(request));
          const nextStage = body.stage;

          const requiresLint =
            nextStage === "voice_render" ||
            nextStage === "qa" ||
            nextStage === "published" ||
            nextStage === "measured";
          let lintResult: ReturnType<typeof lintVideoScript> | undefined;
          if (requiresLint) {
            const rawPersona: PersonaId =
              body.personaId && body.personaId in PERSONA_VIDEO_BIBLES
                ? body.personaId
                : asset.agentId?.startsWith("agent-") &&
                    asset.agentId.slice(6) in PERSONA_VIDEO_BIBLES
                  ? (asset.agentId.slice(6) as PersonaId)
                  : "sloane";
            const bible = PERSONA_VIDEO_BIBLES[rawPersona];
            const baseManifest = storedVideoToScriptManifest(asset, {
              personaId: rawPersona,
              durationSec: body.durationSec ?? 35,
              sponsored: body.sponsored ?? asset.sponsored ?? true,
            });
            const manifest: VideoScriptManifest = {
              ...baseManifest,
              visualBeats: body.visualBeats ?? ["Local street beat"],
              punchline: body.punchline ?? baseManifest.punchline,
              ctaText: body.ctaText ?? bible.domain,
              ...(body.ftcDisclosureText !== undefined
                ? { ftcDisclosureText: body.ftcDisclosureText }
                : {}),
              estimatedRenderCents: 0,
            };
            lintResult = lintVideoScript(manifest);
            if (!lintResult.pass) {
              analytics.recordSafetyViolation("ftc_violation");
              return jsonResponse(
                {
                  error: "Video script failed server-side safety/FTC lint.",
                  code: "VIDEO_LINT_FAILED",
                  lint: lintResult,
                },
                400,
              );
            }
          }

          const requiresFtcDisclosure = (body.sponsored ?? asset.sponsored ?? true) !== false;
          const ftcSatisfied = !requiresFtcDisclosure || asset.ftcDisclosed;
          const check = canTransitionVideoStage(asset.stage, nextStage, {
            safetyLintPass: (lintResult ? lintResult.pass : true) && body.safetyLintPass !== false && ftcSatisfied,
            qaApproved: body.qaApproved === true,
          });
          if (!check.allowed) {
            if (!ftcSatisfied) {
              analytics.recordSafetyViolation("ftc_violation");
            }
            return jsonResponse({ error: check.reason ?? "Illegal stage transition", check }, 403);
          }
          let mediaReceipt: Awaited<ReturnType<typeof paidAdapters.execute<"media_video">>> | null = null;
          let publishReceipt: Awaited<ReturnType<typeof socialAdapters.dispatch>> | null = null;
          if (nextStage === "voice_render") {
            const campaign = await opts.store.getCampaign(asset.campaignId);
            if (!campaign) throw new HttpValidationError(404, "NOT_FOUND", "Video campaign not found.");
            const durationSec = typeof body.durationSec === "number" && body.durationSec > 0 ? Math.round(body.durationSec) : 35;
            const mediaInput = {
              kind: "voiceover" as const,
              promptOrScript: asset.script,
              durationSec,
              aspectRatio: "9:16" as const,
            };
            const mediaIdem = `video-render:${asset.id}:${createHash("sha256").update(JSON.stringify(mediaInput)).digest("hex")}`;
            const allowMockVideo =
              activeMockBase !== null && env.MARKETING_LIVE_BILLING !== "1" && !deployedEnv;
            if (campaign && (campaign.billingArmed || allowMockVideo)) {
              mediaReceipt = await paidAdapters.execute("media_video", mediaInput, {
                spend: spendAuthFromCampaign(campaign, 15, {
                  tier: 3,
                  useSlopCash: false,
                  env,
                }),
                idempotencyKey: mediaIdem,
                campaignId: campaign.id,
                preferredProvider: "elevenlabs",
              });
            } else {
              mediaReceipt = await paidAdapters.dryRun("media_video", mediaInput, mediaIdem);
            }
            await compliance.persistState(opts.store).catch(() => undefined);
            if (!mediaReceipt.ok) {
              await opts.store.recordOperatorAudit({
                actor: "operator",
                action: "video_stage_failed",
                targetType: "video_asset",
                targetId: asset.id,
                detail: { from: asset.stage, to: nextStage, reason: mediaReceipt.reason, mode: mediaReceipt.mode },
              });
              const errStatus = mediaReceipt.mode === "blocked_policy" ? 403 : 502;
              return jsonResponse(
                {
                  error: mediaReceipt.reason || "Video render failed.",
                  asset,
                  check,
                  ...(lintResult ? { lint: lintResult } : {}),
                  mediaReceipt,
                },
                errStatus,
              );
            }
          } else if (nextStage === "published") {
            const rawPlatform = asset.platform?.trim().toLowerCase() ?? "";
            let targetPlatform: SocialPlatform;
            if (!rawPlatform || rawPlatform === "tiktok") {
              targetPlatform = "tiktok";
            } else if (rawPlatform === "instagram" || rawPlatform === "instagram_reels") {
              targetPlatform = "instagram";
            } else if (rawPlatform === "youtube_shorts") {
              targetPlatform = "youtube_shorts";
            } else {
              return jsonResponse(
                {
                  error: `Unsupported video publish platform: ${asset.platform}`,
                  code: "UNSUPPORTED_PUBLISH_PLATFORM",
                  asset,
                },
                400,
              );
            }
            if (!asset.videoUrl || !/\.(mp4|mov)$/i.test(new URL(validatePublicHttpsUrl(asset.videoUrl, "videoUrl")).pathname)) {
              throw new HttpValidationError(400, "VIDEO_REQUIRED", "Attach an approved MP4 or MOV before publishing.");
            }
            const campaign = await opts.store.getCampaign(asset.campaignId);
            if (!campaign || campaign.riskDial === "lockdown") {
              throw new HttpValidationError(403, "CAMPAIGN_UNAVAILABLE", "This campaign cannot publish.");
            }
            const publicationKey = `video-publish:${asset.id}:${createHash("sha256").update(JSON.stringify([
              targetPlatform, asset.videoUrl, asset.hook, asset.title, asset.script,
            ])).digest("hex")}`;
            const pending = targetPlatform === "tiktok"
              ? await opts.store.getRuntimeState<{ publishId: string }>(publicationKey)
              : null;
            publishReceipt = await socialAdapters.dispatch({
              platform: targetPlatform,
              text: `${asset.hook} ${asset.script}`.slice(0, 280),
              title: asset.title,
              campaignId: asset.campaignId,
              isDm: false,
              mediaUrl: asset.videoUrl,
              idempotencyKey: publicationKey,
              resumePublishId: pending?.publishId,
              rememberPublishId: publishId => opts.store.setRuntimeState(publicationKey, { publishId }),
            });
            await compliance.persistState(opts.store).catch(() => undefined);
            if (!videoPublicationConfirmed(Boolean(asset.videoUrl), publishReceipt.ok && Boolean(publishReceipt.externalRef),
              publishReceipt.mode === "live", !deployedEnv && publishReceipt.mode === "mock_http")) {
              if (publishReceipt.mode === "dry_run" || publishReceipt.status === 202) {
                return jsonResponse({ asset, check, publishReceipt,
                  code: publishReceipt.mode === "dry_run" ? "PUBLICATION_PREVIEW" : "PUBLICATION_PENDING" }, 202);
              }
              await opts.store.recordOperatorAudit({
                actor: "operator",
                action: "video_stage_failed",
                targetType: "video_asset",
                targetId: asset.id,
                detail: { from: asset.stage, to: nextStage, reason: publishReceipt.reason, mode: publishReceipt.mode },
              });
              const errStatus =
                publishReceipt.mode === "blocked_policy"
                  ? 403
                  : publishReceipt.status >= 400
                    ? publishReceipt.status
                    : 502;
              return jsonResponse(
                {
                  error: publishReceipt.reason || "Video publish failed.",
                  asset,
                  check,
                  ...(lintResult ? { lint: lintResult } : {}),
                  publishReceipt,
                },
                errStatus,
              );
            }
          }
          const updated = await opts.store.updateVideoAsset(id, {
            stage: nextStage,
          });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "video_stage_changed",
            targetType: "video_asset",
            targetId: updated.id,
            detail: { from: asset.stage, to: updated.stage },
          });
          eventHub.publish("video_asset", { action: "stage", id: updated.id, stage: updated.stage });
          return jsonResponse({
            asset: updated,
            check,
            ...(lintResult ? { lint: lintResult } : {}),
            ...(mediaReceipt ? { mediaReceipt } : {}),
            ...(publishReceipt ? { publishReceipt } : {}),
          });
        }
        const videoMetricsMatch = /^\/api\/(?:videos|video-assets)\/([^/]+)\/metrics$/.exec(path);
        if (method === "POST" && videoMetricsMatch?.[1]) {
          const id = decodeURIComponent(videoMetricsMatch[1]);
          const existing = await opts.store.getVideoAsset(id);
          if (!existing) throw new HttpValidationError(404, "NOT_FOUND", `Video asset not found: ${id}`);
          const body = parseVideoMetrics(await readJsonBody(request));
          const updated = await opts.store.updateVideoAsset(id, {
            views: body.views,
            retention3sPct: body.retention3sPct,
            ...(body.signups !== undefined ? { signups: body.signups } : {}),
            stage: existing.stage === "published" ? "measured" : existing.stage,
          });
          const evaluation = evaluateStoredVideoRetention(updated);
          const banditUpdate = await applyVideoRetentionToBandit(opts.store, updated, evaluation).catch(() => ({
            updated: false,
            armId: null,
            verdict: evaluation.verdict,
          }));
          eventHub.publish("video_asset", {
            action: "metrics",
            id: updated.id,
            verdict: evaluation.verdict,
            banditArmId: banditUpdate.armId,
          });
          return jsonResponse({ ok: true, asset: updated, evaluation, banditUpdate });
        }
        const videoPatchMatch = /^\/api\/(?:videos|video-assets)\/([^/]+)$/.exec(path);
        if (method === "PATCH" && videoPatchMatch?.[1]) {
          const id = decodeURIComponent(videoPatchMatch[1]);
          const existing = await opts.store.getVideoAsset(id);
          if (!existing) throw new HttpValidationError(404, "NOT_FOUND", `Video asset not found: ${id}`);
          const patch = parseUpdateVideo(await readJsonBody(request));
          const postLintStages = new Set<VideoAssetStage>(["voice_render", "qa", "published", "measured"]);
          const nextTitle = patch.title ?? existing.title;
          const nextHook = patch.hook ?? existing.hook;
          const nextScript = patch.script ?? existing.script;
          const nextFtcDisclosed = patch.ftcDisclosed ?? existing.ftcDisclosed;
          const nextSponsored = (existing.sponsored ?? true) !== false;
          if (postLintStages.has(existing.stage)) {
            if (nextSponsored && !nextFtcDisclosed) {
              analytics.recordSafetyViolation("ftc_violation");
              return jsonResponse(
                {
                  error: "Cannot clear ftcDisclosed on a video asset past script stage.",
                  code: "FTC_DISCLOSURE_REQUIRED",
                },
                403,
              );
            }
            if (
              patch.title !== undefined ||
              patch.hook !== undefined ||
              patch.script !== undefined ||
              patch.ftcDisclosed !== undefined
            ) {
              const rawPersona: PersonaId =
                existing.agentId?.startsWith("agent-") &&
                existing.agentId.slice(6) in PERSONA_VIDEO_BIBLES
                  ? (existing.agentId.slice(6) as PersonaId)
                  : "sloane";
              const bible = PERSONA_VIDEO_BIBLES[rawPersona];
              const manifest: VideoScriptManifest = {
                id: existing.id,
                personaId: rawPersona,
                appId: bible.appId,
                productionTier: 1,
                title: nextTitle,
                durationSec: 35,
                hookText: nextHook,
                visualBeats: ["Local street beat"],
                dialogue: nextScript,
                punchline: "",
                ctaText: bible.domain,
                sponsored: true,
                ftcDisclosureText: nextFtcDisclosed ? "#Ad" : null,
                estimatedRenderCents: 0,
              };
              const lintResult = lintVideoScript(manifest);
              if (!lintResult.pass) {
                analytics.recordSafetyViolation("ftc_violation");
                return jsonResponse(
                  {
                    error: "Updated video script failed server-side safety/FTC lint.",
                    code: "VIDEO_LINT_FAILED",
                    lint: lintResult,
                  },
                  400,
                );
              }
            }
          }
          const asset = await opts.store.updateVideoAsset(id, patch);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "video_updated",
            targetType: "video_asset",
            targetId: asset.id,
            detail: { stage: asset.stage },
          });
          eventHub.publish("video_asset", { action: "updated", id: asset.id, stage: asset.stage });
          return jsonResponse({ asset });
        }

        // Outreach
        const localGmail = localOperator ? gmailAccount : undefined;
        if (method === "GET" && path === "/api/outreach") {
          const q = parsePaginationQuery(url.searchParams);
          const humanId = url.searchParams.get("humanId")?.trim() || undefined;
          const agentId = url.searchParams.get("agentId")?.trim() || undefined;
          const messages = await opts.store.listOutreachMessages({
            campaignId: q.campaignId,
            humanId,
            agentId,
            status: (q.status || undefined) as OutreachStatus | undefined,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ messages, gmailDraftsEnabled: Boolean(localGmail) });
        }
        if (method === "POST" && path === "/api/outreach") {
          const body = parseCreateOutreach(await readJsonBody(request));
          if ((body.delivery === "gmail_local" || body.delivery === "gmail_review") && !localOperator) {
            throw new HttpValidationError(403, "LOCAL_ONLY", "Local Gmail outreach is only available on the local marketing console.");
          }
          if ((body.delivery === "gmail_review" || body.delivery === "gmail_local") && !localGmail && !gmailAdapter.isConfigured()) {
            throw new HttpValidationError(403, "GMAIL_DISABLED", "Configure MARKETING_GMAIL_ACCOUNT on the local marketing server.");
          }
          const message = await crowdsourcing.queueOutreach(body);
          const blocked =
            message.status === "blocked_stop" || message.status === "blocked_policy";
          eventHub.publish("outreach", { action: "queued", id: message.id, status: message.status });
          if (blocked && (body.delivery === "gmail_review" || body.delivery === "gmail_local")) {
            return jsonResponse({ message, error: message.status === "blocked_stop" ? "The contact has opted out." : "The contact, campaign or email did not pass outreach policy." }, 403);
          }
          return jsonResponse({ message }, blocked ? 403 : 201);
        }
        const gmailAction = /^\/api\/outreach\/([^/]+)\/(?:gmail-draft(?:\/(reset|finish))?|gmail-confirm|gmail-send)$/.exec(path);
        if (method === "POST" && gmailAction?.[1]) {
          if (!localGmail) throw new HttpValidationError(403, "GMAIL_DISABLED", "Open the local marketing console with Gmail review enabled.");
          const id = decodeURIComponent(gmailAction[1]);
          const body = parseOutreachGmailAction(await readJsonBody(request));
          if (path.endsWith("/gmail-send")) {
            const msg = await opts.store.getOutreachMessage(id);
            if (!msg) throw new HttpValidationError(404, "NOT_FOUND", `Outreach message not found: ${id}`);
            const campaign = await opts.store.getCampaign(msg.campaignId);
            if (!campaign) {
              throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${msg.campaignId}`);
            }
            if (campaign.riskDial === "lockdown") {
              throw new PolicyViolationError(
                "CAMPAIGN_LOCKDOWN",
                "inv_lockdown_halts_outbound",
                `Campaign '${campaign.id}' is in emergency lockdown; Gmail outbound is halted.`,
              );
            }
            const allowedSourceStatuses = new Set<OutreachStatus>([
              "queued",
              "drafted",
              "gmail_pending",
              "gmail_review",
              "failed",
            ]);
            if (!allowedSourceStatuses.has(msg.status)) {
              throw new HttpValidationError(
                409,
                "INVALID_OUTREACH_STATE",
                `Outreach message in state '${msg.status}' cannot be dispatched via Gmail.`,
              );
            }
            const human = await opts.store.getHuman(msg.humanId);
            const approvedRecipient = msg.gmailRecipient || human?.contactEmail;
            if (body.to && approvedRecipient && body.to.toLowerCase() !== approvedRecipient.toLowerCase()) {
              throw new HttpValidationError(409, "RECIPIENT_MISMATCH", "The recipient does not match the reviewed message.");
            }
            const recipient = approvedRecipient || body.to || "";
            if (!recipient || !recipient.includes("@")) {
              throw new HttpValidationError(400, "MISSING_EMAIL", "Recipient email is required for Gmail send.");
            }
            const requestedMode = body.mode ?? "send";
            const opening = msg.gmailRecipient && msg.status === "gmail_pending" && !body.forceDryRun;
            if (opening && !await opts.store.transitionGmailDraft(msg.id, "gmail_pending", "gmail_opening")) {
              throw new HttpValidationError(409, "GMAIL_SEND_UNRESOLVED", "The message is already being processed.");
            }
            const sendRes = await gmailAdapter.dispatch({
              to: recipient,
              subject: msg.subject ?? "Quick note from The Network",
              text: msg.bodySummary,
              mode: requestedMode,
              campaignId: msg.campaignId,
              humanId: msg.humanId,
              idempotencyKey: `outreach:${msg.id}`,
              attachmentRoot: env.MARKETING_GMAIL_ATTACHMENTS_ROOT,
              requireAttachmentRoot: true,
              forceDryRun: body.forceDryRun === true,
            });
            if (sendRes.ok) {
              const actuallySent = requestedMode === "send" && sendRes.mode === "send";
              if (opening && !await opts.store.transitionGmailDraft(msg.id, "gmail_opening", "gmail_review")) {
                throw new HttpValidationError(409, "GMAIL_RECONCILIATION_REQUIRED", "Check the outreach record and Gmail.");
              }
              if (actuallySent && msg.gmailRecipient) {
                if (!await opts.store.finishGmailDraft(msg.id, "sent", "gmail_review", sendRes.externalRef)) {
                  throw new HttpValidationError(409, "GMAIL_RECONCILIATION_REQUIRED", "Gmail accepted this send. Check the outreach record.");
                }
              } else if (!msg.gmailRecipient && sendRes.mode !== "dry_run") {
                await opts.store.updateOutreachStatus(msg.id, actuallySent ? "sent" : "drafted", sendRes.externalRef);
              }
            } else {
              const failedStatus: OutreachStatus =
                sendRes.mode === "blocked_stop"
                  ? "blocked_stop"
                  : sendRes.mode === "blocked_policy"
                    ? "blocked_policy"
                    : "failed";
              if (opening) {
                await opts.store.transitionGmailDraft(msg.id, "gmail_opening",
                  failedStatus === "failed" ? "gmail_uncertain" : failedStatus);
              } else if (msg.gmailRecipient) {
                if (
                  (failedStatus === "blocked_stop" || failedStatus === "blocked_policy") &&
                  (msg.status === "gmail_pending" || msg.status === "gmail_review")
                ) {
                  await opts.store.transitionGmailDraft(msg.id, msg.status, failedStatus);
                }
              } else {
                const reasonRef = sendRes.reason ? `error:${sendRes.reason.slice(0, 160)}` : msg.externalRef;
                await opts.store.updateOutreachStatus(msg.id, failedStatus, reasonRef);
              }
            }
            await compliance.persistState(opts.store).catch(() => undefined);
            await opts.store.recordOperatorAudit({
              actor: "operator",
              action: "outreach_gmail_send",
              targetType: "outreach",
              targetId: id,
              detail: { ok: sendRes.ok, mode: sendRes.mode, status: sendRes.status, reason: sendRes.reason ?? null },
            });
            analytics.invalidateCache();
            eventHub.publish("outreach", { action: "gmail_send", id, ok: sendRes.ok, mode: sendRes.mode });
            return jsonResponse(sendRes, sendRes.ok ? 200 : sendRes.mode === "needs_takeover" ? 409 : 403);
          }
          const subAction = path.endsWith("/gmail-confirm") ? "finish" : gmailAction[2];
          try {
            let message: OutreachMessage | null;
            switch (subAction) {
              case "reset":
                if (body.discarded !== true) throw new HttpValidationError(400, "CONFIRM_DISCARD", "Confirm you checked Gmail and discarded any partial draft.");
                message = await crowdsourcing.resetReviewedEmail(id);
                break;
              case "finish":
                if (body.confirmed !== true || (body.outcome !== "sent" && body.outcome !== "discarded")) {
                  throw new HttpValidationError(400, "CONFIRM_OUTCOME", "Confirm whether you sent or discarded this email in Gmail.");
                }
                message = await opts.store.finishGmailDraft(id, body.outcome, body.expectedStatus);
                break;
              default:
                message = await crowdsourcing.openReviewedEmail(id);
            }
            if (!message) throw new HttpValidationError(409, "GMAIL_STATE", "This action is unavailable for the current draft status. Refresh the inbox.");
            await opts.store.recordOperatorAudit({ actor: "operator", action: `gmail_${subAction ?? "open"}`, targetType: "outreach", targetId: id, detail: { status: message.status } });
            return jsonResponse({ message });
          } finally {
            analytics.invalidateCache();
            eventHub.publish("outreach", { action: "gmail_review_changed", id });
          }
        }
        if (method === "POST" && path === "/api/outreach/dispatch") {
          const rl = compliance.checkRouteRateLimit("outreach_dispatch", 60, 60_000, 20);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const body = parseOutreachDispatch(await readJsonBody(request));
          let campaignId = body.campaignId;
          if (!campaignId) {
            const campaigns = await opts.store.listCampaigns({ status: "active" });
            campaignId = campaigns[0]?.id;
          }
          if (!campaignId) throw new HttpValidationError(400, "REQUIRED_FIELD", "campaignId is required.");
          const result = await crowdsourcing.dispatchPendingOutreach(campaignId, {
            dailyOutreachCap: body.dailyOutreachCap,
            dryRun: body.dryRun,
          });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "outreach_dispatched",
            targetType: "campaign",
            targetId: campaignId,
            detail: {
              sent: result.sent,
              blockedStop: result.blockedStop,
              blockedPolicy: result.blockedPolicy,
              failed: result.failed,
              dryRun: body.dryRun ?? null,
            },
          });
          analytics.invalidateCache();
          eventHub.publish("outreach", { action: "dispatched", campaignId, sent: result.sent });
          return jsonResponse(result);
        }

        if (method === "GET" && path === "/api/discovery/leads") {
          const q = parsePaginationQuery(url.searchParams);
          const cityParam = url.searchParams.get("city")?.trim().toLowerCase() || undefined;
          const category = url.searchParams.get("category")?.trim() || undefined;
          const desireLane = url.searchParams.get("desireLane")?.trim() || undefined;
          const rawVertical = url.searchParams.get("vertical")?.trim() || undefined;
          const vertical =
            rawVertical === "slop" || rawVertical === "peon" || rawVertical === "friends" || rawVertical === "ntwrk"
              ? rawVertical
              : undefined;
          const unconvertedOnly = url.searchParams.get("unconvertedOnly") === "true";
          const leads = await opts.store.listDiscoveredLeads({
            city: cityParam,
            category,
            desireLane,
            vertical,
            unconvertedOnly,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ ok: true, leads });
        }

        if (method === "GET" && path === "/api/discovery/weekly-drop") {
          const cityParam = url.searchParams.get("city")?.trim().toLowerCase() || "nyc";
          requireCityPack(cityParam);
          const [deficits, storedLeads] = await Promise.all([
            typeof bridge.getSupplyDeficits === "function"
              ? bridge.getSupplyDeficits(cityParam).catch(() => [])
              : Promise.resolve([]),
            opts.store.listDiscoveredLeads({ city: cityParam, limit: 50 }).catch(() => []),
          ]);
          const mappedLeads = storedLeads.map((l) => {
            const resolvedLane: DesireLaneId =
              l.desireLane ??
              (l.vertical === "slop"
                ? "soulmate_dating"
                : l.vertical === "peon"
                  ? "money_work"
                  : l.vertical === "friends"
                    ? "ideal_friends"
                    : "elite_serendipity");
            const resolvedCategory: "venue" | "event" | "creator" | "vip" | "community" =
              l.category === "venue" ||
              l.category === "event" ||
              l.category === "creator" ||
              l.category === "vip" ||
              l.category === "community"
                ? l.category
                : "community";
            return {
              dedupeKey: l.dedupeKey,
              city: l.city,
              vertical: l.vertical,
              category: resolvedCategory,
              title: l.title,
              summary: typeof l.payload.summary === "string" ? l.payload.summary : l.title,
              source: l.source as DiscoverySource,
              sourceUrl: l.url ?? "",
              contactHint: typeof l.payload.contactHint === "string" ? l.payload.contactHint : null,
              score: typeof l.payload.score === "number" ? l.payload.score : 60,
              discoveredAt: l.lastSeenAt,
              desireLane: resolvedLane,
              desireLanes: [resolvedLane],
              tags: Array.isArray(l.payload.tags) ? l.payload.tags.filter((t): t is string => typeof t === "string") : [],
            };
          });
          const digest = buildWeeklyCityDropDigest(cityParam, deficits, mappedLeads, {
            generatedAt: new Date(clock.now()).toISOString(),
          });
          return jsonResponse({ ok: true, digest });
        }

        if (method === "POST" && path === "/api/qr-batches/bring-a-friend") {
          const rawBody = await readJsonBody(request);
          const city = typeof rawBody.city === "string" && rawBody.city.trim() ? rawBody.city.trim().toLowerCase() : "nyc";
          requireCityPack(city);
          const appId: "slop" | "friends" = rawBody.appId === "slop" ? "slop" : "friends";
          const campaignId =
            (typeof rawBody.campaignId === "string" && rawBody.campaignId.trim()) ||
            (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0]?.id ||
            NYC_LAUNCH_CAMPAIGN.id;
          const existingBatches = await opts.store.listQrBatches({ campaignId, city, limit: 200 });
          const sequenceNumber =
            typeof rawBody.sequenceNumber === "number" && Number.isFinite(rawBody.sequenceNumber)
              ? Math.max(1, Math.floor(rawBody.sequenceNumber))
              : existingBatches.length + 1;
          const plan = buildBringAFriendQrBatchPlan({
            city,
            appId,
            campaignId,
            sequenceNumber,
            neighborhood: typeof rawBody.neighborhood === "string" ? rawBody.neighborhood : undefined,
            env,
          });
          let batch: QrBatch | null = null;
          if (rawBody.persist !== false) {
            const printQty =
              typeof rawBody.printQty === "number" && Number.isFinite(rawBody.printQty)
                ? Math.max(0, Math.round(rawBody.printQty))
                : 100;
            batch = await opts.store.createQrBatch({
              campaignId,
              city: plan.city,
              batchCode: plan.batchCode,
              destinationUrl: plan.destinationUrl,
              printQty,
            });
          }
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "bring_a_friend_qr_batch_created",
            targetType: "qr_batch",
            targetId: batch?.id ?? plan.batchCode,
            detail: { city: plan.city, appId: plan.appId, loopKind: plan.loopKind },
          });
          return jsonResponse({ ok: true, plan, ...(batch ? { batch } : {}) }, batch ? 201 : 200);
        }

        if (method === "POST" && path === "/api/ambassadors/packet") {
          const rawBody = await readJsonBody(request);
          const city = typeof rawBody.city === "string" && rawBody.city.trim() ? rawBody.city.trim().toLowerCase() : "nyc";
          requireCityPack(city);
          const appId: BrandAppId =
            rawBody.appId === "slop" || rawBody.appId === "peon" || rawBody.appId === "friends" || rawBody.appId === "ntwrk"
              ? rawBody.appId
              : "friends";
          const campaignId =
            (typeof rawBody.campaignId === "string" && rawBody.campaignId.trim()) ||
            (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0]?.id ||
            NYC_LAUNCH_CAMPAIGN.id;
          const sequenceNumber =
            typeof rawBody.sequenceNumber === "number" && Number.isFinite(rawBody.sequenceNumber)
              ? Math.max(1, Math.floor(rawBody.sequenceNumber))
              : 1;
          const packet = buildCityAmbassadorOnboardingPacket({
            city,
            appId,
            campaignId,
            sequenceNumber,
          });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "ambassador_packet_generated",
            targetType: "campaign",
            targetId: campaignId,
            detail: { city: packet.city, appId: packet.appId, batchCode: packet.batchCode },
          });
          return jsonResponse({ ok: true, packet }, 201);
        }

        if (method === "POST" && (path === "/api/discovery" || path === "/api/discovery/nyc")) {
          const rl = compliance.checkRouteRateLimit("discovery", 60, 60_000, 20);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const parsed = parseDiscoveryRequest(await readJsonBody(request));
          const targetCity = parsed.city ?? "nyc";
          requireCityPack(targetCity);
          const categories = parsed.categories ? new Set(parsed.categories) : null;
          const supplyDeficits =
            typeof bridge.getSupplyDeficits === "function"
              ? await bridge.getSupplyDeficits(targetCity).catch(() => [])
              : [];
          const result = await discoverCityLeads({
            fetchImpl: opts.discoveryFetch,
            clock,
            env,
            city: targetCity,
            limitPerSource: parsed.limitPerSource,
            redditSubreddits: parsed.redditSubreddits,
            youtubeChannelIds: parsed.youtubeChannelIds,
            includeSources: parsed.includeSources as DiscoverySource[] | undefined,
            includeVipBdSources: Boolean(parsed.includeVipBd),
            supplyDeficits,
            includeHnHiring: true,
            includeLead: categories ? (lead) => categories.has(lead.category) : undefined,
          });
          for (const lead of result.leads) {
            await opts.store
              .upsertDiscoveredLead({
                city: targetCity,
                dedupeKey: lead.dedupeKey,
                source: lead.source,
                category: lead.category,
                title: lead.title,
                url: lead.sourceUrl || null,
                desireLane: lead.desireLane ?? null,
                vertical: lead.vertical,
                payload: {
                  score: lead.score,
                  contactHint: lead.contactHint,
                  intentSignal: lead.intentSignal ?? null,
                },
              })
              .catch(() => undefined);
          }
          let persistedCount = 0;
          let deduplicatedCount = 0;
          const persistedIds: string[] = [];
          if (parsed.autoPersist && result.leads.length > 0) {
            const targetCampaignId =
              parsed.campaignId ??
              (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0]?.id ??
              (await opts.store.listCampaigns({ limit: 1 }))[0]?.id;
            if (targetCampaignId) {
              const [existingDeals, existingVips, existingHumans] = await Promise.all([
                opts.store.listBdDeals({ city: targetCity, limit: 1000 }),
                opts.store.listVipProspects({ city: targetCity, limit: 1000 }),
                opts.store.listHumans({ city: targetCity, limit: 1000 }),
              ]);
              const seenBdKeys = new Set<string>();
              for (const deal of existingDeals) {
                seenBdKeys.add(`name:${deal.city.trim().toLowerCase()}::${deal.venueName.trim().toLowerCase()}`);
                const urlMatch = deal.notes?.match(/https?:\/\/\S+/i);
                if (urlMatch?.[0]) {
                  seenBdKeys.add(`url:${urlMatch[0].trim().toLowerCase()}`);
                }
              }
              const seenVipKeys = new Set<string>();
              for (const vip of existingVips) {
                seenVipKeys.add(`name:${vip.city.trim().toLowerCase()}::${vip.name.trim().toLowerCase()}`);
                if (vip.contactEmail?.trim()) {
                  seenVipKeys.add(`email:${vip.contactEmail.trim().toLowerCase()}`);
                }
                if (vip.sourceUrl?.trim()) {
                  seenVipKeys.add(`url:${vip.sourceUrl.trim().toLowerCase()}`);
                }
              }
              const seenHumanKeys = new Set<string>();
              for (const human of existingHumans) {
                seenHumanKeys.add(`hmac:${human.handleOrEmailHmac}`);
                if (human.contactEmail?.trim()) {
                  seenHumanKeys.add(`email:${human.contactEmail.trim().toLowerCase()}`);
                }
              }

              for (const lead of result.leads) {
                const target: "bd" | "vip" | "human" =
                  lead.category === "venue" ? "bd" : lead.category === "vip" ? "vip" : "human";
                const converted = convertDiscoveredLeadToEntityInput(lead, target, {
                  campaignId: targetCampaignId,
                  city: targetCity,
                  env,
                });
                if (converted.target === "bd") {
                  const dealCity = (converted.input.city ?? targetCity).trim().toLowerCase();
                  const nameKey = `name:${dealCity}::${converted.input.venueName.trim().toLowerCase()}`;
                  const urlKey = lead.sourceUrl.trim() ? `url:${lead.sourceUrl.trim().toLowerCase()}` : null;
                  if (seenBdKeys.has(nameKey) || (urlKey && seenBdKeys.has(urlKey))) {
                    deduplicatedCount += 1;
                    continue;
                  }
                  const deal = await opts.store.createBdDeal(converted.input);
                  seenBdKeys.add(nameKey);
                  if (urlKey) seenBdKeys.add(urlKey);
                  persistedIds.push(deal.id);
                  persistedCount += 1;
                } else if (converted.target === "vip") {
                  const vipCity = (converted.input.city ?? targetCity).trim().toLowerCase();
                  const nameKey = `name:${vipCity}::${converted.input.name.trim().toLowerCase()}`;
                  const emailKey = converted.input.contactEmail?.trim()
                    ? `email:${converted.input.contactEmail.trim().toLowerCase()}`
                    : null;
                  const urlKey = (converted.input.sourceUrl ?? lead.sourceUrl).trim()
                    ? `url:${(converted.input.sourceUrl ?? lead.sourceUrl).trim().toLowerCase()}`
                    : null;
                  if (
                    seenVipKeys.has(nameKey) ||
                    (emailKey && seenVipKeys.has(emailKey)) ||
                    (urlKey && seenVipKeys.has(urlKey))
                  ) {
                    deduplicatedCount += 1;
                    continue;
                  }
                  const prospect = await opts.store.createVipProspect(converted.input);
                  seenVipKeys.add(nameKey);
                  if (emailKey) seenVipKeys.add(emailKey);
                  if (urlKey) seenVipKeys.add(urlKey);
                  persistedIds.push(prospect.id);
                  persistedCount += 1;
                } else {
                  const hmacKey = `hmac:${converted.input.handleOrEmailHmac}`;
                  const emailKey = converted.input.contactEmail?.trim()
                    ? `email:${converted.input.contactEmail.trim().toLowerCase()}`
                    : null;
                  if (seenHumanKeys.has(hmacKey) || (emailKey && seenHumanKeys.has(emailKey))) {
                    deduplicatedCount += 1;
                    continue;
                  }
                  const human = await opts.store.upsertHuman(converted.input);
                  seenHumanKeys.add(hmacKey);
                  if (emailKey) seenHumanKeys.add(emailKey);
                  persistedIds.push(human.id);
                  persistedCount += 1;
                }
              }
              if (persistedCount > 0) {
                await opts.store.recordOperatorAudit({
                  actor: "operator",
                  action: "discovery_auto_persisted",
                  targetType: "campaign",
                  targetId: targetCampaignId,
                  detail: { city: targetCity, persistedCount, deduplicatedCount },
                });
                eventHub.publish("campaign", {
                  action: "discovery_auto_persisted",
                  campaignId: targetCampaignId,
                  city: targetCity,
                  persistedCount,
                });
              }
            }
          }
          return jsonResponse({
            ok: true,
            ...result,
            persistedCount,
            ...(parsed.autoPersist ? { deduplicatedCount, persistedIds } : {}),
            summary: {
              totalLeads: result.leads.length,
              errors: result.errors.length,
            },
          });
        }

        // Paid Ads Control Routes
        if (method === "GET" && path === "/api/ads/campaigns") {
          const q = parsePaginationQuery(url.searchParams);
          const rawPlatform = url.searchParams.get("platform")?.trim();
          const platform = rawPlatform ? normalizeAdPlatform(rawPlatform) : undefined;
          const campaigns = await opts.store.listAdCampaigns({
            platform: platform ? (platform.replace("_ads", "") as "meta" | "google" | "tiktok" | "reddit" | "x") : undefined,
            city: q.city,
            status: (q.status || undefined) as "active" | "paused" | "dry_run" | "failed" | undefined,
            limit: q.limit,
          });
          return jsonResponse({ campaigns, adapters: adAdapters.getStatus() });
        }
        if (method === "POST" && path === "/api/ads/campaigns") {
          const rl = compliance.checkRouteRateLimit("ads_launch", 30, 60_000, 10);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const body = parseCreateAdCampaign(await readJsonBody(request));
          let resolvedCampaign = null;
          if (body.campaignId) {
            resolvedCampaign = await opts.store.getCampaign(body.campaignId);
            if (!resolvedCampaign) {
              throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${body.campaignId}`);
            }
          } else {
            resolvedCampaign =
              (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0] ??
              (await opts.store.listCampaigns({ limit: 1 }))[0] ??
              null;
          }
          if (!resolvedCampaign) {
            throw new HttpValidationError(
              400,
              "NO_CAMPAIGN_AVAILABLE",
              "Create or seed a campaign before launching ad campaigns.",
            );
          }
          const adPlatform = normalizeAdPlatform(body.platform) ?? "meta_ads";
          const adIdempotencyKey = `ad-launch:${body.platform}:${body.city}:${body.name}:${clock.now()}:${randomBytes(6).toString("hex")}`;
          const { receipt: result, adCampaign: campaign, adStatus: status } = await executeAdCampaignLaunch({
            campaign: resolvedCampaign,
            adPlatform,
            shortPlatform: body.platform,
            appId: body.appId,
            city: body.city,
            campaignName: body.name,
            objective: body.objective ?? "OUTCOME_TRAFFIC",
            dailyBudgetCents: body.dailyBudgetCents,
            destinationUrl: body.destinationUrl,
            adCopy: body.adCopy ?? `${body.name} — curated local introductions.`,
            accountId: body.accountId,
            idempotencyKey: adIdempotencyKey,
            spendTier: 4,
            auditAction: "ad_campaign_created",
          });
          eventHub.publish("campaign", { action: "ad_campaign_created", id: campaign.id, platform: body.platform, status });
          return jsonResponse({ ok: result.ok, campaign, result }, result.ok ? 201 : 400);
        }
        const adCampaignActionMatch = /^\/api\/ads\/campaigns\/([^/]+)\/(pause|resume)$/.exec(path);
        if (method === "POST" && adCampaignActionMatch?.[1] && adCampaignActionMatch[2]) {
          const rl = compliance.checkRouteRateLimit("ads_control", 60, 60_000, 15);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const id = decodeURIComponent(adCampaignActionMatch[1]);
          const action = adCampaignActionMatch[2] as "pause" | "resume";
          const existing = await opts.store.getAdCampaign(id);
          if (!existing) throw new HttpValidationError(404, "NOT_FOUND", `Ad campaign not found: ${id}`);
          if (!existing.externalRef) {
            throw new HttpValidationError(
              400,
              "MISSING_EXTERNAL_REF",
              `Ad campaign ${existing.id} has no external platform reference and cannot be ${action === "pause" ? "paused" : "resumed"}.`,
            );
          }
          const adPlatform = normalizeAdPlatform(existing.platform) ?? "meta_ads";
          const externalId = existing.externalRef;
          const storedAccountId =
            typeof existing.metadata?.accountId === "string" ? existing.metadata.accountId : undefined;
          let resumeSpend = undefined;
          if (action === "resume") {
            let parentCampaign = null;
            if (existing.campaignId) {
              parentCampaign = await opts.store.getCampaign(existing.campaignId);
              if (!parentCampaign) {
                throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${existing.campaignId}`);
              }
            } else {
              parentCampaign =
                (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0] ??
                (await opts.store.listCampaigns({ limit: 1 }))[0] ??
                null;
            }
            if (!parentCampaign) {
              throw new HttpValidationError(
                400,
                "NO_CAMPAIGN_AVAILABLE",
                "Create or seed a campaign before resuming ad campaigns.",
              );
            }
            resumeSpend = spendAuthFromCampaign(parentCampaign, existing.dailyBudgetCents, {
              tier: 4,
              useSlopCash: false,
              env,
            });
          }
          const result =
            action === "pause"
              ? await adAdapters.pauseCampaign({
                  platform: adPlatform,
                  externalCampaignId: externalId,
                  accountId: storedAccountId,
                })
              : await adAdapters.resumeCampaign({
                  platform: adPlatform,
                  externalCampaignId: externalId,
                  accountId: storedAccountId,
                  spend: resumeSpend,
                });
          await compliance.persistState(opts.store).catch(() => undefined);
          if (!result.ok) {
            await opts.store.recordOperatorAudit({
              actor: "operator",
              action: action === "pause" ? "ad_campaign_pause_failed" : "ad_campaign_resume_failed",
              targetType: "ad_campaign",
              targetId: existing.id,
              detail: { platform: existing.platform, status: existing.status, ok: false, reason: result.reason },
            });
            return jsonResponse(
              { ok: false, campaign: existing, result, error: result.reason },
              result.status >= 400 ? result.status : 502,
            );
          }
          const nextStatus =
            action === "pause" ? "paused" : result.mode === "dry_run" ? "dry_run" : "active";
          const campaign = await opts.store.updateAdCampaignStatus(existing.id, {
            status: nextStatus,
            metadata: {
              ...existing.metadata,
              lastAction: action,
              lastAdapterMode: result.mode,
              lastReason: result.reason,
            },
          });
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: action === "pause" ? "ad_campaign_paused" : "ad_campaign_resumed",
            targetType: "ad_campaign",
            targetId: campaign.id,
            detail: { platform: campaign.platform, status: nextStatus, ok: result.ok },
          });
          eventHub.publish("campaign", { action: `ad_campaign_${action}d`, id: campaign.id, status: nextStatus });
          return jsonResponse({ ok: result.ok, campaign, result });
        }
        if (method === "POST" && path === "/api/ads/conversions") {
          const rl = compliance.checkRouteRateLimit("ads_conversions", 120, 60_000, 30);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const body = parseAdConversion(await readJsonBody(request));
          const adPlatform = normalizeAdPlatform(body.platform) ?? "meta_ads";
          const result = await adAdapters.sendConversionEvent({
            platform: adPlatform,
            accountId: body.accountId,
            eventName: body.eventName,
            eventTimeSec: Math.floor(clock.now() / 1000),
            eventId: body.eventId,
            valueCents: body.valueCents ?? 0,
            gclid: body.gclid,
            fbclid: body.fbclid,
            ttclid: body.ttclid,
            hashedEmail: body.hashedEmail,
            hashedPhone: body.hashedPhone,
            contactHash: body.contactHash,
            eventSourceUrl: body.eventSourceUrl,
            conversionAction: body.conversionAction,
            idempotencyKey: `ad-conv:${body.platform}:${body.eventId}`,
          });
          await compliance.persistState(opts.store).catch(() => undefined);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "ad_conversion_forwarded",
            targetType: "ad_conversion",
            targetId: body.eventId,
            detail: { platform: body.platform, eventName: body.eventName, ok: result.ok, mode: result.mode },
          });
          eventHub.publish("attribution", {
            action: "ads_conversion",
            platform: adPlatform,
            eventId: body.eventId,
            ok: result.ok,
          });
          return jsonResponse({ ok: result.ok, result, receipt: result }, result.ok ? 200 : result.status >= 400 ? result.status : 502);
        }

        // Wired Paid-Adapter Operational Routes (Print Fliers, RentAHuman Bounties, Luma Events)
        if (method === "POST" && path === "/api/print/fliers") {
          const rl = compliance.checkRouteRateLimit("print_fliers", 20, 60_000, 5);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const body = parsePrintFliers(await readJsonBody(request));
          let campaign = null;
          if (body.campaignId) {
            campaign = await opts.store.getCampaign(body.campaignId);
            if (!campaign) {
              throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${body.campaignId}`);
            }
          } else {
            campaign =
              (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0] ??
              (await opts.store.listCampaigns({ limit: 1 }))[0] ??
              null;
          }
          if (!campaign) {
            throw new HttpValidationError(400, "NO_CAMPAIGN_AVAILABLE", "Create or seed a campaign before ordering print fliers.");
          }
          const productType =
            body.productSpec.toLowerCase().includes("postcard")
              ? "postcards"
              : body.productSpec.toLowerCase().includes("table")
                ? "tabletop_cards"
                : "fliers";
          const qrBatchCode = `${campaign.city.toUpperCase()}-PRINT-${clock.now()}`;
          const destinationAddress = `${body.shipToAddress}, ${body.shipToCity}, ${body.shipToState} ${body.shipToPostalCode}`;
          const estCostCents = body.quantity * (body.unitCostCents ?? 25);
          const receipt = await paidAdapters.execute(
            "print_fliers",
            {
              quantity: body.quantity,
              productType,
              qrBatchCode,
              destinationAddress,
              recipient: {
                name: body.shipToName,
                addressLine1: body.shipToAddress,
                city: body.shipToCity,
                stateCode: body.shipToState,
                zip: body.shipToPostalCode,
                countryCode: body.shipToCountry ?? "US",
              },
              artworkUrl: body.artworkUrl,
            },
            {
              spend: spendAuthFromCampaign(campaign, estCostCents, {
                tier: 4,
                useSlopCash: false,
                env,
              }),
              idempotencyKey: body.idempotencyKey ?? `print:${campaign.id}:${clock.now()}`,
              campaignId: campaign.id,
              preferredProvider: body.provider,
            },
          );
          await compliance.persistState(opts.store).catch(() => undefined);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "print_fliers_ordered",
            targetType: "print_order",
            targetId: receipt.externalRef ?? receipt.idempotencyKey,
            detail: { quantity: body.quantity, provider: receipt.provider, mode: receipt.mode, ok: receipt.ok },
          });
          return jsonResponse({ ok: receipt.ok, receipt }, receipt.ok ? 201 : 400);
        }

        if (method === "POST" && path === "/api/bounties") {
          const rl = compliance.checkRouteRateLimit("bounties", 30, 60_000, 10);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const body = parseCreateBounty(await readJsonBody(request));
          let campaign = null;
          if (body.campaignId) {
            campaign = await opts.store.getCampaign(body.campaignId);
            if (!campaign) {
              throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${body.campaignId}`);
            }
          } else {
            campaign =
              (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0] ??
              (await opts.store.listCampaigns({ limit: 1 }))[0] ??
              null;
          }
          if (!campaign) {
            throw new HttpValidationError(400, "NO_CAMPAIGN_AVAILABLE", "Create or seed a campaign before posting bounties.");
          }
          const receipt = await paidAdapters.execute(
            "rentahuman",
            {
              city: body.city,
              title: body.title,
              brief: body.description,
              neighborhood: body.locationHint,
              shiftHours: 2,
              budgetCents: body.budgetCents,
              requiredProofs: ["photo_checkin", "ftc_disclosure"],
            },
            {
              spend: spendAuthFromCampaign(campaign, body.budgetCents, {
                tier: 4,
                useSlopCash: false,
                env,
              }),
              idempotencyKey: body.idempotencyKey ?? `bounty:${campaign.id}:${clock.now()}`,
              campaignId: campaign.id,
              preferredProvider: "rentahuman",
            },
          );
          await compliance.persistState(opts.store).catch(() => undefined);
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "bounty_created",
            targetType: "bounty",
            targetId: receipt.externalRef ?? receipt.idempotencyKey,
            detail: { city: body.city, budgetCents: body.budgetCents, mode: receipt.mode, ok: receipt.ok },
          });
          return jsonResponse({ ok: receipt.ok, receipt }, receipt.ok ? 201 : 400);
        }

        if (method === "POST" && path === "/api/events/luma") {
          const rl = compliance.checkRouteRateLimit("events_luma", 30, 60_000, 10);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const body = parseCreateLumaEvent(await readJsonBody(request));
          let campaign = null;
          if (body.campaignId) {
            campaign = await opts.store.getCampaign(body.campaignId);
            if (!campaign) {
              throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${body.campaignId}`);
            }
          } else {
            campaign =
              (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0] ??
              (await opts.store.listCampaigns({ limit: 1 }))[0] ??
              null;
          }
          if (!campaign) {
            throw new HttpValidationError(400, "NO_CAMPAIGN_AVAILABLE", "Create or seed a campaign before creating events.");
          }
          const endIso =
            body.endIso ??
            new Date(new Date(body.startIso).getTime() + 2 * 3_600_000).toISOString();
          const receipt = await paidAdapters.execute(
            "events",
            {
              name: body.title,
              description: body.description,
              startIso: body.startIso,
              endIso,
              city: body.city,
              venueName: body.venueName,
              capacity: body.capacity ?? 24,
              visibility: "private",
            },
            {
              spend: spendAuthFromCampaign(campaign, 1, {
                tier: 3,
                useSlopCash: false,
                env,
              }),
              idempotencyKey: body.idempotencyKey ?? `luma-event:${campaign.id}:${clock.now()}`,
              campaignId: campaign.id,
              preferredProvider: "luma",
            },
          );
          await compliance.persistState(opts.store).catch(() => undefined);
          let coreSync: Awaited<ReturnType<typeof registerHostedEventInCore>> | null = null;
          if (receipt.ok) {
            const receiptData = receipt.data as Record<string, unknown> | undefined;
            const eventUrl =
              (typeof receiptData?.url === "string" && receiptData.url.trim()) ||
              `https://lu.ma/${encodeURIComponent(receipt.externalRef ?? receipt.idempotencyKey)}`;
            const targetAppId = campaign.appId === "all" ? "friends" : campaign.appId;
            coreSync = await registerHostedEventInCore(
              {
                appId: targetAppId,
                provider: "luma",
                externalEventId: receipt.externalRef ?? receipt.idempotencyKey,
                title: body.title,
                city: body.city,
                venueName: body.venueName,
                url: eventUrl,
                startsAt: body.startIso,
                endsAt: endIso,
                capacity: body.capacity ?? 24,
                allAges: false,
                hostedByNetwork: true,
                status: "approved",
              },
              { env, fetchFn: opts.discoveryFetch },
            ).catch(() => null);
          }
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "luma_event_created",
            targetType: "event",
            targetId: receipt.externalRef ?? receipt.idempotencyKey,
            detail: {
              city: body.city,
              venueName: body.venueName,
              mode: receipt.mode,
              ok: receipt.ok,
              coreSynced: Boolean(coreSync?.ok),
            },
          });
          return jsonResponse({ ok: receipt.ok, receipt, ...(coreSync ? { coreSync } : {}) }, receipt.ok ? 201 : 400);
        }

        if (method === "POST" && path === "/api/dogfood/peon-role") {
          const rawBody = await readJsonBody(request);
          const obj = rawBody;
          const city = typeof obj.city === "string" && obj.city.trim() ? obj.city.trim().toLowerCase() : "nyc";
          requireCityPack(city);
          const role = (
            obj.role === "venue_scout" ||
            obj.role === "event_host" ||
            obj.role === "flyer_captain" ||
            obj.role === "video_shooter"
              ? obj.role
              : "event_host"
          );
          const ownerId =
            typeof obj.ownerId === "string" && obj.ownerId.trim()
              ? obj.ownerId.trim()
              : (env.NETWORK_OPS_PEON_OWNER_ID ?? "").trim();
          if (!ownerId) {
            throw new HttpValidationError(400, "MISSING_OWNER_ID", "ownerId (verified adult Peon ops member) is required.");
          }
          const activeTasks = await opts.store.listTasks({ city, limit: 200 });
          const existingOpsCount = activeTasks.filter(
            (t) =>
              t.status !== "cancelled" &&
              t.status !== "paid" &&
              t.title.toLowerCase().includes("the network (official)"),
          ).length;
          const plan = buildPeonInternalOpsPosting({
            city,
            role,
            neighborhood: typeof obj.neighborhood === "string" ? obj.neighborhood : undefined,
            hourlyRateUsd: typeof obj.hourlyRateUsd === "number" ? obj.hourlyRateUsd : 35,
            shiftHours: typeof obj.shiftHours === "number" ? obj.shiftHours : 3,
            existingActiveOpsTasksInCity:
              typeof obj.existingActiveOpsTasksInCity === "number"
                ? Math.max(existingOpsCount, obj.existingActiveOpsTasksInCity)
                : existingOpsCount,
          });
          if (!plan.allowed) {
            return jsonResponse({ ok: false, blocked: true, reason: plan.reason, plan }, 409);
          }
          if (obj.kind !== "job" && (
            (obj.hourlyRateUsd !== undefined && obj.hourlyRateUsd !== plan.hourlyRateCents / 100) ||
            (obj.shiftHours !== undefined && obj.shiftHours !== plan.shiftHours)
          )) throw new HttpValidationError(400, "OPS_TERMS_MISMATCH", "The supplied rate or hours differ from the operations plan.");
          const coreRes = await postDogfoodPeonRole(
            {
              kind: obj.kind === "job" ? "job" : "gig",
              seniority: typeof obj.seniority === "number" ? obj.seniority : undefined,
              ownerId,
              title: plan.title.slice(0, 80),
              city: plan.city,
              area: typeof obj.neighborhood === "string" ? obj.neighborhood : plan.city,
              mode: obj.mode === "remote" || obj.mode === "hybrid" ? obj.mode : "onsite",
              skills: Array.isArray(obj.skills)
                ? obj.skills.filter((s): s is string => typeof s === "string")
                : [role],
              rateMinCents: plan.hourlyRateCents,
              rateMaxCents: plan.hourlyRateCents,
              slots: typeof obj.slots === "number" ? obj.slots : 1,
            },
            { env, fetchFn: opts.discoveryFetch },
          );
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "dogfood_peon_role_posted",
            targetType: "dogfood_peon",
            targetId: `${plan.city}:${role}`,
            detail: { ok: coreRes.ok, skipped: Boolean(coreRes.skipped), requiresW2Agency: plan.requiresW2Agency },
          });
          return operatorPostResponse(plan, coreRes);
        }

        if (method === "POST" && path === "/api/dogfood/exchange-task") {
          const rawBody = await readJsonBody(request);
          const obj = rawBody;
          const city = typeof obj.city === "string" && obj.city.trim() ? obj.city.trim().toLowerCase() : "nyc";
          requireCityPack(city);
          const kind = (
            obj.kind === "cohost_dinner" || obj.kind === "venue_scouting" || obj.kind === "table_setup"
              ? obj.kind
              : "cohost_dinner"
          );
          const memberId =
            typeof obj.memberId === "string" && obj.memberId.trim()
              ? obj.memberId.trim()
              : (env.NETWORK_OPS_EXCHANGE_MEMBER_ID ?? "").trim();
          if (!memberId) {
            throw new HttpValidationError(400, "MISSING_MEMBER_ID", "memberId (verified adult ntwrk ops member) is required.");
          }
          const plan = buildNetworkExchangeOpsTask({
            city,
            kind,
            neighborhood: typeof obj.neighborhood === "string" ? obj.neighborhood : undefined,
            dateLabel: typeof obj.dateLabel === "string" && obj.dateLabel.trim() ? obj.dateLabel.trim() : "this week",
            existingActiveOpsTasksInCity:
              typeof obj.existingActiveOpsTasksInCity === "number" ? obj.existingActiveOpsTasksInCity : 0,
          });
          if (!plan.allowed) {
            return jsonResponse({ ok: false, blocked: true, reason: plan.reason, plan }, 409);
          }
          const coreRes = await postDogfoodExchangeTask(
            {
              memberId,
              city: plan.city,
              neighborhood: typeof obj.neighborhood === "string" ? obj.neighborhood : null,
              side: "seeking",
              category: "services",
              subCategory:
                typeof obj.subCategory === "string" && obj.subCategory.trim()
                  ? obj.subCategory.trim()
                  : "services_general",
              mode: typeof obj.priceCents === "number" && obj.priceCents > 0 ? "paid_in_person" : "iso",
              title: plan.title.slice(0, 120),
              summary: plan.description.slice(0, 500),
              priceCents: typeof obj.priceCents === "number" ? obj.priceCents : null,
              tags: ["official_network_task", kind],
            },
            { env, fetchFn: opts.discoveryFetch },
          );
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "dogfood_exchange_task_posted",
            targetType: "dogfood_exchange",
            targetId: `${plan.city}:${kind}`,
            detail: { ok: coreRes.ok, skipped: Boolean(coreRes.skipped), status: coreRes.status },
          });
          return operatorPostResponse(plan, coreRes);
        }

        if (method === "POST" && path === "/api/dogfood/launch-event") {
          const body = parseCreateLumaEvent(await readJsonBody(request));
          requireCityPack(body.city);
          const campaign =
            (body.campaignId ? await opts.store.getCampaign(body.campaignId) : null) ??
            (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0] ??
            (await opts.store.listCampaigns({ limit: 1 }))[0] ??
            null;
          if (!campaign) {
            throw new HttpValidationError(400, "NO_CAMPAIGN_AVAILABLE", "Create or seed a campaign before launching an event.");
          }
          const endIso =
            body.endIso ??
            new Date(new Date(body.startIso).getTime() + 2 * 3_600_000).toISOString();
          const lumaReceipt = await paidAdapters.execute(
            "events",
            {
              name: body.title,
              description: `${body.description}\n\nHosted by The Network (official, 18+ adults only, public venue).`,
              startIso: body.startIso,
              endIso,
              city: body.city,
              venueName: body.venueName,
              capacity: body.capacity ?? 24,
              visibility: "private",
            },
            {
              spend: spendAuthFromCampaign(campaign, 1, { tier: 3, useSlopCash: false, env }),
              idempotencyKey: body.idempotencyKey ?? `dogfood-launch-event:${campaign.id}:${clock.now()}`,
              campaignId: campaign.id,
              preferredProvider: "luma",
            },
          );
          const receiptData = lumaReceipt.data as Record<string, unknown> | undefined;
          const eventUrl =
            (typeof receiptData?.url === "string" && receiptData.url.trim()) ||
            `https://lu.ma/${encodeURIComponent(lumaReceipt.externalRef ?? lumaReceipt.idempotencyKey)}`;
          const targetAppId = campaign.appId === "all" ? "friends" : campaign.appId;
          const coreRes = lumaReceipt.ok
            ? await registerHostedEventInCore(
                {
                  appId: targetAppId,
                  provider: "luma",
                  externalEventId: lumaReceipt.externalRef ?? lumaReceipt.idempotencyKey,
                  title: body.title,
                  city: body.city,
                  venueName: body.venueName,
                  url: eventUrl,
                  startsAt: body.startIso,
                  endsAt: endIso,
                  capacity: body.capacity ?? 24,
                  allAges: false,
                  hostedByNetwork: true,
                  status: "approved",
                },
                { env, fetchFn: opts.discoveryFetch },
              )
            : { ok: false, status: 400, error: "luma_creation_failed" };
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "dogfood_launch_event_created",
            targetType: "event",
            targetId: lumaReceipt.externalRef ?? lumaReceipt.idempotencyKey,
            detail: { city: body.city, venueName: body.venueName, lumaOk: lumaReceipt.ok, coreOk: coreRes.ok },
          });
          return jsonResponse(
            { ok: lumaReceipt.ok, lumaReceipt, coreSync: coreRes },
            lumaReceipt.ok ? 201 : 400,
          );
        }

        if (method === "POST" && path === "/api/discovery/convert") {
          const body = parseDiscoveryConvert(await readJsonBody(request));
          let resolvedCampaignId: string | undefined;
          if (body.campaignId) {
            const explicitCampaign = await opts.store.getCampaign(body.campaignId);
            if (!explicitCampaign) {
              throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${body.campaignId}`);
            }
            resolvedCampaignId = explicitCampaign.id;
          } else {
            resolvedCampaignId =
              (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0]?.id ??
              (await opts.store.listCampaigns({ limit: 1 }))[0]?.id;
          }
          if (!resolvedCampaignId) {
            throw new HttpValidationError(
              400,
              "NO_CAMPAIGN_AVAILABLE",
              "Create or seed a campaign before converting discovery leads.",
            );
          }
          const leadWithTime = {
            ...body.lead,
            discoveredAt: body.lead.discoveredAt || new Date(clock.now()).toISOString(),
          };
          const converted = convertDiscoveredLeadToEntityInput(leadWithTime, body.target, {
            campaignId: resolvedCampaignId,
            city: body.city,
            env,
          });
          if (converted.target === "bd") {
            const deal = await opts.store.createBdDeal(converted.input);
            eventHub.publish("bd_deal", { action: "converted_from_discovery", id: deal.id });
            return jsonResponse({ ok: true, target: "bd", deal }, 201);
          }
          if (converted.target === "vip") {
            const prospect = await opts.store.createVipProspect(converted.input);
            eventHub.publish("vip_prospect", { action: "converted_from_discovery", id: prospect.id });
            return jsonResponse({ ok: true, target: "vip", prospect }, 201);
          }
          const human = await opts.store.upsertHuman(converted.input);
          eventHub.publish("human", { action: "converted_from_discovery", id: human.id });
          return jsonResponse({ ok: true, target: "human", human }, 201);
        }

        // Attribution
        if (method === "GET" && path === "/api/attribution") {
          const q = parsePaginationQuery(url.searchParams);
          const taskId = url.searchParams.get("taskId")?.trim() || undefined;
          const qrBatchCode = url.searchParams.get("qrBatchCode")?.trim() || undefined;
          const appIdRaw = url.searchParams.get("appId")?.trim() || undefined;
          const events = await opts.store.listAttributionEvents({
            campaignId: q.campaignId,
            taskId,
            qrBatchCode,
            appId: appIdRaw as BrandAppId | undefined,
            limit: q.limit,
            offset: q.offset,
          });
          return jsonResponse({ events });
        }
        if (method === "POST" && path === "/api/attribution") {
          const body = parseCreateAttribution(await readJsonBody(request));
          const event = await opts.store.recordAttributionEvent(body);
          if (event.replayed !== true) {
            await applyAttributionToBandit(opts.store, event, clock).catch(() => undefined);
          }
          analytics.invalidateCache();
          eventHub.publish("attribution", { action: "recorded", id: event.id, eventKind: event.eventKind });
          return jsonResponse({ event }, 201);
        }

        // Paid Adapters
        if (method === "GET" && path === "/api/adapters") {
          return jsonResponse({
            liveBillingEnabled: paidAdapters.isLiveBillingEnabled(),
            adapters: paidAdapters.listStatus(),
          });
        }
        if (method === "GET" && path === "/api/ads/status") {
          return jsonResponse({
            liveBillingEnabled: paidAdapters.isLiveBillingEnabled(),
            platforms: adAdapters.getStatus(),
          });
        }
        if (method === "POST" && path === "/api/ads/launch") {
          const rl = compliance.checkRouteRateLimit("ads_launch", 30, 60_000, 10);
          if (!rl.allowed) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterMs: rl.retryAfterMs }), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
              },
            });
          }
          const body = parseAdsLaunch(await readJsonBody(request));
          const resolvedCampaignId =
            body.campaignId ?? (await opts.store.listCampaigns({ status: "active", limit: 1 }))[0]?.id;
          if (!resolvedCampaignId) {
            throw new HttpValidationError(400, "NO_CAMPAIGN_AVAILABLE", "Create or specify a campaign before launching ads.");
          }
          const campaign = await opts.store.getCampaign(resolvedCampaignId);
          if (!campaign) {
            throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${resolvedCampaignId}`);
          }
          const idempotencyKey =
            body.idempotencyKey ?? `ads:${body.platform}:${campaign.id}:${clock.now()}:${randomBytes(6).toString("hex")}`;
          const spendTier: 3 | 4 = body.tier === 4 ? 4 : 3;
          const normalizedCity = normalizeCityCode(body.city);
          const shortPlatform = body.platform.replace(/_ads$/, "") as
            | "meta"
            | "google"
            | "tiktok"
            | "reddit"
            | "x";
          const { receipt, adCampaign } = await executeAdCampaignLaunch({
            campaign,
            adPlatform: body.platform,
            shortPlatform,
            appId: campaign.appId,
            city: normalizedCity,
            campaignName: body.campaignName,
            objective: body.objective,
            dailyBudgetCents: body.dailyBudgetCents,
            destinationUrl: body.destinationUrl,
            adCopy: body.adCopy,
            accountId: body.accountId,
            idempotencyKey,
            spendTier,
            auditAction: "ads_campaign_launched",
          });
          eventHub.publish("campaign", {
            action: "ads_launch",
            platform: body.platform,
            campaignId: campaign.id,
            adCampaignId: adCampaign.id,
            ok: receipt.ok,
            externalRef: receipt.externalRef,
          });
          return jsonResponse({ receipt, adCampaign }, receipt.ok ? 200 : receipt.status >= 400 ? receipt.status : 502);
        }
        // Unreachable duplicate /api/ads/conversions removed (handled above).

        // slop.cash (disabled by default)
        if (method === "GET" && path === "/api/slop-cash/status") {
          const hooks = await opts.store.listSlopCashHooks({ limit: 200 });
          return jsonResponse({
            ...slopCashBridge.status(),
            hooks,
          });
        }
        if (method === "POST" && path === "/api/slop-cash/preview") {
          const body = parseSlopCashHookRequest(await readJsonBody(request));
          const task = await opts.store.getTask(body.taskId);
          if (!task) throw new HttpValidationError(404, "NOT_FOUND", `Task not found: ${body.taskId}`);
          const proof = body.proofId
            ? await opts.store.getProof(body.proofId)
            : (await opts.store.listProofs({ taskId: task.id }))[0] ?? null;
          const preview = slopCashBridge.previewHook(task, proof, {
            repoSlug: body.repoSlug,
            issueNumber: body.issueNumber,
            vaultChain: body.vaultChain,
          });
          const persisted = await opts.store.upsertSlopCashHook({
            taskId: task.id,
            repoSlug: preview.hook.repoSlug,
            issueNumber: preview.hook.issueNumber,
            vaultChain: preview.hook.vaultChain,
            estimatedUsdcCents: preview.hook.estimatedUsdcCents,
            hookState: "disabled_stub",
            enabled: false,
          });
          eventHub.publish("task", { action: "slop_cash_preview", taskId: task.id, hookId: persisted.id });
          return jsonResponse({ ...preview, hook: persisted });
        }
        if (method === "POST" && path === "/api/slop-cash/settle") {
          const body = parseSlopCashHookRequest(await readJsonBody(request));
          if (!slopCashBridge.isEnabled()) {
            throw new SlopCashDisabledError();
          }
          const task = await opts.store.getTask(body.taskId);
          if (!task) throw new HttpValidationError(404, "NOT_FOUND", `Task not found: ${body.taskId}`);
          const campaign = await opts.store.getCampaign(task.campaignId);
          if (!campaign) {
            throw new HttpValidationError(404, "NOT_FOUND", `Campaign not found: ${task.campaignId}`);
          }
          const proof = body.proofId
            ? await opts.store.getProof(body.proofId)
            : (await opts.store.listProofs({ taskId: task.id }))[0] ?? null;
          const res = await slopCashBridge.settleHook({
            campaign,
            task,
            proof,
            repoSlug: body.repoSlug,
            issueNumber: body.issueNumber,
            vaultChain: body.vaultChain,
          });
          let updatedTask = task;
          if (!res.settled && task.status !== "paid" && task.status !== "cancelled" && task.status !== "pending_settlement") {
            updatedTask = await opts.store.updateTask(task.id, {
              status: "pending_settlement",
              slopCashEnvEnabled: slopCashBridge.isEnabled(),
            });
          }
          const auditAction = res.settled ? "slop_cash_settled" : "slop_cash_pending_settlement";
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: auditAction,
            targetType: "task",
            targetId: task.id,
            detail: {
              campaignId: campaign.id,
              settled: res.settled,
              settlementStatus: res.settlementStatus,
              hookState: res.hook.hookState,
              externalTxHash: res.hook.externalTxHash,
              taskStatus: updatedTask.status,
            },
          });
          eventHub.publish("task", {
            action: auditAction,
            taskId: task.id,
            settled: res.settled,
            settlementStatus: res.settlementStatus,
            taskStatus: updatedTask.status,
          });
          return jsonResponse({ ...res, task: updatedTask });
        }

        // Daemon & Autopilot
        if (method === "GET" && (path === "/api/daemon/status" || path === "/api/autopilot/daemon")) {
          const status = daemon.getStatus();
          return jsonResponse({ ...status, enabled: status.running });
        }
        if (method === "POST" && path === "/api/daemon/start") {
          daemon.start();
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "daemon_started",
            targetType: "daemon",
            targetId: "autopilot",
            detail: {},
          });
          const status = daemon.getStatus();
          return jsonResponse({ ...status, enabled: status.running });
        }
        if (method === "POST" && path === "/api/daemon/stop") {
          await daemon.stop();
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: "daemon_stopped",
            targetType: "daemon",
            targetId: "autopilot",
            detail: {},
          });
          const status = daemon.getStatus();
          return jsonResponse({ ...status, enabled: status.running });
        }
        if (method === "POST" && path === "/api/daemon/tick") {
          const report = await daemon.tickNow();
          eventHub.publish("daemon", {
            action: "manual_tick",
            campaigns: report.campaignsProcessed.length,
          });
          return jsonResponse({ ok: true, report, status: daemon.getStatus() });
        }
        if (method === "POST" && path === "/api/autopilot/daemon") {
          const body = parseAutopilotDaemonToggle(await readJsonBody(request));
          if (body.enabled) {
            daemon.start();
          } else {
            await daemon.stop();
          }
          await opts.store.recordOperatorAudit({
            actor: "operator",
            action: body.enabled ? "daemon_started" : "daemon_stopped",
            targetType: "daemon",
            targetId: "autopilot",
            detail: { enabled: body.enabled },
          });
          const status = daemon.getStatus();
          return jsonResponse({ ...status, enabled: status.running });
        }
        if (method === "POST" && path === "/api/autopilot/tick") {
          const body = parseAutopilotTick(await readJsonBody(request));
          let campaignId = body.campaignId;
          if (!campaignId) {
            const campaigns = await opts.store.listCampaigns({ status: "active" });
            campaignId = campaigns[0]?.id ?? NYC_LAUNCH_CAMPAIGN.id;
          }
          const result = await agentManager.runAutopilotTick(campaignId, {
            isQueuePaused: async ({ city, appId }) => {
              await daemon.refreshQueueBackpressure();
              return daemon.isQueuePaused(city, appId).paused;
            },
          });
          eventHub.publish("daemon", { action: "autopilot_tick", campaignId });
          return jsonResponse(result);
        }

        const exportMatch = /^\/api\/export\/([^/]+)$/.exec(path);
        if (method === "GET" && exportMatch?.[1]) {
          const entity = decodeURIComponent(exportMatch[1]).toLowerCase();
          const format = (url.searchParams.get("format")?.trim().toLowerCase() || "json");
          if (format !== "json" && format !== "csv") {
            throw new HttpValidationError(400, "INVALID_FORMAT", "format must be csv or json.");
          }
          const q = parsePaginationQuery(url.searchParams);
          let rows: Record<string, unknown>[];
          if (entity === "campaigns") {
            rows = (await opts.store.listCampaigns({ city: q.city, limit: q.limit, offset: q.offset })).map((c) => ({
              id: c.id,
              slug: c.slug,
              name: c.name,
              city: c.city,
              appId: c.appId,
              desireLane: c.desireLane ?? null,
              riskZone: c.riskZone,
              riskDial: c.riskDial,
              monthlyBudgetCents: c.monthlyBudgetCents,
              dailyCapCents: c.dailyCapCents,
              maxTaskCents: c.maxTaskCents,
              reservedCents: c.reservedCents,
              spentCents: c.spentCents,
              dailySpentCents: c.dailySpentCents,
              status: c.status,
              createdAt: c.createdAt,
              updatedAt: c.updatedAt,
            }));
          } else if (entity === "humans") {
            rows = (await opts.store.listHumans({ city: q.city, limit: q.limit, offset: q.offset })).map((h) => ({
              id: h.id,
              channel: h.channel,
              role: h.role,
              city: h.city,
              lowestAge: h.lowestAge,
              stopped: h.stopped,
              banned: h.banned,
              dailySendsToday: h.dailySendsToday,
              createdAt: h.createdAt,
            }));
          } else if (entity === "tasks" || entity === "bounties") {
            rows = (await opts.store.listTasks({ campaignId: q.campaignId, city: q.city, limit: q.limit, offset: q.offset })).map((t) => ({
              id: t.id,
              campaignId: t.campaignId,
              tier: t.tier,
              taskKind: t.taskKind,
              city: t.city,
              desireLane: t.desireLane ?? null,
              title: t.title,
              vendorChannel: t.vendorChannel,
              amountCents: t.amountCents,
              qrBatchCode: t.qrBatchCode,
              payoutRail: t.payoutRail,
              proofVerified: t.proofVerified,
              status: t.status,
              createdAt: t.createdAt,
              paidAt: t.paidAt,
            }));
          } else if (entity === "proofs") {
            rows = (await opts.store.listProofs({ limit: q.limit, offset: q.offset })).map((p) => ({
              id: p.id,
              taskId: p.taskId,
              proofKind: p.proofKind,
              qrScansCount: p.qrScansCount,
              verifiedSignupsCount: p.verifiedSignupsCount,
              ftcDisclosed: p.ftcDisclosed,
              geoTimeValid: p.geoTimeValid,
              likenessReleaseOk: p.likenessReleaseOk,
              verdict: p.verdict,
              createdAt: p.createdAt,
            }));
          } else if (entity === "outreach") {
            rows = (await opts.store.listOutreachMessages({ campaignId: q.campaignId, limit: q.limit, offset: q.offset })).map((m) => ({
              id: m.id,
              campaignId: m.campaignId,
              agentId: m.agentId,
              channel: m.channel,
              direction: m.direction ?? "outbound",
              tier: m.tier,
              leakCheckPass: m.leakCheckPass,
              status: m.status,
              sentAt: m.sentAt ?? null,
              createdAt: m.createdAt,
            }));
          } else if (entity === "attribution") {
            rows = (await opts.store.listAttributionEvents({ campaignId: q.campaignId, limit: q.limit, offset: q.offset })).map((e) => ({
              id: e.id,
              campaignId: e.campaignId,
              taskId: e.taskId,
              armId: e.armId ?? null,
              desireLane: e.desireLane ?? null,
              qrBatchCode: e.qrBatchCode,
              eventKind: e.eventKind,
              city: e.city,
              appId: e.appId,
              count: e.count,
              createdAt: e.createdAt,
            }));
          } else if (entity === "budget" || entity === "budget-ledger") {
            rows = (await opts.store.listBudgetLedger({ campaignId: q.campaignId, limit: q.limit, offset: q.offset })) as unknown as Record<string, unknown>[];
          } else if (entity === "bandit" || entity === "experiments") {
            rows = (await opts.store.listBanditArms({ campaignId: q.campaignId, limit: q.limit, offset: q.offset })) as unknown as Record<string, unknown>[];
          } else if (entity === "bd" || entity === "bd-deals" || entity === "deals") {
            rows = (await opts.store.listBdDeals({ campaignId: q.campaignId, city: q.city, limit: q.limit, offset: q.offset })).map((d) => ({
              id: d.id,
              campaignId: d.campaignId,
              city: d.city,
              desireLane: d.desireLane ?? null,
              venueName: d.venueName,
              vertical: d.vertical,
              stage: d.stage,
              offeredCents: d.offeredCents,
              phoneCallbackVerified: d.phoneCallbackVerified,
              qrBatchId: d.qrBatchId,
              createdAt: d.createdAt,
              updatedAt: d.updatedAt,
            }));
          } else if (entity === "vips" || entity === "vip-prospects") {
            rows = (await opts.store.listVipProspects({ campaignId: q.campaignId, city: q.city, limit: q.limit, offset: q.offset })).map((v) => ({
              id: v.id,
              campaignId: v.campaignId,
              city: v.city,
              desireLane: v.desireLane ?? null,
              archetype: v.archetype,
              organization: v.organization,
              publicSource: v.publicSource,
              prestigeScore: v.prestigeScore,
              status: v.status,
              createdAt: v.createdAt,
              updatedAt: v.updatedAt,
            }));
          } else if (entity === "videos" || entity === "video-assets") {
            rows = (await opts.store.listVideoAssets({ campaignId: q.campaignId, limit: q.limit, offset: q.offset })) as unknown as Record<string, unknown>[];
          } else if (entity === "qr" || entity === "qr-batches") {
            rows = (await opts.store.listQrBatches({ campaignId: q.campaignId, city: q.city, limit: q.limit, offset: q.offset })) as unknown as Record<string, unknown>[];
          } else if (entity === "antifraud") {
            rows = (await opts.store.listAntiFraudClaims({ campaignId: q.campaignId, limit: q.limit, offset: q.offset })).map((c) => ({
              id: c.id,
              campaignId: c.campaignId,
              phoneLineType: c.phoneLineType,
              vestingTier: c.vestingTier,
              amountCents: c.amountCents,
              status: c.status,
              createdAt: c.createdAt,
            }));
          } else if (entity === "suppressions") {
            rows = (await opts.store.listContactSuppressions(q.limit, q.offset)) as unknown as Record<string, unknown>[];
          } else if (entity === "audit") {
            rows = (await opts.store.listOperatorAudit(q.limit)).map((a) => ({
              id: a.id,
              actor: a.actor,
              action: a.action,
              targetType: a.targetType,
              targetId: a.targetId,
              createdAt: a.createdAt,
            }));
          } else if (entity === "intake") {
            rows = (await opts.store.listIntakeCandidates({ campaignId: q.campaignId, city: q.city, limit: q.limit, offset: q.offset })).map((i) => ({
              id: i.id,
              campaignId: i.campaignId,
              city: i.city,
              targetAppId: i.targetAppId,
              desireLane: i.desireLane,
              sourcePlatform: i.sourcePlatform,
              qualityScore: i.qualityScore,
              valueDelivered: i.valueDelivered,
              explicitPositiveSignal: i.explicitPositiveSignal,
              inviteAttempts: i.inviteAttempts,
              status: i.status,
              createdAt: i.createdAt,
              updatedAt: i.updatedAt,
            }));
          } else if (entity === "channels") {
            rows = (await opts.store.listChannelAccounts({ limit: q.limit, offset: q.offset })).map((ch) => ({
              id: ch.id,
              agentId: ch.agentId,
              channel: ch.channel,
              city: ch.city,
              warmupDay: ch.warmupDay,
              dailyOutreachCap: ch.dailyOutreachCap,
              sentToday: ch.sentToday,
              status: ch.status,
              createdAt: ch.createdAt,
            }));
          } else if (entity === "supply_demand" || entity === "supply-demand") {
            rows = (await analytics.getSupplyDemandCells(bridge, q.city)) as unknown as Record<string, unknown>[];
          } else if (entity === "funnel") {
            const funnel = await analytics.getFunnel(parseAnalyticsFilter(url.searchParams));
            rows = funnel.steps as unknown as Record<string, unknown>[];
          } else {
            throw new HttpValidationError(400, "UNKNOWN_EXPORT_ENTITY", `Unsupported export entity: ${entity}`);
          }
          if (format === "csv") {
            return new Response(rowsToCsv(rows), {
              status: 200,
              headers: {
                "Content-Type": "text/csv; charset=utf-8",
                "Content-Disposition": `attachment; filename="marketing-${entity}.csv"`,
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
              },
            });
          }
          return new Response(JSON.stringify({ entity, count: rows.length, rows }), {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Content-Disposition": `attachment; filename="marketing-${entity}.json"`,
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            },
          });
        }

        return jsonResponse({ error: `Route not found: ${method} ${path}` }, 404);
      } catch (err) {
        return mapErrorToResponse(err);
      }
    },
  });
  cleanupSteps.push(() => server.stop(true).catch(() => undefined));
  cleanupSteps.push(() => eventHub.closeAll());
  cleanupSteps.push(() => gameSession.stop().catch(() => undefined));
  cleanupSteps.push(() => daemon.stop().catch(() => undefined));

  const startProjectionRetry = (project: (() => Promise<void>) | undefined, message: string, code: string) => {
    if (!project) return () => undefined;
    let inFlight: Promise<void> | undefined;
    const retry = () => {
      if (!serving || inFlight) return;
      inFlight = project()
        .catch(() => { process.emitWarning(message, { code }); })
        .finally(() => { inFlight = undefined; });
    };
    const timer = setInterval(retry, 30_000);
    timer.unref();
    retry();
    return () => {
      clearInterval(timer);
      return inFlight;
    };
  };
  const stopPlatformRetry = startProjectionRetry(
    bridge.retryPendingPlatformStops?.bind(bridge), "Platform STOP recovery could not complete.", "PLATFORM_STOP_RETRY",
  );
  cleanupSteps.push(() => stopPlatformRetry());
  const stopApolloCostRetry = startProjectionRetry(
    bridge.projectPendingApolloCosts?.bind(bridge), "Apollo cost projection could not complete.", "APOLLO_COST_RETRY",
  );
  cleanupSteps.push(() => stopApolloCostRetry());

  const baseUrl = server.url.toString().replace(/\/$/, "");
  serverBaseUrl = baseUrl;
  if (!compliance.hasConfiguredPublicBaseUrl() && localBind && !isDeployedEnvironment(env)) {
    compliance.setPublicBaseUrl(baseUrl);
  }
  if (activeMockBase && (!isDeployedEnvironment(env) || embeddedMock || emulateActive || Boolean(opts.mockBaseUrl))) {
    await registerEmbeddedWebhooks(activeMockBase, baseUrl);
  }
  return {
    server,
    url: baseUrl,
    token,
    mockBaseUrl: activeMockBase,
    daemon,
    eventHub,
    bridge,
    compliance,
    analytics,
    gameSession,
    stop: async () => {
      serving = false;
      await Promise.all([stopPlatformRetry(), stopApolloCostRetry()]);
      await compliance.persistState(opts.store).catch(() => undefined);
      await daemon.stop();
      await gameSession.stop();
      await analytics.shutdown();
      eventHub.closeAll();
      await server.stop(true);
      if (restoreTwinFetch) {
        const restore = restoreTwinFetch;
        restoreTwinFetch = null;
        restore();
      }
      if (embeddedMock) {
        await embeddedMock.stop(true).catch(() => undefined);
        embeddedMock = null;
      }
    },
  };
  } catch (err) {
    await runBootCleanup();
    throw err;
  }
}

const isDirectEntry =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  const dbUrl = process.env.NETWORK_DATABASE_URL?.trim();
  const emulate = !isDeployedEnvironment(process.env) && process.env.MARKETING_EMULATE === "1";
  const clock = new RealClock();
  const store: MarketingStore = dbUrl
    ? new PgMarketingStore(dbUrl, {
        clock,
        verifiedFiatDestinations: emulate ? createEmulatedFiatDestinations() : undefined,
      })
    : new MemoryMarketingStore({ clock });

  if (store instanceof PgMarketingStore) {
    await store.migrate();
  }
  const existing = await store.listCampaigns();
  if (existing.length === 0) {
    const seedEnv = emulate ? { ...process.env, MARKETING_EMULATE: "1" } : process.env;
    const seeded = await seedNycLaunch(store, seedEnv);
    if (emulate && !seeded.campaign.billingArmed) {
      await store.setRiskDial(seeded.campaign.id, seeded.campaign.riskDial, true);
    }
  }

  const started = await createMarketingServer({
    store,
    clock,
    emulate,
    port: Number(process.env.MARKETING_PORT || process.env.PORT || DEFAULT_MARKETING_PORT),
    hostname: process.env.MARKETING_HOST || DEFAULT_MARKETING_HOST,
  });

  console.log(
    formatMarketingStartupBanner(
      started.url,
      started.token,
      dbUrl ? "postgres" : "in-memory",
      process.env,
    ),
  );
  if (started.mockBaseUrl) {
    console.log(`Emulated external services: ${started.mockBaseUrl}`);
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await started.stop();
    await store.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
