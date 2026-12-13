import { RealClock, type Clock } from "../../../../packages/core/src/clock.ts";
import { canAuthorizeSpend } from "../../../../packages/core/src/generated/marketingPolicy.ts";
import {
  MarketingComplianceRuntime,
  resolveMockBaseUrl,
} from "../compliance-runtime.ts";
import type { FetchFn } from "../types.ts";
import type { SpendAuthInput } from "./paid.ts";

export type AdPlatform = "meta_ads" | "google_ads" | "tiktok_ads" | "reddit_ads" | "x_ads";

export function normalizeAdPlatform(raw: string): AdPlatform | null {
  const s = raw.trim().toLowerCase();
  if (s === "meta" || s === "meta_ads") return "meta_ads";
  if (s === "google" || s === "google_ads") return "google_ads";
  if (s === "tiktok" || s === "tiktok_ads") return "tiktok_ads";
  if (s === "reddit" || s === "reddit_ads") return "reddit_ads";
  if (s === "x" || s === "x_ads") return "x_ads";
  return null;
}

export interface AdCampaignLaunchInput {
  readonly platform: AdPlatform;
  readonly campaignName: string;
  readonly city: string;
  readonly objective: string;
  readonly dailyBudgetCents: number;
  readonly destinationUrl: string;
  readonly adCopy: string;
  readonly accountId?: string;
  readonly specialAdCategories?: readonly string[];
  readonly campaignBudgetResourceName?: string;
  readonly idempotencyKey: string;
  readonly spend: SpendAuthInput;
}

export interface AdConversionEventInput {
  readonly platform: AdPlatform;
  readonly eventName: string;
  readonly valueCents: number;
  readonly eventId: string;
  readonly contactHash?: string;
  readonly accountId?: string;
  readonly pixelId?: string;
  readonly actionSource?: string;
  readonly eventTimeSec?: number;
  readonly gclid?: string;
  readonly fbclid?: string;
  readonly ttclid?: string;
  readonly hashedEmail?: string;
  readonly hashedPhone?: string;
  readonly eventSourceUrl?: string;
  readonly conversionAction?: string;
  readonly idempotencyKey?: string;
}

export interface AdAdapterReceipt {
  readonly ok: boolean;
  readonly platform: AdPlatform;
  readonly mode: "live" | "mock_http" | "dry_run" | "blocked_policy" | "rate_limited";
  readonly status: number;
  readonly externalRef: string | null;
  readonly reason: string;
  readonly data: Record<string, unknown> | null;
  readonly executedAt: string;
}

export interface AdAdapterRegistryOptions {
  readonly env?: Record<string, string | undefined>;
  readonly fetchFn?: FetchFn;
  readonly clock?: Clock;
  readonly compliance?: MarketingComplianceRuntime;
  readonly endpointOverrides?: Partial<Record<AdPlatform, string>>;
}

const DEFAULT_HTTP_TIMEOUT_MS = 12_000;

async function parseJsonSafe(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  if (!text) return {};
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

function isTikTokBusinessError(platform: AdPlatform, json: Record<string, unknown>): boolean {
  return platform === "tiktok_ads" && typeof json.code === "number" && json.code !== 0;
}

function tikTokErrorReason(json: Record<string, unknown>): string {
  return `tiktok_ads error code ${String(json.code)}${typeof json.message === "string" ? `: ${json.message}` : ""}`;
}

function isGoogleAdsPartialFailure(platform: AdPlatform, json: Record<string, unknown>): boolean {
  if (platform !== "google_ads") return false;
  const pfe = json.partialFailureError ?? json.partial_failure_error;
  if (pfe === null || pfe === undefined) return false;
  if (typeof pfe === "string") return pfe.trim().length > 0;
  if (Array.isArray(pfe)) return pfe.length > 0;
  if (typeof pfe !== "object") return Boolean(pfe);
  const obj = pfe as Record<string, unknown>;
  const entries = Object.entries(obj);
  if (entries.length === 0) return false;
  for (const [key, val] of entries) {
    if (val === undefined || val === null) continue;
    if (key === "code") {
      if (typeof val === "number") {
        if (val !== 0) return true;
        continue;
      }
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed.length > 0 && trimmed !== "0" && trimmed.toUpperCase() !== "OK") {
          return true;
        }
        continue;
      }
      return true;
    }
    if (key === "message") {
      if (typeof val === "string") {
        if (val.trim().length > 0) return true;
        continue;
      }
      return true;
    }
    if (key === "details") {
      if (Array.isArray(val)) {
        if (val.length > 0) return true;
        continue;
      }
      return true;
    }
    if (val !== "" && !(Array.isArray(val) && val.length === 0)) {
      return true;
    }
  }
  return false;
}

function googleAdsPartialFailureReason(json: Record<string, unknown>): string {
  const raw = json.partialFailureError ?? json.partial_failure_error;
  const obj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const hasCode =
    (typeof obj.code === "number" && Number.isFinite(obj.code)) ||
    (typeof obj.code === "string" && obj.code.trim().length > 0);
  const codePart = hasCode ? ` code ${String(obj.code).trim()}` : "";
  const msgPart =
    typeof obj.message === "string" && obj.message.trim().length > 0
      ? `: ${obj.message.trim()}`
      : Array.isArray(obj.details) && obj.details.length > 0
        ? `: ${obj.details.length} error detail(s)`
        : "";
  return `google_ads partialFailureError${codePart}${msgPart}`;
}

function formatGoogleAdsDateTime(epochSec: number): string {
  const iso = new Date(epochSec * 1000).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}+00:00`;
}

function formatMetaFbc(fbclid: string, eventTimeSec: number): string {
  const trimmed = fbclid.trim();
  if (trimmed.startsWith("fb.")) return trimmed;
  return `fb.1.${eventTimeSec * 1000}.${trimmed}`;
}

const DEFAULT_META_ADS_VERSION = "v22.0";
const DEFAULT_GOOGLE_ADS_VERSION = "v23";

export class AdAdapterRegistry {
  private readonly env: Record<string, string | undefined>;
  private readonly fetchFn: FetchFn;
  private readonly clock: Clock;
  private readonly compliance: MarketingComplianceRuntime;
  private readonly endpointOverrides: Partial<Record<AdPlatform, string>>;

  constructor(opts: AdAdapterRegistryOptions = {}) {
    this.env = opts.env ?? process.env;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.clock = opts.clock ?? new RealClock();
    this.compliance =
      opts.compliance ?? new MarketingComplianceRuntime({ env: this.env, clock: this.clock });
    this.endpointOverrides = opts.endpointOverrides ?? {};
  }

  private resolveEndpoints(
    platform: AdPlatform,
    accountId?: string,
    pixelId?: string,
  ): {
    campaignUrl: string;
    eventUrl: string;
    token: string | null;
    mockMode: boolean;
    accountId: string;
  } {
    const rawAccount =
      accountId?.trim() ||
      (platform === "google_ads"
        ? this.env.GOOGLE_ADS_CUSTOMER_ID?.trim().replace(/-/g, "")
        : platform === "meta_ads"
          ? this.env.META_ADS_ACCOUNT_ID?.trim()
          : undefined) ||
      "act_default";
    const acct = encodeURIComponent(rawAccount);
    const metaVersion = this.env.META_ADS_API_VERSION?.trim() || DEFAULT_META_ADS_VERSION;
    const googleVersion = this.env.GOOGLE_ADS_API_VERSION?.trim() || DEFAULT_GOOGLE_ADS_VERSION;
    const resolvedPixel = encodeURIComponent(
      pixelId?.trim() ||
        this.env.META_PIXEL_ID?.trim() ||
        rawAccount.replace(/^act_/, "") ||
        "pixel_default",
    );
    const override = this.endpointOverrides[platform];
    if (override) {
      return { campaignUrl: override, eventUrl: override, token: "mock-ad-token", mockMode: true, accountId: rawAccount };
    }
    const mockBase = resolveMockBaseUrl(this.env);
    if (mockBase) {
      if (platform === "meta_ads") {
        const metaAcct = acct.startsWith("act_") ? acct : `act_${acct}`;
        return {
          campaignUrl: `${mockBase}/ads/meta/${metaVersion}/${metaAcct}/campaigns`,
          eventUrl: `${mockBase}/ads/meta/${metaVersion}/${resolvedPixel}/events`,
          token: "mock-meta-token",
          mockMode: true,
          accountId: rawAccount,
        };
      }
      if (platform === "google_ads") {
        return {
          campaignUrl: `${mockBase}/ads/google/${googleVersion}/customers/${acct}/campaigns:mutate`,
          eventUrl: `${mockBase}/ads/google/${googleVersion}/customers/${acct}:uploadClickConversions`,
          token: "mock-google-token",
          mockMode: true,
          accountId: rawAccount,
        };
      }
      if (platform === "tiktok_ads") {
        return {
          campaignUrl: `${mockBase}/ads/tiktok/open_api/v1.3/campaign/create`,
          eventUrl: `${mockBase}/ads/tiktok/open_api/v1.3/event/track`,
          token: "mock-tiktok-token",
          mockMode: true,
          accountId: rawAccount,
        };
      }
      if (platform === "reddit_ads") {
        return {
          campaignUrl: `${mockBase}/ads/reddit/api/v3/ad_accounts/${acct}/campaigns`,
          eventUrl: `${mockBase}/ads/reddit/api/v3/ad_accounts/${acct}/conversions_events`,
          token: "mock-reddit-ads-token",
          mockMode: true,
          accountId: rawAccount,
        };
      }
      return {
        campaignUrl: `${mockBase}/ads/x/12/accounts/${acct}/campaigns`,
        eventUrl: `${mockBase}/ads/x/12/accounts/${acct}/measurement/conversions`,
        token: "mock-x-ads-token",
        mockMode: true,
        accountId: rawAccount,
      };
    }
    if (platform === "meta_ads") {
      const metaAcct = acct.startsWith("act_") ? acct : `act_${acct}`;
      return {
        campaignUrl: `https://graph.facebook.com/${metaVersion}/${metaAcct}/campaigns`,
        eventUrl: `https://graph.facebook.com/${metaVersion}/${resolvedPixel}/events`,
        token: this.env.META_ADS_ACCESS_TOKEN?.trim() || null,
        mockMode: false,
        accountId: rawAccount,
      };
    }
    if (platform === "google_ads") {
      return {
        campaignUrl: `https://googleads.googleapis.com/${googleVersion}/customers/${acct}/campaigns:mutate`,
        eventUrl: `https://googleads.googleapis.com/${googleVersion}/customers/${acct}:uploadClickConversions`,
        token: this.env.GOOGLE_ADS_ACCESS_TOKEN?.trim() || null,
        mockMode: false,
        accountId: rawAccount,
      };
    }
    if (platform === "tiktok_ads") {
      return {
        campaignUrl: "https://business-api.tiktok.com/open_api/v1.3/campaign/create/",
        eventUrl: "https://business-api.tiktok.com/open_api/v1.3/event/track/",
        token: this.env.TIKTOK_ADS_ACCESS_TOKEN?.trim() || null,
        mockMode: false,
        accountId: rawAccount,
      };
    }
    if (platform === "reddit_ads") {
      return {
        campaignUrl: `https://ads-api.reddit.com/api/v3/ad_accounts/${acct}/campaigns`,
        eventUrl: `https://ads-api.reddit.com/api/v3/ad_accounts/${acct}/conversions_events`,
        token: this.env.REDDIT_ADS_ACCESS_TOKEN?.trim() || null,
        mockMode: false,
        accountId: rawAccount,
      };
    }
    return {
      campaignUrl: `https://ads-api.x.com/12/accounts/${acct}/campaigns`,
      eventUrl: `https://ads-api.x.com/12/accounts/${acct}/measurement/conversions`,
      token: this.env.X_ADS_ACCESS_TOKEN?.trim() || null,
      mockMode: false,
      accountId: rawAccount,
    };
  }

  private googleAdsHeaders(): Record<string, string> {
    const loginCustomerId = this.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID?.trim().replace(/-/g, "");
    const devToken = this.env.GOOGLE_ADS_DEVELOPER_TOKEN?.trim();
    return {
      ...(loginCustomerId ? { "login-customer-id": loginCustomerId } : {}),
      ...(devToken ? { "developer-token": devToken } : {}),
    };
  }

  getStatus(): Array<{ platform: AdPlatform; configured: boolean; mockMode: boolean; campaignUrl: string }> {
    const platforms: AdPlatform[] = ["meta_ads", "google_ads", "tiktok_ads", "reddit_ads", "x_ads"];
    return platforms.map((platform) => {
      const resolved = this.resolveEndpoints(platform);
      const configured =
        resolved.mockMode ||
        (resolved.token !== null && this.env.MARKETING_LIVE_BILLING === "1");
      return { platform, configured, mockMode: resolved.mockMode, campaignUrl: resolved.campaignUrl };
    });
  }

  async launchCampaign(input: AdCampaignLaunchInput): Promise<AdAdapterReceipt> {
    const executedAt = new Date(this.clock.now()).toISOString();
    const gate = this.compliance.evaluateGate("paid_ads_api", { officialApiApproved: true });
    if (!gate.allowed) {
      return {
        ok: false,
        platform: input.platform,
        mode: "blocked_policy",
        status: 403,
        externalRef: null,
        reason: `${gate.code}: ${gate.reason}`,
        data: null,
        executedAt,
      };
    }

    const validDailyBudget =
      Number.isInteger(input.dailyBudgetCents) &&
      input.dailyBudgetCents > 0 &&
      input.dailyBudgetCents <= input.spend.amountCents;
    const spendOk =
      validDailyBudget &&
      canAuthorizeSpend(
        input.spend.tier,
        input.spend.amountCents,
        input.spend.perTaskCapCents,
        input.spend.dailySpentCents,
        input.spend.dailyCapCents,
        input.spend.monthlySpentCents,
        input.spend.monthlyCapCents,
        input.spend.billingArmed,
        input.spend.lockdown,
        input.spend.useSlopCash,
        input.spend.slopCashEnabled,
      );
    if (!spendOk) {
      return {
        ok: false,
        platform: input.platform,
        mode: "blocked_policy",
        status: 403,
        externalRef: null,
        reason: "spend_not_authorized_by_marketing_policy",
        data: null,
        executedAt,
      };
    }

    const resolved = this.resolveEndpoints(input.platform, input.accountId);
    const liveAllowed =
      resolved.mockMode || (resolved.token !== null && this.env.MARKETING_LIVE_BILLING === "1");
    if (!liveAllowed) {
      return {
        ok: true,
        platform: input.platform,
        mode: "dry_run",
        status: 200,
        externalRef: `dryrun:${input.platform}:${input.idempotencyKey}`,
        reason: `Dry-run ad launch for ${input.platform}.`,
        data: {
          campaignName: input.campaignName,
          dailyBudgetCents: input.dailyBudgetCents,
          city: input.city,
        },
        executedAt,
      };
    }

    const scopeKey = `ads:${input.platform}`;
    const breakerCheck = this.compliance.getBreaker(scopeKey).canDispatch();
    if (!breakerCheck.allowed) {
      return {
        ok: false,
        platform: input.platform,
        mode: "rate_limited",
        status: 503,
        externalRef: null,
        reason: `circuit_open:${breakerCheck.reason ?? "breaker_open"}`,
        data: null,
        executedAt,
      };
    }

    const gcra = this.compliance.checkRateBudget({
      provider: scopeKey,
      accountId: input.accountId,
    });
    if (!gcra.allowed) {
      return {
        ok: false,
        platform: input.platform,
        mode: "rate_limited",
        status: 429,
        externalRef: null,
        reason: "gcra_rate_limited",
        data: null,
        executedAt,
      };
    }

    const googleBudgetResource =
      input.campaignBudgetResourceName?.trim() ||
      this.env.GOOGLE_ADS_CAMPAIGN_BUDGET_RESOURCE?.trim() ||
      `customers/${resolved.accountId}/campaignBudgets/-1`;
    const body =
      input.platform === "meta_ads"
        ? {
            name: input.campaignName,
            objective: input.objective,
            daily_budget: input.dailyBudgetCents,
            status: "ACTIVE",
            special_ad_categories:
              input.specialAdCategories && input.specialAdCategories.length > 0
                ? [...input.specialAdCategories]
                : ["NONE"],
          }
        : input.platform === "google_ads"
          ? {
              operations: [
                {
                  create: {
                    name: input.campaignName,
                    status: "ENABLED",
                    advertisingChannelType: "SEARCH",
                    campaignBudget: googleBudgetResource,
                    manualCpc: {},
                    containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
                    ...(resolved.mockMode
                      ? {
                          city: input.city,
                          budgetMicros: input.dailyBudgetCents * 10_000,
                          destination_url: input.destinationUrl,
                        }
                      : {}),
                  },
                },
              ],
            }
          : input.platform === "tiktok_ads"
            ? {
                advertiser_id: resolved.accountId,
                campaign_name: input.campaignName,
                city: input.city,
                objective_type: input.objective,
                budget: Number((input.dailyBudgetCents / 100).toFixed(2)),
                destination_url: input.destinationUrl,
                landing_page_url: input.destinationUrl,
              }
            : input.platform === "reddit_ads"
              ? {
                  data: {
                    name: input.campaignName,
                    city: input.city,
                    objective: input.objective,
                    daily_budget_micro: input.dailyBudgetCents * 10_000,
                    daily_budget_cents: input.dailyBudgetCents,
                    destination_url: input.destinationUrl,
                    configured_status: "ACTIVE",
                  },
                }
              : {
                  name: input.campaignName,
                  city: input.city,
                  daily_budget_amount_local_micro: input.dailyBudgetCents * 10_000,
                  daily_budget_cents: input.dailyBudgetCents,
                  destination_url: input.destinationUrl,
                  entity_status: "ACTIVE",
                };

    const startMs = this.clock.now();
    try {
      const launchHeaders: Record<string, string> = {
        "content-type": "application/json",
        authorization: `Bearer ${resolved.token ?? ""}`,
        "idempotency-key": input.idempotencyKey,
        ...(input.platform === "tiktok_ads" ? { "Access-Token": resolved.token ?? "" } : {}),
        ...(input.platform === "google_ads" ? this.googleAdsHeaders() : {}),
      };
      const res = await this.fetchFn(resolved.campaignUrl, {
        method: "POST",
        headers: launchHeaders,
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      const json = await parseJsonSafe(res);
      const tiktokError = isTikTokBusinessError(input.platform, json);
      const googlePartialError = isGoogleAdsPartialFailure(input.platform, json);
      this.compliance.recordHttpOutcome(scopeKey, {
        ok: res.ok && !tiktokError && !googlePartialError,
        status: res.status,
        latencyMs: Math.max(0, this.clock.now() - startMs),
        retryAfterHeader: res.headers.get("retry-after"),
      });
      if (!res.ok) {
        return {
          ok: false,
          platform: input.platform,
          mode: res.status === 429 ? "rate_limited" : resolved.mockMode ? "mock_http" : "live",
          status: res.status,
          externalRef: null,
          reason: `${input.platform} HTTP ${res.status}`,
          data: json,
          executedAt,
        };
      }
      if (tiktokError || googlePartialError) {
        return {
          ok: false,
          platform: input.platform,
          mode: resolved.mockMode ? "mock_http" : "live",
          status: res.status,
          externalRef: null,
          reason: tiktokError ? tikTokErrorReason(json) : googleAdsPartialFailureReason(json),
          data: json,
          executedAt,
        };
      }
      const dataObj =
        json.data && typeof json.data === "object"
          ? (json.data as Record<string, unknown>)
          : json;
      const firstResult =
        Array.isArray(json.results) && json.results[0] && typeof json.results[0] === "object"
          ? (json.results[0] as Record<string, unknown>)
          : null;
      const ref =
        typeof dataObj.campaign_id === "string"
          ? dataObj.campaign_id
          : typeof dataObj.id === "string"
            ? dataObj.id
            : typeof firstResult?.resourceName === "string"
              ? firstResult.resourceName
              : typeof json.id === "string"
                ? json.id
                : `${input.platform}:${input.idempotencyKey}`;
      return {
        ok: true,
        platform: input.platform,
        mode: resolved.mockMode ? "mock_http" : "live",
        status: res.status,
        externalRef: ref,
        reason: `Launched ${input.platform} campaign via ${resolved.mockMode ? "mock HTTP" : "live API"}.`,
        data: json,
        executedAt,
      };
    } catch (err) {
      this.compliance.recordHttpOutcome(scopeKey, {
        ok: false,
        status: 503,
        latencyMs: Math.max(0, this.clock.now() - startMs),
      });
      return {
        ok: false,
        platform: input.platform,
        mode: resolved.mockMode ? "mock_http" : "live",
        status: 503,
        externalRef: null,
        reason: err instanceof Error ? err.message : String(err),
        data: null,
        executedAt,
      };
    }
  }

  private inspectConversionContactSuppression(input: AdConversionEventInput): {
    readonly suppressed: boolean;
    readonly isMinor: boolean;
    readonly reason?: string;
  } {
    const rawCandidates: Array<{
      readonly value: string;
      readonly kinds: readonly ("email" | "phone" | "handle")[];
    }> = [];
    if (input.contactHash?.trim()) {
      rawCandidates.push({
        value: input.contactHash.trim(),
        kinds: ["email", "phone", "handle"],
      });
    }
    if (input.hashedEmail?.trim()) {
      rawCandidates.push({
        value: input.hashedEmail.trim(),
        kinds: ["email"],
      });
    }
    if (input.hashedPhone?.trim()) {
      rawCandidates.push({
        value: input.hashedPhone.trim(),
        kinds: ["phone"],
      });
    }
    if (rawCandidates.length === 0) {
      return { suppressed: false, isMinor: false };
    }

    let matchedReason: string | undefined;
    let matchedSuppressed = false;

    for (const candidate of rawCandidates) {
      for (const kind of candidate.kinds) {
        const direct = this.compliance.isContactSuppressedValue({
          kind,
          value: candidate.value,
          scope: "marketing",
        });
        if (direct.suppressed) {
          if (direct.isMinor) {
            return { suppressed: true, isMinor: true, reason: direct.reason };
          }
          matchedSuppressed = true;
          matchedReason ??= direct.reason;
        }
      }
    }

    const candidateDigests = new Set<string>();
    const candidateBareDigests = new Set<string>();
    for (const candidate of rawCandidates) {
      const lowered = candidate.value.toLowerCase();
      candidateDigests.add(lowered);
      const bare = lowered.replace(/^v\d+s?:/, "");
      if (bare) {
        candidateBareDigests.add(bare);
      }
    }

    const records = this.compliance.suppression.exportDelta(0);
    for (const rec of records) {
      if (!rec.isMinor && rec.scope !== "global" && rec.scope !== "marketing") {
        continue;
      }
      const recHash = rec.hash.trim().toLowerCase();
      const recBare = recHash.replace(/^v\d+s?:/, "");
      if (candidateDigests.has(recHash) || (recBare.length > 0 && candidateBareDigests.has(recBare))) {
        if (rec.isMinor) {
          return { suppressed: true, isMinor: true, reason: rec.reason };
        }
        matchedSuppressed = true;
        matchedReason ??= rec.reason;
      }
    }

    return matchedSuppressed
      ? { suppressed: true, isMinor: false, reason: matchedReason }
      : { suppressed: false, isMinor: false };
  }

  async sendConversionEvent(input: AdConversionEventInput): Promise<AdAdapterReceipt> {
    const executedAt = new Date(this.clock.now()).toISOString();
    const contactSuppression = this.inspectConversionContactSuppression(input);
    const gate = this.compliance.evaluateGate("paid_ads_api", {
      officialApiApproved: true,
      ...(contactSuppression.isMinor ? { recipientIsMinor: true } : {}),
    });
    if (!gate.allowed) {
      return {
        ok: false,
        platform: input.platform,
        mode: "blocked_policy",
        status: 403,
        externalRef: null,
        reason: `${gate.code}: ${gate.reason}`,
        data: null,
        executedAt,
      };
    }
    if (contactSuppression.suppressed) {
      return {
        ok: false,
        platform: input.platform,
        mode: "blocked_policy",
        status: 403,
        externalRef: null,
        reason: `contact_suppressed: ${contactSuppression.reason ?? "suppressed_contact"}`,
        data: null,
        executedAt,
      };
    }

    const resolved = this.resolveEndpoints(input.platform, input.accountId, input.pixelId);
    const liveAllowed =
      resolved.mockMode || (resolved.token !== null && this.env.MARKETING_LIVE_BILLING === "1");
    if (!liveAllowed) {
      return {
        ok: true,
        platform: input.platform,
        mode: "dry_run",
        status: 200,
        externalRef: `dryrun:capi:${input.eventId}`,
        reason: `Dry-run conversion event for ${input.platform}.`,
        data: { eventName: input.eventName, valueCents: input.valueCents },
        executedAt,
      };
    }

    const scopeKey = `ads:${input.platform}`;
    const breakerCheck = this.compliance.getBreaker(scopeKey).canDispatch();
    if (!breakerCheck.allowed) {
      return {
        ok: false,
        platform: input.platform,
        mode: "rate_limited",
        status: 503,
        externalRef: null,
        reason: `circuit_open:${breakerCheck.reason ?? "breaker_open"}`,
        data: null,
        executedAt,
      };
    }
    const gcra = this.compliance.checkRateBudget({
      provider: scopeKey,
      accountId: input.accountId,
    });
    if (!gcra.allowed) {
      return {
        ok: false,
        platform: input.platform,
        mode: "rate_limited",
        status: 429,
        externalRef: null,
        reason: "gcra_rate_limited",
        data: null,
        executedAt,
      };
    }

    const acct = encodeURIComponent(resolved.accountId);
    const eventTimeSec =
      typeof input.eventTimeSec === "number" && Number.isFinite(input.eventTimeSec)
        ? Math.floor(input.eventTimeSec)
        : Math.floor(this.clock.now() / 1000);
    const eventIso = new Date(eventTimeSec * 1000).toISOString();
    const googleConversionDateTime = formatGoogleAdsDateTime(eventTimeSec);
    const googleIdentifiers: Array<Record<string, string>> = [];
    if (input.hashedEmail ?? input.contactHash) {
      googleIdentifiers.push({ hashedEmail: (input.hashedEmail ?? input.contactHash)! });
    }
    if (input.hashedPhone) {
      googleIdentifiers.push({ hashedPhoneNumber: input.hashedPhone });
    }
    const xIdentifiers: Array<Record<string, string>> = [];
    if (input.hashedEmail ?? input.contactHash) {
      xIdentifiers.push({ hashed_email: (input.hashedEmail ?? input.contactHash)! });
    }
    if (input.hashedPhone) {
      xIdentifiers.push({ hashed_phone_number: input.hashedPhone });
    }
    const payload =
      input.platform === "meta_ads"
        ? {
            data: [
              {
                event_name: input.eventName,
                event_id: input.eventId,
                event_time: eventTimeSec,
                action_source: input.actionSource?.trim() || "website",
                ...(input.eventSourceUrl ? { event_source_url: input.eventSourceUrl } : {}),
                custom_data: { value: Number((input.valueCents / 100).toFixed(2)), currency: "USD" },
                user_data: {
                  ...(input.contactHash ? { external_id: input.contactHash } : {}),
                  ...(input.hashedEmail ? { em: [input.hashedEmail] } : {}),
                  ...(input.hashedPhone ? { ph: [input.hashedPhone] } : {}),
                  ...(input.fbclid ? { fbc: formatMetaFbc(input.fbclid, eventTimeSec) } : {}),
                },
              },
            ],
          }
        : input.platform === "google_ads"
          ? {
              conversions: [
                {
                  conversionAction:
                    input.conversionAction ??
                    (this.env.GOOGLE_ADS_CONVERSION_ACTION_ID?.trim()
                      ? `customers/${acct}/conversionActions/${encodeURIComponent(this.env.GOOGLE_ADS_CONVERSION_ACTION_ID.trim())}`
                      : `customers/${acct}/conversionActions/${encodeURIComponent(input.eventName)}`),
                  conversionDateTime: googleConversionDateTime,
                  conversionValue: Number((input.valueCents / 100).toFixed(2)),
                  currencyCode: "USD",
                  orderId: input.eventId,
                  ...(input.gclid ? { gclid: input.gclid } : {}),
                  ...(googleIdentifiers.length > 0 ? { userIdentifiers: googleIdentifiers } : {}),
                },
              ],
              partialFailure: true,
            }
          : input.platform === "reddit_ads"
            ? {
                events: [
                  {
                    event_at: eventIso,
                    event_type: { tracking_type: input.eventName },
                    ...(input.eventSourceUrl ? { event_source_url: input.eventSourceUrl } : {}),
                    event_metadata: {
                      conversion_id: input.eventId,
                      value_decimal: Number((input.valueCents / 100).toFixed(2)),
                      currency: "USD",
                    },
                    ...(input.hashedEmail || input.contactHash || input.hashedPhone
                      ? {
                          user: {
                            ...(input.hashedEmail || input.contactHash
                              ? { email: input.hashedEmail ?? input.contactHash }
                              : {}),
                            ...(input.hashedPhone ? { phone_number: input.hashedPhone } : {}),
                            ...(input.contactHash ? { external_id: input.contactHash } : {}),
                          },
                        }
                      : {}),
                  },
                ],
              }
            : input.platform === "x_ads"
              ? {
                  conversions: [
                    {
                      conversion_time: eventIso,
                      event_id: input.eventId,
                      conversion_id: input.conversionAction ?? input.eventName,
                      event_name: input.eventName,
                      value: String((input.valueCents / 100).toFixed(2)),
                      currency: "USD",
                      ...(input.eventSourceUrl ? { event_source_url: input.eventSourceUrl } : {}),
                      ...(xIdentifiers.length > 0 ? { identifiers: xIdentifiers } : {}),
                    },
                  ],
                }
              : {
                  event: input.eventName,
                  event_id: input.eventId,
                  timestamp: eventIso,
                  value: Number((input.valueCents / 100).toFixed(2)),
                  currency: "USD",
                  context: {
                    ...(input.ttclid ? { ad: { callback: input.ttclid } } : {}),
                    ...(input.eventSourceUrl ? { page: { url: input.eventSourceUrl } } : {}),
                    user: {
                      ...(input.contactHash ? { external_id: input.contactHash } : {}),
                      ...(input.hashedEmail ? { email: input.hashedEmail } : {}),
                      ...(input.hashedPhone ? { phone_number: input.hashedPhone } : {}),
                    },
                  },
                };
    const eventHeaders: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${resolved.token ?? ""}`,
      ...(input.idempotencyKey ? { "idempotency-key": input.idempotencyKey } : {}),
      ...(input.platform === "tiktok_ads" ? { "Access-Token": resolved.token ?? "" } : {}),
      ...(input.platform === "google_ads" ? this.googleAdsHeaders() : {}),
    };
    const startMs = this.clock.now();
    try {
      const res = await this.fetchFn(resolved.eventUrl, {
        method: "POST",
        headers: eventHeaders,
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      const json = await parseJsonSafe(res);
      const tiktokError = isTikTokBusinessError(input.platform, json);
      const googlePartialError = isGoogleAdsPartialFailure(input.platform, json);
      this.compliance.recordHttpOutcome(scopeKey, {
        ok: res.ok && !tiktokError && !googlePartialError,
        status: res.status,
        latencyMs: Math.max(0, this.clock.now() - startMs),
        retryAfterHeader: res.headers.get("retry-after"),
      });
      if (!res.ok) {
        return {
          ok: false,
          platform: input.platform,
          mode: res.status === 429 ? "rate_limited" : resolved.mockMode ? "mock_http" : "live",
          status: res.status,
          externalRef: null,
          reason: `${input.platform} CAPI HTTP ${res.status}`,
          data: json,
          executedAt,
        };
      }
      if (tiktokError || googlePartialError) {
        return {
          ok: false,
          platform: input.platform,
          mode: resolved.mockMode ? "mock_http" : "live",
          status: res.status,
          externalRef: null,
          reason: tiktokError ? tikTokErrorReason(json) : googleAdsPartialFailureReason(json),
          data: json,
          executedAt,
        };
      }
      return {
        ok: true,
        platform: input.platform,
        mode: resolved.mockMode ? "mock_http" : "live",
        status: res.status,
        externalRef: `capi:${input.eventId}`,
        reason: "Conversion event recorded.",
        data: json,
        executedAt,
      };
    } catch (err) {
      this.compliance.recordHttpOutcome(scopeKey, {
        ok: false,
        status: 503,
        latencyMs: Math.max(0, this.clock.now() - startMs),
      });
      return {
        ok: false,
        platform: input.platform,
        mode: resolved.mockMode ? "mock_http" : "live",
        status: 503,
        externalRef: null,
        reason: err instanceof Error ? err.message : String(err),
        data: null,
        executedAt,
      };
    }
  }

  private buildStatusUpdateRequest(
    platform: AdPlatform,
    resolved: { campaignUrl: string; accountId: string },
    externalCampaignId: string,
    status: "ACTIVE" | "PAUSED",
    accountId?: string,
  ): { url: string; method: string; body: Record<string, unknown> } {
    const id = encodeURIComponent(externalCampaignId);
    if (platform === "meta_ads") {
      // Meta updates a campaign at /v21.0/{campaign-id}; the account segment
      // of the create URL (…/act_<acct>/campaigns) is not part of it.
      return {
        url: `${resolved.campaignUrl.replace(/(\/act_[^/]+)?\/campaigns$/, "")}/${id}`,
        method: "POST",
        body: { status },
      };
    }
    if (platform === "google_ads") {
      const customerMatch = /\/customers\/([^/]+)\/campaigns:mutate$/.exec(resolved.campaignUrl);
      const customerId = customerMatch?.[1] ?? encodeURIComponent(accountId ?? "act_default");
      const resourceName = externalCampaignId.startsWith("customers/")
        ? externalCampaignId
        : `customers/${decodeURIComponent(customerId)}/campaigns/${externalCampaignId}`;
      return {
        url: resolved.campaignUrl,
        method: "POST",
        body: {
          operations: [
            {
              update: { resourceName, status: status === "PAUSED" ? "PAUSED" : "ENABLED" },
              updateMask: "status",
            },
          ],
        },
      };
    }
    if (platform === "tiktok_ads") {
      // POST /open_api/v1.3/campaign/status/update/ takes `operation_status`
      // (ENABLE/DISABLE/DELETE) per TikTok's CampaignStatusUpdateBody model —
      // not `opt_status` / `CAMPAIGN_STATUS_*`.
      return {
        url: resolved.campaignUrl.replace(/\/campaign\/create\/?$/, "/campaign/status/update/"),
        method: "POST",
        body: {
          advertiser_id: resolved.accountId,
          campaign_ids: [externalCampaignId],
          operation_status: status === "PAUSED" ? "DISABLE" : "ENABLE",
        },
      };
    }
    if (platform === "reddit_ads") {
      return {
        url: `${resolved.campaignUrl}/${id}`,
        method: "PATCH",
        body: { data: { configured_status: status } },
      };
    }
    return {
      url: `${resolved.campaignUrl}/${id}`,
      method: "PUT",
      body: { entity_status: status },
    };
  }

  async setCampaignStatus(input: {
    platform: AdPlatform;
    externalCampaignId: string;
    status: "ACTIVE" | "PAUSED";
    accountId?: string;
    spend?: SpendAuthInput;
  }): Promise<AdAdapterReceipt> {
    const executedAt = new Date(this.clock.now()).toISOString();
    const gate = this.compliance.evaluateGate("paid_ads_api", { officialApiApproved: true });
    if (!gate.allowed) {
      return {
        ok: false,
        platform: input.platform,
        mode: "blocked_policy",
        status: 403,
        externalRef: null,
        reason: `${gate.code}: ${gate.reason}`,
        data: null,
        executedAt,
      };
    }
    if (input.status === "ACTIVE" && input.spend) {
      const spendOk = canAuthorizeSpend(
        input.spend.tier,
        input.spend.amountCents,
        input.spend.perTaskCapCents,
        input.spend.dailySpentCents,
        input.spend.dailyCapCents,
        input.spend.monthlySpentCents,
        input.spend.monthlyCapCents,
        input.spend.billingArmed,
        input.spend.lockdown,
        input.spend.useSlopCash,
        input.spend.slopCashEnabled,
      );
      if (!spendOk) {
        return {
          ok: false,
          platform: input.platform,
          mode: "blocked_policy",
          status: 403,
          externalRef: null,
          reason: "spend_not_authorized_by_marketing_policy",
          data: null,
          executedAt,
        };
      }
    }
    const resolved = this.resolveEndpoints(input.platform, input.accountId);
    const liveAllowed =
      resolved.mockMode || (resolved.token !== null && this.env.MARKETING_LIVE_BILLING === "1");
    if (!liveAllowed) {
      return {
        ok: true,
        platform: input.platform,
        mode: "dry_run",
        status: 200,
        externalRef: input.externalCampaignId,
        reason: `Dry-run ${input.status === "PAUSED" ? "pause" : "resume"} for ${input.platform}.`,
        data: { campaignId: input.externalCampaignId, status: input.status },
        executedAt,
      };
    }
    const scopeKey = `ads:${input.platform}`;
    const breakerCheck = this.compliance.getBreaker(scopeKey).canDispatch();
    if (!breakerCheck.allowed) {
      return {
        ok: false,
        platform: input.platform,
        mode: "rate_limited",
        status: 503,
        externalRef: null,
        reason: `circuit_open:${breakerCheck.reason ?? "breaker_open"}`,
        data: null,
        executedAt,
      };
    }
    const gcra = this.compliance.checkRateBudget({
      provider: scopeKey,
      accountId: input.accountId,
    });
    if (!gcra.allowed) {
      return {
        ok: false,
        platform: input.platform,
        mode: "rate_limited",
        status: 429,
        externalRef: null,
        reason: "gcra_rate_limited",
        data: null,
        executedAt,
      };
    }
    const target = this.buildStatusUpdateRequest(
      input.platform,
      resolved,
      input.externalCampaignId,
      input.status,
      input.accountId,
    );
    const startMs = this.clock.now();
    try {
      const res = await this.fetchFn(target.url, {
        method: target.method,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${resolved.token ?? ""}`,
          ...(input.platform === "tiktok_ads" ? { "Access-Token": resolved.token ?? "" } : {}),
          ...(input.platform === "google_ads" ? this.googleAdsHeaders() : {}),
        },
        body: JSON.stringify(target.body),
        redirect: "error",
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      const json = await parseJsonSafe(res);
      const tiktokError = isTikTokBusinessError(input.platform, json);
      const googlePartialError = isGoogleAdsPartialFailure(input.platform, json);
      this.compliance.recordHttpOutcome(scopeKey, {
        ok: res.ok && !tiktokError && !googlePartialError,
        status: res.status,
        latencyMs: Math.max(0, this.clock.now() - startMs),
        retryAfterHeader: res.headers.get("retry-after"),
      });
      if (!res.ok) {
        return {
          ok: false,
          platform: input.platform,
          mode: res.status === 429 ? "rate_limited" : resolved.mockMode ? "mock_http" : "live",
          status: res.status,
          externalRef: null,
          reason: `${input.platform} HTTP ${res.status}`,
          data: json,
          executedAt,
        };
      }
      if (tiktokError || googlePartialError) {
        return {
          ok: false,
          platform: input.platform,
          mode: resolved.mockMode ? "mock_http" : "live",
          status: res.status,
          externalRef: null,
          reason: tiktokError ? tikTokErrorReason(json) : googleAdsPartialFailureReason(json),
          data: json,
          executedAt,
        };
      }
      return {
        ok: true,
        platform: input.platform,
        mode: resolved.mockMode ? "mock_http" : "live",
        status: res.status,
        externalRef: input.externalCampaignId,
        reason: `${input.status === "PAUSED" ? "Paused" : "Resumed"} ${input.platform} campaign ${input.externalCampaignId}.`,
        data: json,
        executedAt,
      };
    } catch (err) {
      this.compliance.recordHttpOutcome(scopeKey, {
        ok: false,
        status: 503,
        latencyMs: Math.max(0, this.clock.now() - startMs),
      });
      return {
        ok: false,
        platform: input.platform,
        mode: resolved.mockMode ? "mock_http" : "live",
        status: 503,
        externalRef: null,
        reason: err instanceof Error ? err.message : String(err),
        data: null,
        executedAt,
      };
    }
  }

  pauseCampaign(input: {
    platform: AdPlatform;
    externalCampaignId: string;
    accountId?: string;
  }): Promise<AdAdapterReceipt> {
    return this.setCampaignStatus({ ...input, status: "PAUSED" });
  }

  resumeCampaign(input: {
    platform: AdPlatform;
    externalCampaignId: string;
    accountId?: string;
    spend?: SpendAuthInput;
  }): Promise<AdAdapterReceipt> {
    return this.setCampaignStatus({ ...input, status: "ACTIVE" });
  }
}
