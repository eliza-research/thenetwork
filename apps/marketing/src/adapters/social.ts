import { RealClock, type Clock } from "../../../../packages/core/src/clock.ts";
import type { LeakGuard } from "../../../../packages/core/src/guard.ts";
import {
  checkLiveSendAllowlist,
  MarketingComplianceRuntime,
  resolveMockBaseUrl,
} from "../compliance-runtime.ts";
import { validatePublicHttpsUrl } from "../validation.ts";
import { marketingLeakAllowlist } from "../constants.ts";
import {
  canonicalHandleValues,
  createMarketingLeakGuard,
  normalizeLinkedinSlug,
} from "../policy.ts";
import type { FetchFn } from "../types.ts";

export type SocialPlatform =
  | "x"
  | "instagram"
  | "tiktok"
  | "reddit"
  | "linkedin"
  | "discord"
  | "youtube_shorts"
  | "hinge"
  | "bumble"
  | "tinder"
  | "bumble_bff";

export type SocialActionKind = "post" | "dm" | "connect" | "comment";

export interface SocialPostInput {
  readonly platform: SocialPlatform;
  readonly action?: SocialActionKind;
  readonly text: string;
  readonly title?: string;
  readonly accountId?: string;
  readonly campaignId?: string;
  readonly recipientHandle?: string;
  readonly recipientId?: string;
  readonly subreddit?: string;
  readonly resumePublishId?: string;
  readonly rememberPublishId?: (publishId: string) => Promise<void>;
  readonly mediaUrl?: string;
  readonly isDm?: boolean;
  readonly isConnectionRequest?: boolean;
  readonly inmail?: boolean;
  readonly matchId?: string;
  readonly hasRecordedConsent?: boolean;
  readonly officialApiApproved?: boolean;
  readonly idempotencyKey: string;
}

export interface SocialDispatchReceipt {
  readonly ok: boolean;
  readonly platform: SocialPlatform;
  readonly mode:
    | "live"
    | "mock_http"
    | "dry_run"
    | "blocked_policy"
    | "rate_limited"
    | "needs_takeover";
  readonly status: number;
  readonly externalRef: string | null;
  readonly reason: string;
  readonly retryAfterMs?: number;
  readonly needsTakeover?: boolean;
  readonly shadowbanned?: boolean;
  readonly data: Record<string, unknown> | null;
  readonly executedAt: string;
}

export interface LinkedinInvitationRecord {
  readonly id: string;
  readonly handle: string;
  readonly invitee: string;
  readonly status: "pending" | "accepted" | "ignored" | "declined";
  readonly updatedAt?: string;
}

export interface LinkedinMessageRecord {
  readonly id: string;
  readonly sender?: string;
  readonly recipient?: string;
  readonly body?: string;
  readonly createdAt?: string;
}

export interface SocialAdapterRegistryOptions {
  readonly env?: Record<string, string | undefined>;
  readonly fetchFn?: FetchFn;
  readonly clock?: Clock;
  readonly compliance?: MarketingComplianceRuntime;
  readonly leakGuard?: LeakGuard;
  readonly endpointOverrides?: Partial<Record<SocialPlatform, string>>;
}

const DEFAULT_HTTP_TIMEOUT_MS = 12_000;
const DEFAULT_INSTAGRAM_API_VERSION = "v22.0";
const DEFAULT_LINKEDIN_API_VERSION = "202611";
const DISCORD_USER_AGENT = "DiscordBot (https://ntwrk.party, 1.0)";
const DEFAULT_REDDIT_USER_AGENT = "node:com.thenetwork.marketing:v1.0.0 (by /u/ntwrk_bot)";

const OFFICIAL_ENDPOINTS: Record<SocialPlatform, { envKey: string; url: string; simulationOnly?: boolean }> = {
  x: { envKey: "X_API_USER_ACCESS_TOKEN", url: "https://api.x.com/2/tweets" },
  instagram: { envKey: "INSTAGRAM_ACCESS_TOKEN", url: `https://graph.instagram.com/${DEFAULT_INSTAGRAM_API_VERSION}/me/media` },
  tiktok: { envKey: "TIKTOK_ACCESS_TOKEN", url: "https://open.tiktokapis.com/v2/post/publish/video/init/" },
  reddit: { envKey: "REDDIT_ACCESS_TOKEN", url: "https://oauth.reddit.com/api/submit" },
  linkedin: { envKey: "LINKEDIN_ACCESS_TOKEN", url: "https://api.linkedin.com/rest/posts" },
  discord: { envKey: "DISCORD_BOT_TOKEN", url: "https://discord.com/api/v10/users/@me/channels" },
  youtube_shorts: {
    envKey: "YOUTUBE_ACCESS_TOKEN",
    url: "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=multipart&part=snippet,status",
  },
  hinge: { envKey: "HINGE_ACCESS_TOKEN", url: "https://hinge.co", simulationOnly: true },
  bumble: { envKey: "BUMBLE_ACCESS_TOKEN", url: "https://bumble.com", simulationOnly: true },
  tinder: { envKey: "TINDER_ACCESS_TOKEN", url: "https://tinder.com", simulationOnly: true },
  bumble_bff: { envKey: "BUMBLE_ACCESS_TOKEN", url: "https://bumble.com/bff", simulationOnly: true },
};

function isTikTokApiError(json: Record<string, unknown>): string | null {
  const errObj =
    json.error && typeof json.error === "object" && !Array.isArray(json.error)
      ? (json.error as Record<string, unknown>)
      : null;
  if (errObj && typeof errObj.code === "string" && errObj.code.trim() && errObj.code.trim().toLowerCase() !== "ok") {
    const msg = typeof errObj.message === "string" && errObj.message.trim() ? `: ${errObj.message.trim()}` : "";
    return `tiktok_api_error:${errObj.code.trim()}${msg}`;
  }
  const dataObj =
    json.data && typeof json.data === "object" && !Array.isArray(json.data)
      ? (json.data as Record<string, unknown>)
      : null;
  if (dataObj && typeof dataObj.status === "string" && dataObj.status.trim().toUpperCase() === "FAILED") {
    const failReason =
      typeof dataObj.fail_reason === "string" && dataObj.fail_reason.trim()
        ? `:${dataObj.fail_reason.trim()}`
        : "";
    return `tiktok_publish_failed${failReason}`;
  }
  return null;
}

function buildYoutubeMultipartBody(
  metadata: Record<string, unknown>,
  mediaBytes: Buffer,
  boundary: string,
): Buffer {
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: video/mp4\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return Buffer.concat([head, mediaBytes, tail]);
}

function datingMockSlug(platform: SocialPlatform): string {
  return platform === "bumble_bff" ? "bumble-bff" : platform;
}

async function parseJsonBody(res: Response): Promise<Record<string, unknown>> {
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

function parseIntHeader(res: Response, name: string): number | undefined {
  const raw = res.headers.get(name);
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

export class SocialAdapterRegistry {
  private readonly env: Record<string, string | undefined>;
  private readonly fetchFn: FetchFn;
  private readonly clock: Clock;
  private readonly compliance: MarketingComplianceRuntime;
  private readonly leakGuard: LeakGuard;
  private readonly endpointOverrides: Partial<Record<SocialPlatform, string>>;

  constructor(opts: SocialAdapterRegistryOptions = {}) {
    this.env = opts.env ?? process.env;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.clock = opts.clock ?? new RealClock();
    this.compliance =
      opts.compliance ?? new MarketingComplianceRuntime({ env: this.env, clock: this.clock });
    this.leakGuard =
      opts.leakGuard ??
      createMarketingLeakGuard(this.env, {
        allow: [...marketingLeakAllowlist(undefined, this.env)],
      });
    this.endpointOverrides = opts.endpointOverrides ?? {};
  }

  private resolveUrl(input: SocialPostInput): {
    url: string;
    mockMode: boolean;
    configured: boolean;
    discordApiBase?: string;
    hasOverride?: boolean;
  } {
    const override = this.endpointOverrides[input.platform];
    if (override) {
      return { url: override, mockMode: true, configured: true, hasOverride: true };
    }
    const mockBase = resolveMockBaseUrl(this.env);
    const account = encodeURIComponent(input.accountId ?? "acct-default");
    const recipient = encodeURIComponent(input.recipientId ?? input.recipientHandle ?? "member");
    const igVersion = this.env.INSTAGRAM_API_VERSION?.trim() || DEFAULT_INSTAGRAM_API_VERSION;
    if (mockBase) {
      switch (input.platform) {
        case "x":
          return {
            url: input.isDm
              ? `${mockBase}/social/x/2/dm_conversations/with/${recipient}/messages`
              : `${mockBase}/social/x/2/tweets`,
            mockMode: true,
            configured: true,
          };
        case "instagram":
          return {
            url: input.isDm
              ? `${mockBase}/social/instagram/${igVersion}/${account}/messages`
              : `${mockBase}/social/instagram/${igVersion}/${account}/media`,
            mockMode: true,
            configured: true,
          };
        case "tiktok":
          return {
            url: `${mockBase}/social/tiktok/v2/post/publish/video/init`,
            mockMode: true,
            configured: true,
          };
        case "reddit":
          return {
            url: input.isDm
              ? `${mockBase}/social/reddit/api/compose`
              : `${mockBase}/social/reddit/api/submit`,
            mockMode: true,
            configured: true,
          };
        case "linkedin":
          return {
            url:
              input.action === "connect" || input.isConnectionRequest
                ? `${mockBase}/social/linkedin/v2/invitations`
                : input.isDm || input.action === "dm"
                  ? `${mockBase}/social/linkedin/v2/messages`
                  : `${mockBase}/social/linkedin/v2/rest/posts`,
            mockMode: true,
            configured: true,
          };
        case "discord": {
          const discordApiBase = `${mockBase}/social/discord/api/v10`;
          return {
            url:
              input.isDm === false && input.accountId && !input.recipientId && !input.recipientHandle
                ? `${discordApiBase}/channels/${encodeURIComponent(input.accountId)}/messages`
                : `${discordApiBase}/users/@me/channels`,
            mockMode: true,
            configured: true,
            discordApiBase,
          };
        }
        case "youtube_shorts":
          return {
            url: `${mockBase}/social/youtube_shorts/v3/videos`,
            mockMode: true,
            configured: true,
          };
        case "hinge":
        case "bumble":
        case "tinder":
        case "bumble_bff": {
          const slug = datingMockSlug(input.platform);
          const matchTarget = encodeURIComponent(
            input.matchId ?? input.recipientId ?? input.recipientHandle ?? "match-1",
          );
          return {
            url:
              input.matchId || input.isDm
                ? `${mockBase}/dating/${slug}/v1/matches/${matchTarget}/messages`
                : `${mockBase}/dating/${slug}/v1/like`,
            mockMode: true,
            configured: true,
          };
        }
      }
    }
    const official = OFFICIAL_ENDPOINTS[input.platform];
    if (official.simulationOnly) {
      return {
        url: official.url,
        mockMode: false,
        configured: false,
      };
    }
    const token =
      input.platform === "x"
        ? this.env.X_API_USER_ACCESS_TOKEN?.trim() ||
          this.env.X_OAUTH2_ACCESS_TOKEN?.trim() ||
          this.env.X_API_BEARER_TOKEN?.trim()
        : this.env[official.envKey]?.trim();
    const configured = Boolean(token && this.env.MARKETING_LIVE_SEND === "1");
    if (input.platform === "x" && input.isDm) {
      return {
        url: `https://api.x.com/2/dm_conversations/with/${recipient}/messages`,
        mockMode: false,
        configured,
      };
    }
    if (input.platform === "instagram") {
      const liveAcct = input.accountId ? encodeURIComponent(input.accountId) : "me";
      return {
        url: input.isDm
          ? `https://graph.instagram.com/${igVersion}/${liveAcct}/messages`
          : `https://graph.instagram.com/${igVersion}/${liveAcct}/media`,
        mockMode: false,
        configured,
      };
    }
    if (input.platform === "discord") {
      const discordApiBase = "https://discord.com/api/v10";
      return {
        url:
          input.isDm === false && input.accountId && !input.recipientId && !input.recipientHandle
            ? `${discordApiBase}/channels/${encodeURIComponent(input.accountId)}/messages`
            : `${discordApiBase}/users/@me/channels`,
        mockMode: false,
        configured,
        discordApiBase,
      };
    }
    if (input.platform === "reddit" && input.isDm) {
      return {
        url: "https://oauth.reddit.com/api/compose",
        mockMode: false,
        configured,
      };
    }
    if (input.platform === "linkedin" && (input.action === "connect" || input.isConnectionRequest)) {
      return {
        url: "https://api.linkedin.com/v2/invitations",
        mockMode: false,
        configured,
      };
    }
    if (input.platform === "linkedin" && (input.isDm || input.action === "dm")) {
      return {
        url: "https://api.linkedin.com/v2/messages",
        mockMode: false,
        configured,
      };
    }
    return {
      url: official.url,
      mockMode: false,
      configured,
    };
  }

  private buildRequestBody(input: SocialPostInput): Record<string, unknown> {
    switch (input.platform) {
      case "x":
        return { text: input.text };
      case "instagram":
        return input.isDm
          ? { recipient: { id: input.recipientId ?? input.recipientHandle ?? "user" }, message: { text: input.text } }
          : /\.(mp4|mov)(?:[?#]|$)/i.test(input.mediaUrl ?? "")
            ? { caption: input.text, media_type: "REELS", video_url: input.mediaUrl }
            : { caption: input.text, image_url: input.mediaUrl };
      case "tiktok":
        return {
          post_info: { title: input.title ?? input.text.slice(0, 120), privacy_level: "PUBLIC_TO_EVERYONE" },
          source_info: { source: "PULL_FROM_URL", video_url: input.mediaUrl },
        };
      case "reddit":
        return input.isDm
          ? {
              api_type: "json",
              to: (input.recipientHandle ?? "member").replace(/^u\//i, ""),
              subject: input.title ?? "The Network",
              text: input.text,
            }
          : {
              api_type: "json",
              sr: input.subreddit ?? "nyc",
              title: input.title ?? input.text.slice(0, 100),
              text: input.text,
              kind: "self",
            };
      case "linkedin": {
        const rawTarget = (input.recipientId ?? input.recipientHandle ?? "urn:li:person:1").trim();
        const slug = normalizeLinkedinSlug(input.recipientHandle ?? input.recipientId ?? rawTarget);
        const target =
          rawTarget.startsWith("urn:li:person:")
            ? rawTarget
            : slug
              ? `urn:li:person:${slug}`
              : rawTarget;
        if (input.action === "connect" || input.isConnectionRequest) {
          const msg = input.text.trim().slice(0, 300);
          return {
            toHandle: slug || input.recipientHandle || target,
            invitee: target,
            handle: slug || input.recipientHandle || target,
            recipient: target,
            ...(msg ? { message: msg, note: msg } : {}),
            ...(input.campaignId ? { campaignId: input.campaignId } : {}),
          };
        }
        const authorUrn =
          input.accountId?.trim().startsWith("urn:li:")
            ? input.accountId.trim()
            : this.env.LINKEDIN_AUTHOR_URN?.trim() ||
              `urn:li:person:${input.accountId?.trim() || "me"}`;
        return input.isDm || input.action === "dm"
          ? {
              recipient: target,
              recipients: [target],
              body: input.text,
              ...(slug ? { handle: slug } : {}),
              ...(input.inmail ? { inmail: true } : {}),
            }
          : {
              author: authorUrn,
              commentary: input.text,
              visibility: "PUBLIC",
              distribution: {
                feedDistribution: "MAIN_FEED",
                targetEntities: [],
                thirdPartyDistributionChannels: [],
              },
              lifecycleState: "PUBLISHED",
            };
      }
      case "discord":
        return { recipient_id: input.recipientId ?? input.recipientHandle ?? "1001", content: input.text };
      case "youtube_shorts":
        return {
          snippet: {
            title: input.title ?? input.text.slice(0, 100),
            description: input.text,
            tags: ["shorts"],
            categoryId: "22",
          },
          status: {
            privacyStatus: "public",
            selfDeclaredMadeForKids: false,
          },
          mediaUrl: input.mediaUrl,
        };
      case "hinge":
      case "bumble":
      case "tinder":
      case "bumble_bff": {
        const target = input.recipientId ?? input.recipientHandle ?? "profile-1";
        return input.matchId || input.isDm
          ? {
              text: input.text,
              message: input.text,
              recipientHandle: input.recipientHandle ?? target,
            }
          : {
              profileId: target,
              handle: input.recipientHandle ?? target,
              comment: input.text,
              note: input.text,
            };
      }
    }
  }

  getStatus(): Array<{ platform: SocialPlatform; configured: boolean; mockMode: boolean; url: string }> {
    const platforms: SocialPlatform[] = [
      "x",
      "instagram",
      "tiktok",
      "reddit",
      "linkedin",
      "discord",
      "youtube_shorts",
      "hinge",
      "bumble",
      "tinder",
      "bumble_bff",
    ];
    return platforms.map((platform) => {
      const resolved = this.resolveUrl({
        platform,
        text: "",
        idempotencyKey: "status",
      });
      return { platform, ...resolved };
    });
  }

  async dispatch(input: SocialPostInput): Promise<SocialDispatchReceipt> {
    const executedAt = new Date(this.clock.now()).toISOString();
    const isDmRequest = Boolean(input.isDm || input.action === "dm") && input.action !== "connect";
    if (!isDmRequest && ["instagram", "tiktok", "youtube_shorts"].includes(input.platform)) {
      try {
        const source = new URL(validatePublicHttpsUrl(input.mediaUrl, "mediaUrl"));
        if (input.platform !== "instagram" && !/\.(mp4|mov)$/i.test(source.pathname)) throw new Error();
      } catch {
        return { ok: false, platform: input.platform, mode: "blocked_policy", status: 400,
          externalRef: null, reason: "Provide the approved media URL.", data: null, executedAt };
      }
    }
    const gate = this.compliance.evaluateGate("official_api_opt_in", {
      hasRecordedConsent: isDmRequest ? input.hasRecordedConsent !== false : true,
      officialApiApproved: input.officialApiApproved !== false,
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

    const leakReasons = this.leakGuard.check(`${input.title ?? ""}\n${input.text}`);
    if (leakReasons.length > 0) {
      return {
        ok: false,
        platform: input.platform,
        mode: "blocked_policy",
        status: 403,
        externalRef: null,
        reason: `leak_guard_blocked:${leakReasons.join(",")}`,
        data: null,
        executedAt,
      };
    }

    const recipientKey = (input.recipientHandle ?? input.recipientId ?? "").trim();
    if (recipientKey) {
      const candidateValues = new Set<string>(canonicalHandleValues(recipientKey, input.platform));
      let suppressed = false;
      for (const candidate of candidateValues) {
        if (
          this.compliance.isContactSuppressedValue({ kind: "handle", value: candidate }).suppressed
        ) {
          suppressed = true;
          break;
        }
      }
      if (suppressed) {
        return {
          ok: false,
          platform: input.platform,
          mode: "blocked_policy",
          status: 403,
          externalRef: null,
          reason: "contact_suppressed_stop",
          data: null,
          executedAt,
        };
      }
    }

    const lint = this.compliance.lintCopy({
      channel: "social",
      text: input.text,
      subject: input.title,
      isCommercial: true,
    });
    if (!lint.ok) {
      return {
        ok: false,
        platform: input.platform,
        mode: "blocked_policy",
        status: 422,
        externalRef: null,
        reason: `copy_lint_failed:${lint.violations.join(",")}`,
        data: null,
        executedAt,
      };
    }

    const scopeKey = `social:${input.platform}`;
    using breakerCheck = this.compliance.acquireDispatch(scopeKey);
    if (!breakerCheck.allowed) {
      return {
        ok: false,
        platform: input.platform,
        mode: "rate_limited",
        status: 503,
        externalRef: null,
        reason: `circuit_open:${breakerCheck.reason ?? "breaker_open"}`,
        retryAfterMs: breakerCheck.waitMs,
        data: null,
        executedAt,
      };
    }

    const aimdWindow = this.compliance.getAimd(scopeKey).canDispatch();
    if (!aimdWindow.allowed) {
      return {
        ok: false,
        platform: input.platform,
        mode: "rate_limited",
        status: 429,
        externalRef: null,
        reason: "aimd_backoff_active",
        retryAfterMs: aimdWindow.waitMs,
        data: null,
        executedAt,
      };
    }

    const gcra = this.compliance.checkRateBudget({
      provider: scopeKey,
      accountId: input.accountId,
      campaignId: input.campaignId,
      recipientKey: input.recipientHandle ?? input.recipientId,
    });
    if (!gcra.allowed) {
      return {
        ok: false,
        platform: input.platform,
        mode: "rate_limited",
        status: 429,
        externalRef: null,
        reason: `gcra_rate_limited:${gcra.blockedLevel ?? "platform"}`,
        retryAfterMs: gcra.retryAfterMs,
        data: null,
        executedAt,
      };
    }

    const resolved = this.resolveUrl(input);
    if (!resolved.configured) {
      return {
        ok: true,
        platform: input.platform,
        mode: "dry_run",
        status: 200,
        externalRef: `dryrun:social:${input.platform}:${input.idempotencyKey}`,
        reason: `Dry-run social dispatch for ${input.platform} (no live credentials or mock base URL).`,
        data: this.buildRequestBody(input),
        executedAt,
      };
    }

    if (!resolved.mockMode && recipientKey) {
      const allow = checkLiveSendAllowlist("handle", recipientKey, this.env);
      if (!allow.allowed) {
        return {
          ok: false,
          platform: input.platform,
          mode: "blocked_policy",
          status: 403,
          externalRef: null,
          reason: allow.reason ?? "live_allowlist_blocked",
          data: null,
          executedAt,
        };
      }
    }

    if (input.platform === "tiktok" && (input.isDm || input.action === "dm")) {
      return {
        ok: false,
        platform: input.platform,
        mode: "blocked_policy",
        status: 400,
        externalRef: null,
        reason: "tiktok_dm_not_supported_on_open_api: TikTok Open API v2 does not support DMs (never route DMs to video/init).",
        data: null,
        executedAt,
      };
    }

    const token =
      input.platform === "x"
        ? this.env.X_API_USER_ACCESS_TOKEN?.trim() ||
          this.env.X_OAUTH2_ACCESS_TOKEN?.trim() ||
          this.env.X_API_BEARER_TOKEN?.trim() ||
          "mock-token"
        : this.env[OFFICIAL_ENDPOINTS[input.platform].envKey]?.trim() || "mock-token";
    const authHeader = input.platform === "discord" ? `Bot ${token}` : `Bearer ${token}`;
    const linkedinVersion = this.env.LINKEDIN_API_VERSION?.trim() || DEFAULT_LINKEDIN_API_VERSION;
    const redditUserAgent = this.env.REDDIT_USER_AGENT?.trim() || DEFAULT_REDDIT_USER_AGENT;
    const platformExtraHeaders: Record<string, string> =
      input.platform === "discord"
        ? { "user-agent": DISCORD_USER_AGENT }
        : input.platform === "linkedin"
          ? {
              "linkedin-version": linkedinVersion,
              "x-restli-protocol-version": "2.0.0",
            }
          : input.platform === "reddit"
            ? { "user-agent": redditUserAgent }
            : {};
    const startMs = this.clock.now();
    try {
      const isDiscordTwoStepDm =
        input.platform === "discord" &&
        !resolved.hasOverride &&
        resolved.discordApiBase !== undefined &&
        resolved.url.endsWith("/users/@me/channels");
      const isInstagramTwoStepPost =
        input.platform === "instagram" &&
        !input.isDm &&
        !resolved.hasOverride &&
        resolved.url.endsWith("/media");
      const isTikTokPublish =
        input.platform === "tiktok" &&
        !resolved.hasOverride &&
        resolved.url.includes("/v2/post/publish/video/init");

      let res: Response;
      let json: Record<string, unknown>;
      if (isDiscordTwoStepDm) {
        const discordRecipientId = (input.recipientId ?? input.recipientHandle ?? "1001").trim();
        if (!resolved.mockMode && !/^\d+$/.test(discordRecipientId)) {
          return {
            ok: false,
            platform: input.platform,
            mode: "blocked_policy",
            status: 400,
            externalRef: null,
            reason: "discord_dm_requires_numeric_snowflake_recipient_id",
            data: null,
            executedAt,
          };
        }
        const openRes = await this.fetchFn(resolved.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: authHeader,
            "user-agent": DISCORD_USER_AGENT,
            "idempotency-key": `${input.idempotencyKey}:open`,
          },
          body: JSON.stringify({
            recipient_id: discordRecipientId,
          }),
          redirect: "error",
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        });
        const openJson = await parseJsonBody(openRes);
        if (!openRes.ok) {
          res = openRes;
          json = openJson;
        } else {
          const channelId = typeof openJson.id === "string" ? openJson.id.trim() : "";
          if (!channelId) {
            breakerCheck.recordHttpOutcome({
              ok: false,
              status: 502,
              latencyMs: Math.max(0, this.clock.now() - startMs),
            });
            return {
              ok: false,
              platform: input.platform,
              mode: resolved.mockMode ? "mock_http" : "live",
              status: 502,
              externalRef: null,
              reason: "discord DM channel open missing channel id",
              data: openJson,
              executedAt,
            };
          }
          res = await this.fetchFn(
            `${resolved.discordApiBase}/channels/${encodeURIComponent(channelId)}/messages`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: authHeader,
                "user-agent": DISCORD_USER_AGENT,
                "idempotency-key": input.idempotencyKey,
              },
              body: JSON.stringify({ content: input.text }),
              redirect: "error",
              signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
            },
          );
          const msgJson = await parseJsonBody(res);
          json = { channel_id: channelId, ...msgJson };
        }
      } else if (isInstagramTwoStepPost) {
        const containerRes = await this.fetchFn(resolved.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: authHeader,
            "idempotency-key": `${input.idempotencyKey}:container`,
          },
          body: JSON.stringify(this.buildRequestBody(input)),
          redirect: "error",
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        });
        const containerJson = await parseJsonBody(containerRes);
        if (!containerRes.ok) {
          res = containerRes;
          json = containerJson;
        } else {
          const creationId = typeof containerJson.id === "string" ? containerJson.id.trim() : "";
          if (!creationId) {
            breakerCheck.recordHttpOutcome({
              ok: false,
              status: 502,
              latencyMs: Math.max(0, this.clock.now() - startMs),
            });
            return {
              ok: false,
              platform: input.platform,
              mode: resolved.mockMode ? "mock_http" : "live",
              status: 502,
              externalRef: null,
              reason: "instagram media container missing creation id",
              data: containerJson,
              executedAt,
            };
          }
          const versionBase = resolved.url.replace(/\/[^/]+\/media$/, "");
          const statusUrl = `${versionBase}/${encodeURIComponent(creationId)}?fields=status_code`;
          let containerReady = false;
          let containerError: string | null = null;
          for (let attempt = 0; attempt < 5; attempt += 1) {
            const stRes = await this.fetchFn(statusUrl, {
              method: "GET",
              headers: { authorization: authHeader },
              redirect: "error",
              signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
            });
            if (stRes.status === 404 && resolved.mockMode) {
              containerReady = true;
              break;
            }
            if (!stRes.ok) {
              if (!resolved.mockMode) {
                containerError = `instagram container status HTTP ${stRes.status}`;
                break;
              }
              containerReady = true;
              break;
            }
            const stJson = await parseJsonBody(stRes);
            const statusCode =
              typeof stJson.status_code === "string" ? stJson.status_code.trim().toUpperCase() : "";
            if (statusCode === "FINISHED" || statusCode === "PUBLISHED" || (!statusCode && resolved.mockMode)) {
              containerReady = true;
              break;
            }
            if (statusCode === "ERROR" || statusCode === "EXPIRED") {
              containerError = `instagram media container status ${statusCode}`;
              break;
            }
          }
          if (!containerReady) {
            breakerCheck.recordHttpOutcome({
              ok: false,
              status: 502,
              latencyMs: Math.max(0, this.clock.now() - startMs),
            });
            return {
              ok: false,
              platform: input.platform,
              mode: resolved.mockMode ? "mock_http" : "live",
              status: 502,
              externalRef: null,
              reason: containerError ?? "instagram media container not FINISHED before publish",
              data: containerJson,
              executedAt,
            };
          }
          const publishUrl = `${resolved.url.slice(0, -"/media".length)}/media_publish`;
          res = await this.fetchFn(publishUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: authHeader,
              "idempotency-key": input.idempotencyKey,
            },
            body: JSON.stringify({ creation_id: creationId }),
            redirect: "error",
            signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
          });
          const pubJson = await parseJsonBody(res);
          json = { creation_id: creationId, ...pubJson };
        }
      } else if (isTikTokPublish) {
        const initRes = input.resumePublishId
          ? null
          : await this.fetchFn(resolved.url, {
          method: "POST",
          headers: {
            "content-type": "application/json; charset=UTF-8",
            authorization: authHeader,
            "idempotency-key": input.idempotencyKey,
          },
          body: JSON.stringify(this.buildRequestBody(input)),
          redirect: "error",
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        });
        const initJson: Record<string, unknown> = initRes
          ? await parseJsonBody(initRes)
          : { publish_id: input.resumePublishId };
        const initTikTokErr = initRes?.ok ? isTikTokApiError(initJson) : null;
        if (initRes && (!initRes.ok || initTikTokErr)) {
          res = initRes;
          json = initJson;
        } else {
          const initData =
            initJson.data && typeof initJson.data === "object"
              ? (initJson.data as Record<string, unknown>)
              : initJson;
          const publishId =
            typeof initData.publish_id === "string"
              ? initData.publish_id.trim()
              : typeof initJson.publish_id === "string"
                ? initJson.publish_id.trim()
                : "";
          if (!publishId) {
            return { ok: false, platform: input.platform, mode: resolved.mockMode ? "mock_http" : "live",
              status: 502, externalRef: null, reason: "TikTok did not return a publication ID.", data: initJson, executedAt };
          } else {
            if (!input.resumePublishId) await input.rememberPublishId?.(publishId);
            const statusUrl = resolved.url.replace(
              /\/v2\/post\/publish\/video\/init\/?$/,
              resolved.mockMode ? "/v2/post/publish/status/fetch" : "/v2/post/publish/status/fetch/",
            );
            const statusRes = await this.fetchFn(statusUrl, {
              method: "POST",
              headers: {
                "content-type": "application/json; charset=UTF-8",
                authorization: authHeader,
                "idempotency-key": `${input.idempotencyKey}:status`,
              },
              body: JSON.stringify({ publish_id: publishId }),
              redirect: "error",
              signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
            });
            const statusJson = await parseJsonBody(statusRes);
            const publication = (statusJson?.data as { status?: string } | undefined)?.status;
            if (statusRes.ok && !isTikTokApiError(statusJson) && publication !== "PUBLISH_COMPLETE") {
              const processing = publication === "PROCESSING_UPLOAD" || publication === "PROCESSING_DOWNLOAD" || publication === "SEND_TO_USER_INBOX";
              return { ok: false, platform: input.platform, mode: resolved.mockMode ? "mock_http" : "live",
                status: processing ? 202 : 502, externalRef: publishId, reason: "TikTok has not confirmed publication.",
                data: statusJson, executedAt };
            }
            res = statusRes;
            json = statusRes.ok
              ? { ...initJson, publish_id: publishId, status_fetch: statusJson }
              : statusJson;
          }
        }
      } else if (input.platform === "x" && input.isDm && !resolved.mockMode && !resolved.hasOverride) {
        const rawTarget = (input.recipientId ?? input.recipientHandle ?? "").trim().replace(/^@/, "");
        let participantId = rawTarget;
        if (!/^\d+$/.test(participantId)) {
          const lookupToken =
            this.env.X_API_BEARER_TOKEN?.trim() || token;
          const lookupRes = await this.fetchFn(
            `https://api.x.com/2/users/by/username/${encodeURIComponent(rawTarget)}`,
            {
              method: "GET",
              headers: { authorization: `Bearer ${lookupToken}` },
              redirect: "error",
              signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
            },
          );
          const lookupJson = await parseJsonBody(lookupRes);
          const lookupData =
            lookupJson.data && typeof lookupJson.data === "object"
              ? (lookupJson.data as Record<string, unknown>)
              : null;
          const resolvedId = typeof lookupData?.id === "string" ? lookupData.id.trim() : "";
          if (!lookupRes.ok || !/^\d+$/.test(resolvedId)) {
            breakerCheck.recordHttpOutcome({ ok: false, status: lookupRes.ok ? 400 : lookupRes.status });
            return {
              ok: false,
              platform: input.platform,
              mode: "live",
              status: lookupRes.ok ? 400 : lookupRes.status,
              externalRef: null,
              reason: `x_dm_participant_resolution_failed:${rawTarget}`,
              data: lookupJson,
              executedAt,
            };
          }
          participantId = resolvedId;
        }
        res = await this.fetchFn(
          `https://api.x.com/2/dm_conversations/with/${encodeURIComponent(participantId)}/messages`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: authHeader,
              "idempotency-key": input.idempotencyKey,
            },
            body: JSON.stringify(this.buildRequestBody(input)),
            redirect: "error",
            signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
          },
        );
        json = await parseJsonBody(res);
      } else if (input.platform === "reddit" && !resolved.hasOverride) {
        const reqBody = this.buildRequestBody(input);
        const form = new URLSearchParams();
        for (const [k, v] of Object.entries(reqBody)) {
          if (v !== undefined && v !== null) {
            form.set(k, typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v));
          }
        }
        res = await this.fetchFn(resolved.url, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            authorization: authHeader,
            ...platformExtraHeaders,
            "idempotency-key": input.idempotencyKey,
          },
          body: form.toString(),
          redirect: "error",
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        });
        json = await parseJsonBody(res);
      } else if (input.platform === "youtube_shorts" && !resolved.mockMode && !resolved.hasOverride) {
        const metadata = {
          snippet: {
            title: input.title ?? input.text.slice(0, 100),
            description: input.text,
            tags: ["shorts"],
            categoryId: "22",
          },
          status: {
            privacyStatus: "public",
            selfDeclaredMadeForKids: false,
          },
        };
        const boundary = `ntwrk_yt_${input.idempotencyKey.replace(/[^A-Za-z0-9]/g, "").slice(0, 24) || "upload"}`;
        const source = new URL(validatePublicHttpsUrl(input.mediaUrl, "mediaUrl"));
        const origin = this.env.MARKETING_PUBLIC_BASE_URL;
        if (!origin || source.origin !== new URL(origin).origin || !/\.mp4$/i.test(source.pathname)) {
          throw new Error("YouTube requires an approved MP4 on the configured marketing origin.");
        }
        const media = await this.fetchFn(source, { redirect: "error", signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS) });
        const maxBytes = 64 * 1024 * 1024;
        if (!media.ok || !media.body || media.headers.get("content-type")?.split(";")[0] !== "video/mp4" ||
            Number(media.headers.get("content-length")) > maxBytes) {
          await media.body?.cancel();
          throw new Error("The approved MP4 is unavailable or exceeds the upload limit.");
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        const reader = media.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > maxBytes) {
            await reader.cancel();
            throw new Error("The approved MP4 exceeds the upload limit.");
          }
          chunks.push(Buffer.from(value));
        }
        const video = Buffer.concat(chunks);
        if (video.toString("ascii", 4, 8) !== "ftyp") throw new Error("A valid MP4 is required.");
        const multipartBody = buildYoutubeMultipartBody(metadata, video, boundary);
        res = await this.fetchFn(resolved.url, {
          method: "POST",
          headers: {
            "content-type": `multipart/related; boundary=${boundary}`,
            authorization: authHeader,
          },
          body: new Uint8Array(multipartBody),
          redirect: "error",
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        });
        json = await parseJsonBody(res);
      } else {
        const reqBody =
          input.platform === "discord" && resolved.url.includes("/channels/")
            ? { content: input.text }
            : this.buildRequestBody(input);
        res = await this.fetchFn(resolved.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: authHeader,
            ...platformExtraHeaders,
            "idempotency-key": input.idempotencyKey,
          },
          body: JSON.stringify(reqBody),
          redirect: "error",
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        });
        json = await parseJsonBody(res);
      }

      const latencyMs = Math.max(0, this.clock.now() - startMs);
      const retryAfterHeader = res.headers.get("retry-after");
      const rateLimitRemaining =
        parseIntHeader(res, "x-rate-limit-remaining") ??
        parseIntHeader(res, "x-ratelimit-remaining") ??
        parseIntHeader(res, "x-li-ratelimit-remaining");
      const rateLimitLimit =
        parseIntHeader(res, "x-rate-limit-limit") ??
        parseIntHeader(res, "x-ratelimit-limit");

      const tiktokEnvelopeError =
        input.platform === "tiktok"
          ? isTikTokApiError(json) ??
            (json.status_fetch && typeof json.status_fetch === "object"
              ? isTikTokApiError(json.status_fetch as Record<string, unknown>)
              : null)
          : null;

      breakerCheck.recordHttpOutcome({
        ok: res.ok && !tiktokEnvelopeError,
        status: res.status,
        latencyMs,
        retryAfterHeader,
        rateLimitRemaining,
        rateLimitLimit,
      });

      if (!res.ok) {
        const challengeDetected =
          (res.status === 403 || res.status === 400 || res.status === 423) &&
          (json.challenge_required === true ||
            json.checkpoint_required === true ||
            json.account_locked === true ||
            json.status === "needs_takeover" ||
            json.error === "challenge_required" ||
            json.error === "account_locked" ||
            (typeof json.error === "object" &&
              json.error !== null &&
              ((json.error as Record<string, unknown>).code === "challenge_required" ||
                (json.error as Record<string, unknown>).code === "account_locked")));
        if (challengeDetected) {
          this.compliance.getBreaker(scopeKey).recordSafetySignal({
            kind: "manual_kill",
            active: true,
            reason: `${input.platform}:challenge_required`,
          });
          return {
            ok: false,
            platform: input.platform,
            mode: "needs_takeover",
            needsTakeover: true,
            status: res.status,
            externalRef: null,
            reason: `${input.platform} challenge_required (needs human takeover; never bypassed)`,
            data: json,
            executedAt,
          };
        }
        return {
          ok: false,
          platform: input.platform,
          mode: res.status === 429 ? "rate_limited" : resolved.mockMode ? "mock_http" : "live",
          status: res.status,
          externalRef: null,
          reason: `${input.platform} HTTP ${res.status}`,
          retryAfterMs:
            res.status === 429 ? this.compliance.getAimd(scopeKey).canDispatch().waitMs : undefined,
          data: json,
          executedAt,
        };
      }

      if (tiktokEnvelopeError) {
        return {
          ok: false,
          platform: input.platform,
          mode: resolved.mockMode ? "mock_http" : "live",
          status: res.status,
          externalRef: null,
          reason: tiktokEnvelopeError,
          data: json,
          executedAt,
        };
      }

      const redditEnvelope =
        input.platform === "reddit" && json.json && typeof json.json === "object"
          ? (json.json as Record<string, unknown>)
          : null;
      if (redditEnvelope && Array.isArray(redditEnvelope.errors) && redditEnvelope.errors.length > 0) {
        return {
          ok: false,
          platform: input.platform,
          mode: resolved.mockMode ? "mock_http" : "live",
          status: res.status,
          externalRef: null,
          reason: `reddit_api_error:${JSON.stringify(redditEnvelope.errors).slice(0, 200)}`,
          data: json,
          executedAt,
        };
      }

      const dataObj =
        redditEnvelope?.data && typeof redditEnvelope.data === "object"
          ? (redditEnvelope.data as Record<string, unknown>)
          : json.data && typeof json.data === "object"
            ? (json.data as Record<string, unknown>)
            : json;
      if ((isInstagramTwoStepPost || input.platform === "youtube_shorts") &&
        (typeof dataObj.id !== "string" || !dataObj.id.trim())) {
        return { ok: false, platform: input.platform, mode: resolved.mockMode ? "mock_http" : "live",
          status: 502, externalRef: null, reason: "No publication receipt.", data: json, executedAt };
      }
      const shadowbanned =
        json.shadowbanned === true ||
        dataObj.shadowbanned === true ||
        json.reach_suppressed === true ||
        dataObj.reach_suppressed === true;
      if (shadowbanned) {
        this.compliance.getBreaker(scopeKey).recordSafetySignal({
          kind: "manual_kill",
          active: true,
          reason: `${input.platform}:shadowban_detected`,
        });
      }
      const restliHeaderId =
        input.platform === "linkedin" ? res.headers.get("x-restli-id")?.trim() || null : null;
      const ref =
        typeof dataObj.id === "string"
          ? dataObj.id
          : typeof dataObj.name === "string"
            ? dataObj.name
            : typeof dataObj.dm_event_id === "string"
              ? dataObj.dm_event_id
              : typeof json.message_id === "string"
                ? json.message_id
                : typeof json.id === "string"
                  ? json.id
                  : typeof dataObj.publish_id === "string"
                    ? dataObj.publish_id
                    : typeof json.publish_id === "string"
                      ? json.publish_id
                      : restliHeaderId ?? `${input.platform}:${input.idempotencyKey}`;

      return {
        ok: true,
        platform: input.platform,
        mode: resolved.mockMode ? "mock_http" : "live",
        status: res.status,
        externalRef: ref,
        reason: shadowbanned
          ? `Dispatched via ${resolved.mockMode ? "mock HTTP" : "live API"} (${input.platform}), shadowban detected — breaker opened.`
          : `Dispatched via ${resolved.mockMode ? "mock HTTP" : "live API"} (${input.platform}).`,
        ...(shadowbanned ? { shadowbanned: true } : {}),
        data: json,
        executedAt,
      };
    } catch (err) {
      breakerCheck.recordHttpOutcome({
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

  private resolveLinkedinApiBase(): { base: string; authHeader: string; mockMode: boolean; configured: boolean } {
    const mockBase = resolveMockBaseUrl(this.env);
    if (mockBase) {
      return {
        base: `${mockBase}/social/linkedin/v2`,
        authHeader: "Bearer mock-linkedin-token",
        mockMode: true,
        configured: true,
      };
    }
    const token = this.env.LINKEDIN_ACCESS_TOKEN?.trim() ?? "";
    return {
      base: "https://api.linkedin.com/v2",
      authHeader: token ? `Bearer ${token}` : "",
      mockMode: false,
      configured: Boolean(token && this.env.MARKETING_LIVE_SEND === "1"),
    };
  }

  async listLinkedinInvitations(): Promise<{
    ok: boolean;
    elements: LinkedinInvitationRecord[];
    status: number;
    error?: string;
  }> {
    const cfg = this.resolveLinkedinApiBase();
    if (!cfg.configured) return { ok: true, elements: [], status: 200 };
    try {
      const res = await this.fetchFn(`${cfg.base}/invitations`, {
        method: "GET",
        headers: { authorization: cfg.authHeader },
        redirect: "error",
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      const json = await parseJsonBody(res);
      const raw = Array.isArray(json.elements) ? json.elements : [];
      const elements = raw
        .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
        .map((e) => ({
          id: typeof e.id === "string" ? e.id : "",
          handle: typeof e.handle === "string" ? e.handle : "",
          invitee: typeof e.invitee === "string" ? e.invitee : "",
          status: (typeof e.status === "string"
            ? e.status.toLowerCase()
            : "pending") as LinkedinInvitationRecord["status"],
          updatedAt: typeof e.updatedAt === "string" ? e.updatedAt : undefined,
        }));
      return { ok: res.ok, elements, status: res.status };
    } catch (err) {
      return { ok: false, elements: [], status: 503, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async listLinkedinConnections(): Promise<{
    ok: boolean;
    elements: LinkedinInvitationRecord[];
    status: number;
    error?: string;
  }> {
    const cfg = this.resolveLinkedinApiBase();
    if (!cfg.configured) return { ok: true, elements: [], status: 200 };
    try {
      const res = await this.fetchFn(`${cfg.base}/connections`, {
        method: "GET",
        headers: { authorization: cfg.authHeader },
        redirect: "error",
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      const json = await parseJsonBody(res);
      const raw = Array.isArray(json.elements) ? json.elements : [];
      const elements = raw
        .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
        .map((e) => ({
          id: typeof e.id === "string" ? e.id : "",
          handle: typeof e.handle === "string" ? e.handle : "",
          invitee: typeof e.invitee === "string" ? e.invitee : "",
          status: (typeof e.status === "string"
            ? e.status.toLowerCase()
            : "accepted") as LinkedinInvitationRecord["status"],
          updatedAt: typeof e.updatedAt === "string" ? e.updatedAt : undefined,
        }));
      return { ok: res.ok, elements, status: res.status };
    } catch (err) {
      return { ok: false, elements: [], status: 503, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async listLinkedinMessages(handle?: string): Promise<{
    ok: boolean;
    elements: LinkedinMessageRecord[];
    status: number;
    error?: string;
  }> {
    const cfg = this.resolveLinkedinApiBase();
    if (!cfg.configured) return { ok: true, elements: [], status: 200 };
    const qs = handle?.trim() ? `?handle=${encodeURIComponent(handle.trim())}` : "";
    try {
      const res = await this.fetchFn(`${cfg.base}/messages${qs}`, {
        method: "GET",
        headers: { authorization: cfg.authHeader },
        redirect: "error",
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      const json = await parseJsonBody(res);
      const raw = Array.isArray(json.elements)
        ? json.elements
        : Array.isArray(json.messages)
          ? json.messages
          : [];
      const elements = raw
        .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
        .map((e) => ({
          id: typeof e.id === "string" ? e.id : "",
          sender: typeof e.sender === "string" ? e.sender : undefined,
          recipient: typeof e.recipient === "string" ? e.recipient : undefined,
          body: typeof e.body === "string" ? e.body : typeof e.text === "string" ? e.text : undefined,
          createdAt: typeof e.createdAt === "string" ? e.createdAt : undefined,
        }));
      return { ok: res.ok, elements, status: res.status };
    } catch (err) {
      return { ok: false, elements: [], status: 503, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async sendConnectionRequest(input: {
    readonly recipientHandle?: string;
    readonly recipientId?: string;
    readonly note: string;
    readonly campaignId?: string;
    readonly accountId?: string;
    readonly idempotencyKey: string;
  }): Promise<SocialDispatchReceipt> {
    return this.dispatch({
      platform: "linkedin",
      text: input.note.slice(0, 300),
      recipientHandle: input.recipientHandle,
      recipientId: input.recipientId,
      campaignId: input.campaignId,
      accountId: input.accountId,
      isDm: false,
      isConnectionRequest: true,
      idempotencyKey: input.idempotencyKey,
    });
  }

  async listInvitations(opts: {
    readonly status?: string;
    readonly limit?: number;
  } = {}): Promise<{ ok: boolean; status: number; invitations: Array<Record<string, unknown>> }> {
    const mockBase = resolveMockBaseUrl(this.env);
    if (!mockBase) {
      return { ok: true, status: 200, invitations: [] };
    }
    const qs = new URLSearchParams();
    if (opts.status) qs.set("status", opts.status);
    if (opts.limit) qs.set("limit", String(opts.limit));
    const url = `${mockBase}/social/linkedin/v2/invitations${qs.toString() ? `?${qs.toString()}` : ""}`;
    try {
      const res = await this.fetchFn(url, {
        method: "GET",
        headers: { accept: "application/json", authorization: "Bearer mock-token" },
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      const json = await parseJsonBody(res);
      const rawList = Array.isArray(json.invitations)
        ? json.invitations
        : Array.isArray(json.elements)
          ? json.elements
          : [];
      const invitations = rawList.filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === "object"),
      );
      return { ok: res.ok, status: res.status, invitations };
    } catch {
      return { ok: false, status: 503, invitations: [] };
    }
  }

  async withdrawInvitation(
    invitationId: string,
  ): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }> {
    const mockBase = resolveMockBaseUrl(this.env);
    if (!mockBase) {
      return { ok: true, status: 200, data: { id: invitationId, status: "withdrawn", dryRun: true } };
    }
    const url = `${mockBase}/social/linkedin/v2/invitations/${encodeURIComponent(invitationId)}`;
    try {
      const res = await this.fetchFn(url, {
        method: "DELETE",
        headers: { accept: "application/json", authorization: "Bearer mock-token" },
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      const data = await parseJsonBody(res);
      return { ok: res.ok, status: res.status, data };
    } catch {
      return { ok: false, status: 503, data: null };
    }
  }

  async searchPeople(opts: {
    readonly query?: string;
    readonly city?: string;
    readonly company?: string;
    readonly limit?: number;
  } = {}): Promise<{ ok: boolean; status: number; people: Array<Record<string, unknown>> }> {
    const mockBase = resolveMockBaseUrl(this.env);
    if (!mockBase) {
      return { ok: true, status: 200, people: [] };
    }
    const qs = new URLSearchParams();
    if (opts.query) qs.set("q", opts.query);
    if (opts.city) qs.set("city", opts.city);
    if (opts.company) qs.set("company", opts.company);
    if (opts.limit) qs.set("limit", String(opts.limit));
    const url = `${mockBase}/social/linkedin/v2/people${qs.toString() ? `?${qs.toString()}` : ""}`;
    try {
      const res = await this.fetchFn(url, {
        method: "GET",
        headers: { accept: "application/json", authorization: "Bearer mock-token" },
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      const json = await parseJsonBody(res);
      const rawList = Array.isArray(json.people)
        ? json.people
        : Array.isArray(json.elements)
          ? json.elements
          : [];
      const people = rawList.filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === "object"),
      );
      return { ok: res.ok, status: res.status, people };
    } catch {
      return { ok: false, status: 503, people: [] };
    }
  }

  async fetchDatingFeed(
    app: "hinge" | "bumble" | "tinder" | "bumble_bff",
    opts: { readonly city?: string; readonly limit?: number } = {},
  ): Promise<{ ok: boolean; status: number; profiles: Array<Record<string, unknown>> }> {
    const mockBase = resolveMockBaseUrl(this.env);
    if (!mockBase) {
      return { ok: true, status: 200, profiles: [] };
    }
    const qs = new URLSearchParams();
    if (opts.city) qs.set("city", opts.city);
    if (opts.limit) qs.set("limit", String(opts.limit));
    const slug = datingMockSlug(app);
    const url = `${mockBase}/dating/${slug}/v1/feed${qs.toString() ? `?${qs.toString()}` : ""}`;
    try {
      const res = await this.fetchFn(url, {
        method: "GET",
        headers: { accept: "application/json", authorization: "Bearer mock-token" },
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      const json = await parseJsonBody(res);
      const rawList = Array.isArray(json.profiles)
        ? json.profiles
        : Array.isArray(json.results)
          ? json.results
          : [];
      const profiles = rawList.filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === "object"),
      );
      return { ok: res.ok, status: res.status, profiles };
    } catch {
      return { ok: false, status: 503, profiles: [] };
    }
  }
}
