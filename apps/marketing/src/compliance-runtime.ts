import { createHmac, timingSafeEqual } from "node:crypto";
import { RealClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  AimdController,
  type AimdSnapshot,
} from "../../../packages/core/src/pacing/aimd.ts";
import {
  MultiSignalCircuitBreaker,
  type BreakerDeliveryOutcome,
  type BreakerSnapshot,
} from "../../../packages/core/src/pacing/breaker.ts";
import {
  SuppressionSync,
  evaluateComplianceGate,
  hammingDistance64,
  hasUnrenderedTemplateTokens,
  lintComplianceCopy,
  simHash64,
  type ComplianceGateDecision,
  type ComplianceMode,
  type CopyLintInput,
  type CopyLintResult,
  type EntropyCheckResult,
  type RuntimeEnvironment,
  type SuppressionRecord,
  type SuppressionScope,
  type VersionedHashKey,
} from "../../../packages/core/src/pacing/compliance.ts";
import {
  HierarchicalGcraLimiter,
  buildHierarchySpecs,
  type GcraDecision,
  type GcraSnapshot,
} from "../../../packages/core/src/pacing/gcra.ts";
import { keyedContactHash } from "./policy.ts";
import type { MarketingStore } from "./store.ts";
import type { OperatorAuditEntry } from "./types.ts";

export const ALL_COMPLIANCE_MODES: readonly ComplianceMode[] = [
  "official_api_opt_in",
  "inbound_qr_deeplink",
  "public_open_data",
  "paid_ads_api",
  "human_copilot_draft",
  "us_b2b_commercial_email",
  "creator_sponsored_outreach",
  "device_farm_social_automation",
  "unauthenticated_scraping",
  "cold_sms_without_pewc",
  "consumer_cli_subscription",
  "undisclosed_ai_persona",
  "cross_app_score_bleed",
];

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const DEFAULT_POSTAL_ADDRESS = "The Network Ops, 228 Park Ave S Suite 49120, New York, NY 10003";
const DEFAULT_UNSUBSCRIBE_BASE = "https://ops.ntwrk.party";
const DEFAULT_UNSUBSCRIBE_TTL_MS = 30 * 86_400_000;

const DEV_ENV_VALUES = new Set(["dev", "development", "local"]);
const TEST_ENV_VALUES = new Set(["test"]);
const STAGING_ENV_VALUES = new Set(["staging", "stage"]);
const PROD_ENV_VALUES = new Set(["production", "prod"]);

export function resolveRuntimeEnvironment(
  env: Record<string, string | undefined> = process.env,
): RuntimeEnvironment {
  const candidates = [
    env.MARKETING_ENV,
    env.PLATFORM_ENV,
    env.NETWORK_ENV,
    env.NODE_ENV,
  ]
    .map((value) => value?.trim().toLowerCase() ?? "")
    .filter(Boolean);
  if (candidates.some((value) => PROD_ENV_VALUES.has(value))) return "production";
  if (candidates.some((value) => STAGING_ENV_VALUES.has(value))) return "staging";
  const hasPlatformMarker = Boolean(
    env.RAILWAY_ENVIRONMENT?.trim() ||
    env.RAILWAY_PROJECT_ID?.trim() ||
    env.RAILWAY_SERVICE_ID?.trim() ||
    env.CF_PAGES?.trim() ||
    env.CLOUDFLARE_ENV?.trim() ||
    env.FLY_APP_NAME?.trim() ||
    env.RENDER?.trim() ||
    env.VERCEL?.trim() ||
    env.HEROKU_APP_NAME?.trim() ||
    env.KUBERNETES_SERVICE_HOST?.trim() ||
    env.AWS_EXECUTION_ENV?.trim() ||
    env.ECS_CONTAINER_METADATA_URI?.trim() ||
    env.K_SERVICE?.trim(),
  );
  if (hasPlatformMarker) return "production";
  if (candidates.some((value) => TEST_ENV_VALUES.has(value))) return "test";
  if (candidates.some((value) => DEV_ENV_VALUES.has(value))) return "dev";
  const hasDeployMarker = Boolean(
    env.GOOGLE_CLOUD_PROJECT?.trim() ||
    env.MARKETING_LIVE_SEND?.trim() === "1" ||
    env.MARKETING_LIVE_BILLING?.trim() === "1" ||
    (env.MARKETING_PUBLIC_BASE_URL?.trim() && !isLoopbackHttpUrl(env.MARKETING_PUBLIC_BASE_URL.trim())) ||
    isNonLoopbackDatabaseUrl(env.MARKETING_DATABASE_URL) ||
    isNonLoopbackDatabaseUrl(env.NETWORK_DATABASE_URL) ||
    isNonLoopbackDatabaseUrl(env.DATABASE_URL),
  );
  if (!hasDeployMarker && candidates.length === 0 && env.MARKETING_EMULATE?.trim() === "1") {
    return "dev";
  }
  return "production";
}

function isNonLoopbackDatabaseUrl(raw: string | undefined): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return true;
  }
}

export function isExplicitDevOrTestEnvironment(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const runtime = resolveRuntimeEnvironment(env);
  return runtime === "dev" || runtime === "test";
}

export function isLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function resolveMockBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (!isExplicitDevOrTestEnvironment(env)) return null;
  const raw = env.MARKETING_MOCK_BASE_URL?.trim() || env.MOCK_SERVICES_URL?.trim();
  if (!raw) return null;
  const normalized = raw.replace(/\/+$/, "");
  return isLoopbackHttpUrl(normalized) ? normalized : null;
}

export function isDeployedEnvironment(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return !isExplicitDevOrTestEnvironment(env);
}

function normalizeAllowlistTarget(kind: "email" | "phone" | "handle", raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (kind === "email") return trimmed.toLowerCase();
  if (kind === "phone") {
    const hasPlus = trimmed.startsWith("+");
    const digits = trimmed.replace(/\D+/g, "");
    if (!digits) return "";
    if (hasPlus) return `+${digits}`;
    if (digits.length === 10) return `+1${digits}`;
    return `+${digits}`;
  }
  return trimmed.replace(/^@+/, "").toLowerCase();
}

export function checkLiveSendAllowlist(
  kind: "email" | "phone" | "handle",
  target: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): { allowed: boolean; reason?: string } {
  if (env.LIVE_TEST_CONFIRM_LIVE_SEND !== "ALLOWLIST_ONLY") {
    return { allowed: true };
  }
  const normalizedTarget = normalizeAllowlistTarget(kind, target ?? "");
  const envKey =
    kind === "email"
      ? "LIVE_TEST_ALLOWLIST_EMAILS"
      : kind === "phone"
        ? "LIVE_TEST_ALLOWLIST_PHONES"
        : "LIVE_TEST_ALLOWLIST_HANDLES";
  if (!normalizedTarget) {
    return {
      allowed: false,
      reason: `live_allowlist_blocked: missing ${kind} target while LIVE_TEST_CONFIRM_LIVE_SEND=ALLOWLIST_ONLY`,
    };
  }
  const allowedEntries = (env[envKey] ?? "")
    .split(/[,;\n]+/)
    .map((entry) => normalizeAllowlistTarget(kind, entry))
    .filter(Boolean);
  if (!allowedEntries.includes(normalizedTarget)) {
    return {
      allowed: false,
      reason: `live_allowlist_blocked: ${kind} recipient not in ${envKey}`,
    };
  }
  return { allowed: true };
}

interface HttpOutcome extends BreakerDeliveryOutcome {
  readonly latencyMs?: number;
  readonly retryAfterHeader?: string | null;
  readonly rateLimitRemaining?: number;
  readonly rateLimitLimit?: number;
}

export interface ComplianceStatusSnapshot {
  readonly env: RuntimeEnvironment;
  readonly liveBillingEnabled: boolean;
  readonly mockModeActive: boolean;
  readonly mockBaseUrl: string | null;
  readonly gates: Record<ComplianceMode, ComplianceGateDecision>;
  readonly breakers: Record<string, BreakerSnapshot>;
  readonly aimd: Record<string, AimdSnapshot>;
  readonly auditRecent: OperatorAuditEntry[];
}

export interface UnsubscribeTokenPayload {
  readonly contactKey: string;
  readonly channel: string;
  readonly issuedAtMs: number;
  readonly brand?: string;
}

export interface MarketingComplianceRuntimeOptions {
  readonly env?: Record<string, string | undefined>;
  readonly clock?: Clock;
  readonly signingSecret?: string;
  readonly postalAddress?: string;
  readonly publicBaseUrl?: string;
}

interface BrandFooterSpec {
  readonly label: string;
  readonly sentByLine: string;
}

function resolveBrandFooterSpec(brandName?: string, appId?: string): BrandFooterSpec {
  const explicit = brandName?.trim();
  const normalizedExplicit = explicit?.toLowerCase();
  const normalizedApp = appId?.trim().toLowerCase();
  if (normalizedExplicit === "slop" || normalizedExplicit === "slop.date" || (!explicit && normalizedApp === "slop")) {
    return {
      label: "Slop",
      sentByLine: "Sent by the Slop AI assistant on behalf of Slop (slop.date).",
    };
  }
  if (normalizedExplicit === "peon" || normalizedExplicit === "peon.biz" || (!explicit && normalizedApp === "peon")) {
    return {
      label: "Peon",
      sentByLine: "Sent by the Peon AI assistant on behalf of Peon (peon.biz).",
    };
  }
  if (normalizedExplicit === "friends" || normalizedExplicit === "friends.help" || (!explicit && normalizedApp === "friends")) {
    return {
      label: "Friends",
      sentByLine: "Sent by the Friends AI assistant on behalf of Friends (friends.help).",
    };
  }
  if (normalizedExplicit === "ntwrk" || normalizedExplicit === "ntwrk.party" || (!explicit && normalizedApp === "ntwrk")) {
    return {
      label: "The Network",
      sentByLine: "Sent by The Network AI assistant on behalf of The Network (ntwrk.party).",
    };
  }
  if (explicit && normalizedExplicit !== "the network") {
    const cleanActor = explicit.replace(/\./g, " ").replace(/\s+/g, " ").trim();
    return {
      label: explicit,
      sentByLine: `Sent by the ${cleanActor} AI assistant on behalf of ${explicit}.`,
    };
  }
  return {
    label: "The Network",
    sentByLine: "Sent by The Network's AI assistant on behalf of The Network.",
  };
}

export function stripTrailingSimpleStopLine(text: string): string {
  return text.replace(/(?:\r?\n)+\s*Reply\s+STOP\s+to\s+opt\s+out\.?\s*$/i, "").trimEnd();
}

interface PersistedEntropyEntry {
  readonly hashHex: string;
  readonly atMs: number;
}

const ENTROPY_WINDOW_MS = 86_400_000;
const ENTROPY_MAX_HAMMING = 3;
const ENTROPY_MAX_NEAR_DUPLICATES = 25;
const ENTROPY_MAX_ENTRIES_PER_SCOPE = 256;

const DEFAULT_AIMD_CONFIG = {
  minConcurrency: 1,
  maxConcurrency: 12,
  initialConcurrency: 4,
  additiveStep: 1,
  decreaseFactor: 0.5,
  healthyWindow: 8,
  baselineLatencyMs: 1200,
} as const;

export class MarketingComplianceRuntime {
  readonly env: Record<string, string | undefined>;
  readonly clock: Clock;
  readonly runtimeEnv: RuntimeEnvironment;
  readonly limiter: HierarchicalGcraLimiter;

  private _suppression: SuppressionSync;
  private readonly hashKeys: readonly VersionedHashKey[];
  private readonly signingSecret: string;
  private readonly postalAddress: string;
  private publicBaseUrl: string;
  private localBaseUrl: string | null = null;
  private readonly explicitPublicBaseUrl: boolean;
  private readonly aimdByProvider = new Map<string, AimdController>();
  private readonly breakers = new Map<string, MultiSignalCircuitBreaker>();
  private readonly entropyHistory = new Map<string, PersistedEntropyEntry[]>();
  private readonly softBouncesByContact = new Map<string, number[]>();

  constructor(opts: MarketingComplianceRuntimeOptions = {}) {
    this.env = opts.env ?? process.env;
    this.clock = opts.clock ?? new RealClock();
    this.runtimeEnv = resolveRuntimeEnvironment(this.env);
    const configuredSecret =
      opts.signingSecret?.trim() ||
      this.env.MARKETING_UNSUBSCRIBE_SECRET?.trim() ||
      this.env.PLATFORM_HASH_KEY?.trim() ||
      this.env.MARKETING_CONTACT_HASH_KEY?.trim() ||
      "";
    const deployed = isDeployedEnvironment(this.env);
    if (!configuredSecret && deployed) {
      throw new Error(
        "PLATFORM_HASH_KEY, MARKETING_CONTACT_HASH_KEY, or MARKETING_UNSUBSCRIBE_SECRET must be configured in staging/production.",
      );
    }
    this.signingSecret = configuredSecret || "marketing-dev-unsubscribe-secret";
    this.postalAddress =
      opts.postalAddress?.trim() ||
      this.env.MARKETING_POSTAL_ADDRESS?.trim() ||
      DEFAULT_POSTAL_ADDRESS;
    const configuredPublicUrl =
      opts.publicBaseUrl?.trim() ||
      this.env.MARKETING_PUBLIC_BASE_URL?.trim() ||
      this.env.MARKETING_OPS_BASE_URL?.trim() ||
      "";
    this.explicitPublicBaseUrl = configuredPublicUrl.length > 0;
    this.publicBaseUrl = (configuredPublicUrl || DEFAULT_UNSUBSCRIBE_BASE).replace(/\/+$/, "");

    this.limiter = new HierarchicalGcraLimiter({ clock: this.clock });

    const primaryContactSecret =
      this.env.PLATFORM_HASH_KEY?.trim() ||
      this.env.MARKETING_CONTACT_HASH_KEY?.trim() ||
      (deployed ? this.signingSecret : "marketing-dev-hash-key");
    const hashKeys: VersionedHashKey[] = [
      {
        version: "v1",
        secret: primaryContactSecret,
      },
    ];
    if (this.signingSecret !== primaryContactSecret) {
      hashKeys.push({
        version: "v1s",
        secret: this.signingSecret,
      });
    }
    if (this.env.PLATFORM_HASH_KEY_PREV?.trim()) {
      hashKeys.push({
        version: "v0",
        secret: this.env.PLATFORM_HASH_KEY_PREV.trim(),
      });
    }
    this.hashKeys = hashKeys;
    this._suppression = new SuppressionSync({
      clock: this.clock,
      keys: hashKeys,
    });
  }

  get suppression(): SuppressionSync {
    return this._suppression;
  }

  getPublicBaseUrl(): string {
    return this.publicBaseUrl;
  }

  hasConfiguredPublicBaseUrl(): boolean {
    return this.explicitPublicBaseUrl;
  }

  setPublicBaseUrl(url: string): void {
    const clean = url.trim().replace(/\/+$/, "");
    if (!clean) return;
    if (/^https:\/\//i.test(clean)) {
      this.publicBaseUrl = clean;
    } else {
      this.localBaseUrl = clean;
    }
  }

  evaluateGate(
    mode: ComplianceMode,
    opts?: {
      hasRecordedConsent?: boolean;
      hasHitlApproval?: boolean;
      recipientCountry?: string;
      recipientIsMinor?: boolean;
      officialApiApproved?: boolean;
      allowAmberInProd?: boolean;
    },
  ): ComplianceGateDecision {
    return evaluateComplianceGate({
      mode,
      env: this.runtimeEnv,
      hasRecordedConsent: opts?.hasRecordedConsent,
      hasHitlApproval: opts?.hasHitlApproval,
      recipientCountry: opts?.recipientCountry,
      recipientIsMinor: opts?.recipientIsMinor,
      officialApiApproved: opts?.officialApiApproved,
      allowAmberInProd: opts?.allowAmberInProd,
    });
  }

  getAllGates(): Record<ComplianceMode, ComplianceGateDecision> {
    const out = {} as Record<ComplianceMode, ComplianceGateDecision>;
    for (const mode of ALL_COMPLIANCE_MODES) {
      out[mode] = evaluateComplianceGate({
        mode,
        env: this.runtimeEnv,
        hasRecordedConsent: true,
        hasHitlApproval: mode === "us_b2b_commercial_email" || mode === "creator_sponsored_outreach",
        officialApiApproved: true,
      });
    }
    return out;
  }

  getAimd(provider: string): AimdController {
    const key = provider.trim().toLowerCase() || "default";
    let controller = this.aimdByProvider.get(key);
    if (!controller) {
      controller = new AimdController({
        clock: this.clock,
        config: DEFAULT_AIMD_CONFIG,
      });
      this.aimdByProvider.set(key, controller);
    }
    return controller;
  }

  getBreaker(scope: string): MultiSignalCircuitBreaker {
    const key = scope.trim().toLowerCase() || "global";
    let breaker = this.breakers.get(key);
    if (!breaker) {
      breaker = new MultiSignalCircuitBreaker({
        clock: this.clock,
        scopeKey: key,
      });
      this.breakers.set(key, breaker);
    }
    return breaker;
  }

  resetBreaker(scope: string): BreakerSnapshot {
    return this.getBreaker(scope).reset();
  }

  checkRateBudget(opts: {
    provider: string;
    accountId?: string;
    campaignId?: string;
    recipientKey?: string;
    recipientEmail?: string;
    mode?: "draft" | "send";
    skipRecipientSpacing?: boolean;
    platformLimit?: number;
    platformWindowMs?: number;
    accountLimit?: number;
    accountWindowMs?: number;
  }): GcraDecision {
    const isSelfTestAllowlisted =
      Boolean(opts.recipientEmail) &&
      this.env.LIVE_TEST_CONFIRM_LIVE_SEND === "ALLOWLIST_ONLY" &&
      checkLiveSendAllowlist("email", opts.recipientEmail, this.env).allowed;
    const includeRecipient =
      Boolean(opts.recipientKey) &&
      opts.mode !== "draft" &&
      !opts.skipRecipientSpacing &&
      !isSelfTestAllowlisted;
    const specs = buildHierarchySpecs({
      org: { key: "marketing", limit: 1200, windowMs: 60_000, burst: 60 },
      platform: {
        key: opts.provider,
        limit: opts.platformLimit ?? 180,
        windowMs: opts.platformWindowMs ?? 60_000,
        burst: 15,
      },
      ...(opts.accountId
        ? {
            account: {
              key: opts.accountId,
              limit: opts.accountLimit ?? 40,
              windowMs: opts.accountWindowMs ?? 60_000,
              burst: 5,
            },
          }
        : {}),
      ...(opts.campaignId
        ? {
            campaign: {
              key: opts.campaignId,
              limit: 300,
              windowMs: 60_000,
              burst: 20,
            },
          }
        : {}),
      ...(includeRecipient && opts.recipientKey
        ? {
            recipient: {
              key: opts.recipientKey,
              limit: 2,
              windowMs: 86_400_000,
              burst: 1,
            },
          }
        : {}),
    });
    return this.limiter.tryReserve(specs);
  }

  checkRouteRateLimit(routeKey: string, limit: number, windowMs: number, burst = 4): GcraDecision {
    return this.limiter.tryReserve([
      {
        level: "platform",
        key: `route:${routeKey}`,
        limit,
        windowMs,
        burst,
      },
    ]);
  }

  acquireDispatch(provider: string) {
    const breaker = this.getBreaker(provider);
    const check = breaker.canDispatch();
    return {
      ...check,
      recordHttpOutcome: (outcome: Omit<HttpOutcome, "probeGrant">) =>
        this.recordHttpOutcome(provider, { ...outcome, probeGrant: check.probeGrant }),
      [Symbol.dispose]: () => {
        if (check.probeGrant !== undefined) breaker.releaseProbe(check.probeGrant);
      },
    };
  }

  recordHttpOutcome(
    provider: string,
    outcome: HttpOutcome,
  ): { aimd: AimdSnapshot; breaker: BreakerSnapshot } {
    const aimd = this.getAimd(provider).record({
      ok: outcome.ok,
      status: outcome.status,
      latencyMs: outcome.latencyMs,
      retryAfterHeader: outcome.retryAfterHeader,
      rateLimitRemaining: outcome.rateLimitRemaining,
      rateLimitLimit: outcome.rateLimitLimit,
    });
    const breaker = this.getBreaker(provider).recordDelivery(outcome);
    return { aimd, breaker };
  }

  /**
   * Tracks transient soft bounces / deferrals per contact hash within a rolling window.
   * Returns `shouldSuppress: true` only once the contact hits the threshold (default: 3 in 7d),
   * while returning exponential retry backoff (`retryAfterMs`) before suppression.
   */
  recordSoftBounce(
    contactHash: string,
    opts?: { threshold?: number; windowMs?: number },
  ): { count: number; shouldSuppress: boolean; retryAfterMs: number } {
    const key = contactHash.trim();
    const threshold = Math.max(1, opts?.threshold ?? 3);
    const windowMs = Math.max(60_000, opts?.windowMs ?? 7 * 86_400_000);
    const nowMs = this.clock.now();
    const cutoff = nowMs - windowMs;
    const history = (this.softBouncesByContact.get(key) ?? []).filter((ts) => ts >= cutoff);
    history.push(nowMs);
    this.softBouncesByContact.set(key, history);
    const count = history.length;
    const retryAfterMs = Math.min(86_400_000, 15 * 60_000 * Math.pow(2, Math.max(0, count - 1)));
    return {
      count,
      shouldSuppress: count >= threshold,
      retryAfterMs,
    };
  }

  /**
   * Records a social platform spam report on the platform circuit breaker (`social:<platform>`).
   * Trips the breaker when spam complaint rate exceeds ceiling or when severe spam report occurs.
   */
  recordSocialSpamReport(
    platform: string,
    opts?: { tripThreshold?: number },
  ): BreakerSnapshot {
    const scopeKey = `social:${platform.trim().toLowerCase()}`;
    const breaker = this.getBreaker(scopeKey);
    const snap = breaker.recordDelivery({
      ok: false,
      status: 403,
      spamComplaint: true,
      stopped: true,
    });
    const threshold = opts?.tripThreshold ?? 1;
    if (snap.state !== "open" && snap.window.spamComplaints >= threshold) {
      return breaker.recordSafetySignal({
        kind: "manual_kill",
        active: true,
        reason: `social_spam_report:${platform.trim().toLowerCase()}`,
      });
    }
    return snap;
  }

  lintCopy(input: CopyLintInput): CopyLintResult {
    return lintComplianceCopy(input);
  }

  checkTemplateEntropy(scopeKey: string, text: string): EntropyCheckResult {
    const hash = simHash64(text);
    const hashHex = hash.toString(16).padStart(16, "0");
    if (hasUnrenderedTemplateTokens(text)) {
      return {
        ok: false,
        hashHex,
        nearDuplicateCount: 0,
        reason: "unrendered_template_variable",
      };
    }
    const nowMs = this.clock.now();
    const cutoff = nowMs - ENTROPY_WINDOW_MS;
    const entries = (this.entropyHistory.get(scopeKey) ?? []).filter((e) => e.atMs >= cutoff);
    let nearDuplicateCount = 0;
    for (const entry of entries) {
      let existingHash: bigint;
      try {
        existingHash = BigInt(`0x${entry.hashHex}`);
      } catch {
        continue;
      }
      if (hammingDistance64(existingHash, hash) <= ENTROPY_MAX_HAMMING) {
        nearDuplicateCount += 1;
      }
    }
    if (nearDuplicateCount >= ENTROPY_MAX_NEAR_DUPLICATES) {
      this.entropyHistory.set(scopeKey, entries);
      return {
        ok: false,
        hashHex,
        nearDuplicateCount,
        reason: "near_duplicate_entropy_limit",
      };
    }
    entries.push({ hashHex, atMs: nowMs });
    if (entries.length > ENTROPY_MAX_ENTRIES_PER_SCOPE) {
      entries.splice(0, entries.length - ENTROPY_MAX_ENTRIES_PER_SCOPE);
    }
    this.entropyHistory.set(scopeKey, entries);
    return {
      ok: true,
      hashHex,
      nearDuplicateCount,
    };
  }

  signUnsubscribeToken(contactKey: string, channel: string, brand?: string): string {
    const trimmedBrand = brand?.trim();
    const payload: UnsubscribeTokenPayload = {
      contactKey: contactKey.trim(),
      channel: channel.trim().toLowerCase() || "email",
      issuedAtMs: this.clock.now(),
      ...(trimmedBrand ? { brand: trimmedBrand.slice(0, 64) } : {}),
    };
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = createHmac("sha256", this.signingSecret).update(encoded).digest("base64url");
    return `${encoded}.${sig}`;
  }

  verifyUnsubscribeToken(
    token: string,
  ): { ok: true; payload: UnsubscribeTokenPayload } | { ok: false; reason: string } {
    const trimmed = token.trim();
    const dot = trimmed.indexOf(".");
    if (dot <= 0 || dot >= trimmed.length - 1) {
      return { ok: false, reason: "malformed_unsubscribe_token" };
    }
    const encoded = trimmed.slice(0, dot);
    const sig = trimmed.slice(dot + 1);
    const expected = createHmac("sha256", this.signingSecret).update(encoded).digest("base64url");
    const sigBuf = Buffer.from(sig, "utf8");
    const expBuf = Buffer.from(expected, "utf8");
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      return { ok: false, reason: "invalid_unsubscribe_signature" };
    }
    try {
      const parsed = JSON.parse(
        Buffer.from(encoded, "base64url").toString("utf8"),
      ) as Partial<UnsubscribeTokenPayload>;
      if (
        typeof parsed.contactKey !== "string" ||
        !parsed.contactKey.trim() ||
        typeof parsed.channel !== "string" ||
        typeof parsed.issuedAtMs !== "number" ||
        !Number.isFinite(parsed.issuedAtMs)
      ) {
        return { ok: false, reason: "invalid_unsubscribe_payload" };
      }
      if (this.clock.now() - parsed.issuedAtMs > DEFAULT_UNSUBSCRIBE_TTL_MS) {
        return { ok: false, reason: "expired_unsubscribe_token" };
      }
      const brand =
        typeof parsed.brand === "string" && parsed.brand.trim().length > 0
          ? parsed.brand.trim().slice(0, 64)
          : undefined;
      return {
        ok: true,
        payload: {
          contactKey: parsed.contactKey.trim(),
          channel: parsed.channel.trim().toLowerCase() || "email",
          issuedAtMs: parsed.issuedAtMs,
          ...(brand ? { brand } : {}),
        },
      };
    } catch {
      return { ok: false, reason: "unparseable_unsubscribe_payload" };
    }
  }

  buildCanSpamEmailEnvelope(
    contactKey: string,
    channel = "email",
    opts?: { readonly appId?: string; readonly brandName?: string },
  ): {
    headers: Record<string, string>;
    unsubscribeUrl: string;
    footerText: string;
  } {
    const spec = resolveBrandFooterSpec(opts?.brandName, opts?.appId);
    const token = this.signUnsubscribeToken(contactKey, channel, spec.label);
    const unsubscribeUrl = `${this.publicBaseUrl}/api/unsubscribe?token=${encodeURIComponent(token)}`;
    const headers: Record<string, string> = {
      "List-Unsubscribe": `<${unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    };
    const footerText = [
      "---",
      spec.sentByLine,
      this.postalAddress,
      `Reply STOP at any time or unsubscribe: ${unsubscribeUrl}`,
    ].join("\n");
    return { headers, unsubscribeUrl, footerText };
  }

  buildGmailLocalCanSpamFooter(
    contactKey: string,
    opts?: { readonly appId?: string; readonly brandName?: string },
  ): string {
    const spec = resolveBrandFooterSpec(opts?.brandName, opts?.appId);
    const token = this.signUnsubscribeToken(contactKey, "gmail_local", spec.label);
    const base = this.explicitPublicBaseUrl
      ? this.publicBaseUrl
      : (this.localBaseUrl ?? this.publicBaseUrl);
    const unsubscribeUrl = `${base}/api/unsubscribe?token=${encodeURIComponent(token)}`;
    return [
      "---",
      spec.sentByLine,
      this.postalAddress,
      `Reply STOP at any time or unsubscribe: ${unsubscribeUrl}`,
    ].join("\n");
  }

  isContactSuppressedValue(input: {
    readonly kind: "email" | "phone" | "handle";
    readonly value: string;
    readonly scope?: SuppressionScope;
  }): { readonly suppressed: boolean; readonly isMinor: boolean; readonly reason?: string } {
    const check = this._suppression.check(input);
    if (check.suppressed && !check.failClosed) {
      return {
        suppressed: true,
        isMinor: check.record?.isMinor === true,
        reason: check.record?.reason,
      };
    }
    const rawHash = keyedContactHash(input.kind, input.value, this.env);
    if (rawHash) {
      const bareRaw = rawHash.replace(/^v\d+s?:/, "");
      const candidateHashes = new Set<string>([
        rawHash,
        bareRaw,
        ...this.hashKeys.map((k) => `${k.version}:${bareRaw}`),
      ]);
      const records = this._suppression.exportDelta(0);
      const matched = records.find(
        (r) =>
          (candidateHashes.has(r.hash) || r.hash.endsWith(`:${bareRaw}`)) &&
          (r.isMinor ||
            r.scope === "global" ||
            input.scope === undefined ||
            r.scope === input.scope),
      );
      if (matched) {
        return {
          suppressed: true,
          isMinor: matched.isMinor,
          reason: matched.reason,
        };
      }
    }
    return { suppressed: false, isMinor: false };
  }

  removeSuppression(contactHash: string): { removed: boolean; refusedMinor: boolean } {
    const normalized = contactHash.trim();
    if (!normalized) return { removed: false, refusedMinor: false };
    const bare = normalized.replace(/^v\d+s?:/, "");
    const candidateHashes = new Set<string>([
      normalized,
      bare,
      ...this.hashKeys.map((k) => `${k.version}:${bare}`),
    ]);
    const existing = this._suppression.exportDelta(0);
    const matching = existing.filter((r) => candidateHashes.has(r.hash));
    if (matching.length === 0) {
      return { removed: false, refusedMinor: false };
    }
    if (matching.some((r) => r.isMinor)) {
      return { removed: false, refusedMinor: true };
    }
    const remaining = existing.filter((r) => !candidateHashes.has(r.hash));
    this._suppression = new SuppressionSync({
      clock: this.clock,
      keys: this.hashKeys,
      initial: remaining,
    });
    return { removed: true, refusedMinor: false };
  }

  async hydrateFromStore(
    store: Pick<MarketingStore, "getRuntimeState" | "listContactSuppressions">,
  ): Promise<{
    breakersRestored: number;
    aimdRestored: number;
    suppressionsRestored: number;
    gcraRestored: number;
    entropyRestored: number;
  }> {
    let breakersRestored = 0;
    const savedBreakers = await store
      .getRuntimeState<Record<string, BreakerSnapshot>>("compliance:breakers")
      .catch(() => null);
    if (savedBreakers && typeof savedBreakers === "object") {
      for (const [scope, snap] of Object.entries(savedBreakers)) {
        if (!snap || typeof snap !== "object" || typeof snap.scopeKey !== "string") continue;
        const key = scope.trim().toLowerCase() || snap.scopeKey.trim().toLowerCase();
        if (!key) continue;
        this.breakers.set(
          key,
          new MultiSignalCircuitBreaker({
            clock: this.clock,
            scopeKey: key,
            initial: snap,
          }),
        );
        breakersRestored += 1;
      }
    }

    let aimdRestored = 0;
    const savedAimd = await store
      .getRuntimeState<Record<string, Partial<AimdSnapshot>>>("compliance:aimd")
      .catch(() => null);
    if (savedAimd && typeof savedAimd === "object") {
      for (const [scope, snap] of Object.entries(savedAimd)) {
        if (!snap || typeof snap !== "object") continue;
        const key = scope.trim().toLowerCase();
        if (!key) continue;
        this.aimdByProvider.set(
          key,
          new AimdController({
            clock: this.clock,
            config: DEFAULT_AIMD_CONFIG,
            initial: snap,
          }),
        );
        aimdRestored += 1;
      }
    }

    let gcraRestored = 0;
    const savedGcra = await store
      .getRuntimeState<GcraSnapshot>("compliance:gcra")
      .catch(() => null);
    if (savedGcra && typeof savedGcra === "object") {
      const maxFutureTat = this.clock.now() + 86_400_000;
      const filteredGcra: Record<string, number> = {};
      for (const [key, tatMs] of Object.entries(savedGcra)) {
        if (key.startsWith("platform:route:")) continue;
        if (typeof tatMs === "number" && Number.isFinite(tatMs) && tatMs <= maxFutureTat) {
          filteredGcra[key] = tatMs;
        }
      }
      this.limiter.restore(filteredGcra);
      gcraRestored = Object.keys(filteredGcra).length;
    }

    let entropyRestored = 0;
    const savedEntropy = await store
      .getRuntimeState<Record<string, PersistedEntropyEntry[]>>("compliance:entropy")
      .catch(() => null);
    if (savedEntropy && typeof savedEntropy === "object") {
      const cutoff = this.clock.now() - ENTROPY_WINDOW_MS;
      for (const [scope, list] of Object.entries(savedEntropy)) {
        if (!Array.isArray(list)) continue;
        const valid = list
          .filter(
            (e): e is PersistedEntropyEntry =>
              Boolean(e) &&
              typeof e.hashHex === "string" &&
              /^[0-9a-f]{1,16}$/i.test(e.hashHex) &&
              typeof e.atMs === "number" &&
              Number.isFinite(e.atMs) &&
              e.atMs >= cutoff,
          )
          .slice(-ENTROPY_MAX_ENTRIES_PER_SCOPE);
        if (valid.length > 0) {
          this.entropyHistory.set(scope, valid);
          entropyRestored += valid.length;
        }
      }
    }

    const pageSize = 500;
    let offset = 0;
    const allRecords: SuppressionRecord[] = [];
    while (true) {
      const page = await store.listContactSuppressions(pageSize, offset).catch(() => []);
      if (page.length === 0) break;
      for (const s of page) {
        const kind: SuppressionRecord["kind"] =
          s.sourceChannel.includes("sms") || s.sourceChannel.includes("phone")
            ? "phone"
            : s.sourceChannel.includes("email") || s.sourceChannel.includes("gmail")
              ? "email"
              : "handle";
        const recordedAtMs = Date.parse(s.suppressedAt) || this.clock.now();
        const baseRecord: SuppressionRecord = {
          hash: s.contactHash,
          kind,
          scope: "global",
          reason: s.reason,
          source: s.sourceChannel,
          isMinor: s.isMinor,
          recordedAtMs,
        };
        allRecords.push(baseRecord);
        if (!s.contactHash.includes(":")) {
          allRecords.push({
            ...baseRecord,
            hash: `v1:${s.contactHash}`,
          });
        }
      }
      if (page.length < pageSize) break;
      offset += page.length;
    }
    const suppressionsRestored = this._suppression.mergeDelta(allRecords);
    return { breakersRestored, aimdRestored, suppressionsRestored, gcraRestored, entropyRestored };
  }

  getEntropySnapshot(): Record<string, PersistedEntropyEntry[]> {
    const cutoff = this.clock.now() - ENTROPY_WINDOW_MS;
    const out: Record<string, PersistedEntropyEntry[]> = {};
    for (const [scope, list] of this.entropyHistory.entries()) {
      const valid = list.filter((e) => e.atMs >= cutoff).slice(-ENTROPY_MAX_ENTRIES_PER_SCOPE);
      if (valid.length > 0) {
        out[scope] = valid;
      }
    }
    return out;
  }

  async persistBreakers(store: Pick<MarketingStore, "setRuntimeState">): Promise<void> {
    await store.setRuntimeState("compliance:breakers", this.getBreakerSnapshots());
  }

  async persistState(store: Pick<MarketingStore, "setRuntimeState">): Promise<void> {
    this.limiter.prune(ENTROPY_WINDOW_MS);
    const gcraSnap: Record<string, number> = {};
    for (const [key, tatMs] of Object.entries(this.limiter.snapshot())) {
      if (key.startsWith("platform:route:")) continue;
      gcraSnap[key] = tatMs;
    }
    await Promise.all([
      store.setRuntimeState("compliance:breakers", this.getBreakerSnapshots()),
      store.setRuntimeState("compliance:aimd", this.getAimdSnapshots()),
      store.setRuntimeState("compliance:gcra", gcraSnap),
      store.setRuntimeState("compliance:entropy", this.getEntropySnapshot()),
    ]);
  }

  getBreakerSnapshots(): Record<string, BreakerSnapshot> {
    const out: Record<string, BreakerSnapshot> = {};
    for (const [k, b] of this.breakers.entries()) {
      out[k] = b.snapshot();
    }
    return out;
  }

  getAimdSnapshots(): Record<string, AimdSnapshot> {
    const out: Record<string, AimdSnapshot> = {};
    for (const [k, a] of this.aimdByProvider.entries()) {
      out[k] = a.snapshot();
    }
    return out;
  }

  getComplianceSnapshot(auditRecent: OperatorAuditEntry[] = []): ComplianceStatusSnapshot {
    const mockBaseUrl = resolveMockBaseUrl(this.env);
    return {
      env: this.runtimeEnv,
      liveBillingEnabled: this.env.MARKETING_LIVE_BILLING === "1",
      mockModeActive: mockBaseUrl !== null,
      mockBaseUrl,
      gates: this.getAllGates(),
      breakers: this.getBreakerSnapshots(),
      aimd: this.getAimdSnapshots(),
      auditRecent,
    };
  }
}
