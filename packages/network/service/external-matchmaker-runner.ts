import {
  ADULT_AGE,
  buildAutonomousMatchmakerOpenerScript,
  buildAutonomousWarmInviteScript,
  buildMemberExternalProbeScript,
  canBeMatched,
  canInviteExternalProspectToNetwork,
  CityMatchmakerRegistry,
  computeProspectHmacHash,
  containsUrlOrBrandSpam,
  DAY,
  DEFAULT_MATCHMAKER_REGISTRY,
  detectExternalPromptInjection,
  devMockServicesBaseUrl,
  evaluateContactExternalProspect,
  ExternalProspectCache,
  getCity,
  hasExplicitAiMatchmakerDisclosure,
  HOUR,
  isMinor,
  LeakGuard,
  parseExternalProspectReply,
  personaStatusToCoreCode,
  prospectConsentSingleOnly,
  RealClock,
  recruitingChannelToProspectPlatform,
  resolvePublicHttpsUrl,
  scoreExternalProspect,
  transitionSourcingTicket,
  validateMatchmakerOutboundScript,
  type AppId,
  type City,
  type CityId,
  type Clock,
  type ExternalProspectRecord,
  type ExternalRecruitingChannel,
  type ExternalSourcingState,
  type ExternalSourcingTicket,
  type InviteExternalProspectInput,
  type MatchmakerPersona,
  type MemberGender,
  type MemberId,
} from "@thenetwork/core";
import { isProduction, platformEnv } from "@thenetwork/platform/env";
import { isBridgeDigestSuppressed } from "./gtm-bridge.ts";
import type { PgMeetupStore, SuppressionReason } from "./meetup-store.ts";

export type { ExternalRecruitingChannel };

const DEV_PROSPECT_HMAC_FALLBACK = "dev-only-external-matchmaker-hmac-key-v1";

const PRE_CONTACT_SCAM_EXTRA_RE =
  /\b(?:western\s+union|wire\s+transfer|send\s+a\s+deposit|upfront\s+(?:fee|deposit)|zelle\s+before|urgent\s+cash\s+only|keys\s+mailed|usdt\s+trading|crypto\s+doubling|vip\s+crypto|move\s+off-app\s+to\s+telegram|gift\s+card|mobile\s+check|buy\s+equipment\s+upfront|whatsapp\s*\+?\d|telegram\s*@|bit\.ly\/|book\s+a\s+demo\s+on\s+my\s+calendly|guaranteed\s+10x)\b/i;

const CITY_LOCATION_LABELS: Readonly<Record<string, string>> = {
  nyc: "New York",
  sf: "San Francisco",
  la: "Los Angeles",
  chicago: "Chicago",
  miami: "Miami",
  austin: "Austin",
  london: "London",
};

const DEFAULT_CHANNELS_BY_APP: Readonly<Record<AppId, readonly ExternalRecruitingChannel[]>> = {
  love: ["hinge", "bumble", "tinder"],
  career: ["upwork", "ycombinator", "linkedin"],
  ntwrk: ["craigslist", "fb-marketplace"],
  friendship: ["bumble-bff", "linkedin"],
};

export function isAutonomousExternalMatchmakerEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export class SyntheticProspectSimulationForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyntheticProspectSimulationForbiddenError";
  }
}

/**
 * Fail-closed guard governing whether `allowSyntheticProspectSimulation: true` may
 * synthesize prospect qualification replies, member approvals/meetups, or `conv_*`
 * conversions when external hooks are omitted. Strictly requires `SIMULATION_MODE === "1"`
 * and always refuses `production` / `staging` environments.
 */
export function isSyntheticProspectSimulationAllowed(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (isProduction(env)) return false;
  if (platformEnv(env) === "staging") return false;
  return env.SIMULATION_MODE === "1";
}

export interface SparseMemberSourcingRequest {
  readonly ticketId?: string;
  readonly appId: AppId;
  readonly city: City;
  readonly memberId: MemberId;
  readonly memberFirstName?: string;
  readonly memberAge: number;
  readonly memberGender?: MemberGender;
  readonly memberSeeks?: readonly MemberGender[];
  readonly neighborhood?: string;
  readonly interests?: readonly string[];
  readonly dealbreakers?: readonly string[];
  readonly goal?: string;
  /** Optional explicit list of platforms to scout; defaults by `appId`. */
  readonly channels?: readonly ExternalRecruitingChannel[];
  /** Optional keyword/skill query forwarded to platform adapters. */
  readonly query?: string;
  readonly initialState?: ExternalSourcingState;
  readonly assignedPersonaId?: string;
}

export interface ScoutedExternalCandidate {
  readonly channel: ExternalRecruitingChannel;
  readonly platformCandidateId: string;
  readonly externalHandle: string;
  readonly firstName: string;
  readonly statedAge: number | null;
  readonly gender: MemberGender;
  readonly city: City;
  readonly neighborhood: string;
  readonly bioText: string;
  readonly promptDetail?: string;
  readonly interests: readonly string[];
  readonly externalUrl?: string;
  readonly contactEmail?: string;
  readonly mutualLike?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ExternalPlatformOutreachResult {
  readonly ok: boolean;
  readonly channel: ExternalRecruitingChannel;
  readonly externalThreadId?: string;
  readonly externalMessageId?: string;
  readonly matched?: boolean;
  readonly replyText?: string;
  readonly status?: number;
  readonly error?: string;
}

export interface ExternalAdapterContext {
  readonly clock: Clock;
  readonly env: Record<string, string | undefined>;
  readonly fetchImpl: typeof fetch;
  readonly persona: MatchmakerPersona;
}

export interface ExternalPlatformAdapter {
  readonly channel: ExternalRecruitingChannel;
  readonly supportedApps: readonly AppId[];
  scout(req: SparseMemberSourcingRequest, ctx: ExternalAdapterContext): Promise<ScoutedExternalCandidate[]>;
  sendOutreach(
    candidate: ScoutedExternalCandidate,
    message: string,
    req: SparseMemberSourcingRequest,
    ctx: ExternalAdapterContext,
  ): Promise<ExternalPlatformOutreachResult>;
  sendFollowup?(
    threadId: string,
    candidate: ScoutedExternalCandidate,
    message: string,
    ctx: ExternalAdapterContext,
  ): Promise<ExternalPlatformOutreachResult>;
  disengage?(
    threadId: string,
    candidate: ScoutedExternalCandidate,
    reason: string,
    ctx: ExternalAdapterContext,
  ): Promise<void>;
}

export interface ExternalMatchmakerAttributionRecord {
  readonly ticketId: string;
  readonly appId: AppId;
  readonly city: City;
  readonly channel: ExternalRecruitingChannel;
  readonly referrerMemberId: MemberId;
  readonly personaId: string;
  readonly prospectDedupeHash: string;
  readonly convertedMemberId?: string;
  readonly inviteSentAtMs?: number;
  readonly convertedAtMs?: number;
  readonly outcome: "converted" | "warm_invited" | "qualified" | "declined" | "suppressed" | "blocked";
  readonly utmSource: string;
  readonly utmMedium: "external_matchmaker";
  readonly utmCampaign: string;
}

export interface RunnerSourcingTicketRecord {
  readonly ticketId: string;
  readonly appId: AppId;
  readonly city: City;
  readonly memberId: MemberId;
  readonly personaId: string;
  readonly channel?: ExternalRecruitingChannel;
  readonly candidateId?: string;
  readonly candidateFirstName?: string;
  readonly dedupeHash?: string;
  readonly state: ExternalSourcingState;
  readonly stateHistory: readonly ExternalSourcingState[];
  readonly outreachMessage?: string;
  readonly replyText?: string;
  readonly memberProbeMessage?: string;
  readonly warmInviteMessage?: string;
  readonly externalThreadId?: string;
  readonly offAppSmsOptedIn: boolean;
  readonly converted: boolean;
  readonly convertedMemberId?: string;
  readonly closedReason?: string;
  readonly attribution?: ExternalMatchmakerAttributionRecord;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export type ExternalMatchmakerBlockReason =
  | "runner_disabled"
  | "minor_member_blocked"
  | "minor_prospect_blocked"
  | "minor_cue_in_bio"
  | "minor_reply_detected"
  | "scam_or_spam_bio"
  | "prompt_injection_detected"
  | "stop_opt_out_tombstoned"
  | "suppressed_tombstone"
  | "missing_ai_disclosure"
  | "unsolicited_link_spam_blocked"
  | "contact_policy_refused"
  | "prospect_reply_not_accepted"
  | "rate_limit_exceeded"
  | "daily_cap_exceeded"
  | "persona_suspended"
  | "quality_gate_failed"
  | "platform_error";

export interface ExternalMatchmakerBlockedEvent {
  readonly reason: ExternalMatchmakerBlockReason;
  readonly channel?: ExternalRecruitingChannel;
  readonly candidateId?: string;
  readonly memberId?: MemberId;
  readonly ticketId?: string;
  readonly detail?: string;
  readonly timestampMs: number;
}

export interface ProspectQualificationContext {
  readonly ticket: RunnerSourcingTicketRecord;
  readonly candidate: ScoutedExternalCandidate;
  readonly outreachMessage: string;
  readonly platformReplyText?: string;
}

export interface ProspectQualificationDecision {
  readonly replyText: string;
  readonly confirmedAge?: number;
  readonly phoneE164?: string;
  readonly acceptsNetworkSignup?: boolean;
}

export interface MemberPairApprovalContext {
  readonly ticket: RunnerSourcingTicketRecord;
  readonly candidate: ScoutedExternalCandidate;
  readonly probeText: string;
}

export interface MemberPairApprovalDecision {
  readonly approved: boolean;
  readonly meetupCompleted?: boolean;
  readonly memberQualityPositive?: boolean;
  readonly memberVouchedForOthers?: boolean;
  readonly safetyOrRedFlag?: boolean;
  readonly catfishOrAgeMismatch?: boolean;
}

export interface ProspectConversionContext {
  readonly ticket: RunnerSourcingTicketRecord;
  readonly candidate: ScoutedExternalCandidate;
  readonly warmInviteMessage: string;
  readonly phoneE164?: string;
}

export interface ProspectConversionDecision {
  readonly converted: boolean;
  readonly memberId?: string;
}

export interface ExternalMatchmakerTickOptions {
  readonly requests: readonly SparseMemberSourcingRequest[];
  /** Explicit override allowing direct programmatic ticks when `NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS` is unset. */
  readonly force?: boolean;
  /**
   * Explicit simulation-only opt-in permitting synthetic prospect replies, synthetic member
   * reviews/meetups, and synthetic `conv_*` conversions when external hooks are omitted.
   * Requires `env.SIMULATION_MODE === "1"` (and never `production`/`staging`); otherwise throws
   * `SyntheticProspectSimulationForbiddenError`. Defaults to `false` (fail-closed).
   */
  readonly allowSyntheticProspectSimulation?: boolean;
  /** Maximum tickets processed in this tick (defaults to all requests up to 50). */
  readonly maxTickets?: number;
  /** Optional custom outreach script builder (still strictly validated for disclosure & zero link spam). */
  readonly buildOutreachDraft?: (
    req: SparseMemberSourcingRequest,
    candidate: ScoutedExternalCandidate,
    persona: MatchmakerPersona,
  ) => string;
  /** Optional hook producing the external prospect's qualification reply (parsed fail-closed). */
  readonly onQualifyProspect?: (
    ctx: ProspectQualificationContext,
  ) => Promise<ProspectQualificationDecision> | ProspectQualificationDecision;
  /** Optional hook resolving the waiting member's probe decision & meetup feedback. */
  readonly onMemberReview?: (
    ctx: MemberPairApprovalContext,
  ) => Promise<MemberPairApprovalDecision> | MemberPairApprovalDecision;
  /** Optional hook invoked when a warm invite converts into a Network member signup. */
  readonly onProspectConvert?: (
    ctx: ProspectConversionContext,
  ) => Promise<ProspectConversionDecision> | ProspectConversionDecision;
  /** Optional hook receiving every structured attribution/conversion record. */
  readonly onAttribution?: (record: ExternalMatchmakerAttributionRecord) => Promise<void> | void;
}

export interface ExternalMatchmakerTickResult {
  readonly enabled: boolean;
  readonly ticketsProcessed: number;
  readonly channelsScouted: readonly ExternalRecruitingChannel[];
  readonly prospectsScouted: number;
  readonly outreachSent: number;
  readonly qualifiedCount: number;
  readonly memberProbedCount: number;
  readonly warmInvitesSent: number;
  readonly conversionsRecorded: number;
  readonly tombstonesCreated: number;
  readonly blocked: readonly ExternalMatchmakerBlockedEvent[];
  readonly tickets: readonly RunnerSourcingTicketRecord[];
  readonly attributions: readonly ExternalMatchmakerAttributionRecord[];
}

export interface ExternalMatchmakerRunnerOptions {
  readonly clock?: Clock;
  readonly env?: Record<string, string | undefined>;
  readonly fetchImpl?: typeof fetch;
  readonly meetup?: PgMeetupStore | null;
  readonly registry?: CityMatchmakerRegistry;
  readonly prospectCache?: ExternalProspectCache;
  readonly hmacSecret?: string;
  readonly platformPhoneHash?: (phoneE164: string) => string;
  readonly adapters?: readonly ExternalPlatformAdapter[];
  readonly perPlatformHourlyLimit?: number;
  readonly perPlatformDailyCap?: number;
  readonly totalDailyCap?: number;
  readonly log?: (line: string) => void;
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

function resolveCredentialBaseUrl(
  override: string | undefined,
  env: Record<string, string | undefined>,
): string | undefined {
  const validated = resolvePublicHttpsUrl(override, { allowDevLoopback: true, env });
  if (!validated) return undefined;
  const parsed = new URL(validated);
  if (parsed.search || parsed.hash) return undefined;
  return stripTrailingSlashes(validated);
}

function parsePositiveIntEnv(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeGender(raw: unknown): MemberGender {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "woman" || s === "female") return "woman";
  if (s === "man" || s === "male") return "man";
  if (s === "nonbinary" || s === "non-binary" || s === "nb") return "nonbinary";
  return "unknown";
}

function extractFirstName(raw: string, fallback: string): string {
  const first = raw.trim().split(/\s+/)[0] ?? "";
  return first || fallback;
}

function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

// ============================================================================
// Built-In Real HTTP Platform Adapters (routed zero-egress via twin-fetch)
// ============================================================================

export class LoveTwinAdapter implements ExternalPlatformAdapter {
  readonly channel: "hinge" | "bumble" | "tinder" | "bumble-bff";
  readonly supportedApps: readonly AppId[];
  private readonly explicitBaseUrl?: string;

  constructor(
    channel: "hinge" | "bumble" | "tinder" | "bumble-bff",
    opts: { readonly baseUrl?: string } = {},
  ) {
    this.channel = channel;
    this.supportedApps = channel === "bumble-bff" ? ["friendship", "ntwrk"] : ["love"];
    this.explicitBaseUrl = opts.baseUrl;
  }

  private resolveBaseUrl(env: Record<string, string | undefined>): string | null {
    if (this.explicitBaseUrl?.trim()) {
      return resolveCredentialBaseUrl(this.explicitBaseUrl.trim(), env) ?? null;
    }
    const mockRoot = devMockServicesBaseUrl(env);
    if (mockRoot) {
      return `${stripTrailingSlashes(mockRoot)}/love/${this.channel}/v1`;
    }
    return null;
  }

  async scout(req: SparseMemberSourcingRequest, ctx: ExternalAdapterContext): Promise<ScoutedExternalCandidate[]> {
    const base = this.resolveBaseUrl(ctx.env);
    if (!base) return [];
    const res = await ctx.fetchImpl(`${base}/profiles?city=${encodeURIComponent(req.city)}`, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      profiles?: Array<{
        id: string;
        firstName?: string;
        age?: number;
        gender?: string;
        city?: string;
        neighborhood?: string;
        bio?: string;
        prompts?: Array<{ id?: string; question?: string; answer?: string }>;
        interests?: string[];
        mutualLike?: boolean;
        groupName?: string;
      }>;
    };
    const out: ScoutedExternalCandidate[] = [];
    for (const p of data.profiles ?? []) {
      const promptLines = (p.prompts ?? [])
        .map((pr) => `${pr.question ?? ""} ${pr.answer ?? ""}`.trim())
        .filter(Boolean);
      const bioText = [p.bio ?? "", ...promptLines].filter(Boolean).join(" | ");
      const firstPromptAnswer = p.prompts?.[0]?.answer?.trim();
      out.push({
        channel: this.channel,
        platformCandidateId: p.id,
        externalHandle: `${this.channel}:${p.id}`,
        firstName: extractFirstName(p.firstName ?? "", "there"),
        statedAge: typeof p.age === "number" && Number.isFinite(p.age) ? p.age : null,
        gender: normalizeGender(p.gender),
        city: (p.city?.trim().toLowerCase() as City) || req.city,
        neighborhood: p.neighborhood ?? "",
        bioText,
        promptDetail: p.groupName ?? p.interests?.[0] ?? firstPromptAnswer?.slice(0, 48),
        interests: Array.isArray(p.interests) ? p.interests.map(String) : [],
        mutualLike: p.mutualLike,
        metadata: {
          promptId: p.prompts?.[0]?.id,
          groupName: p.groupName,
        },
      });
    }
    return out;
  }

  async sendOutreach(
    candidate: ScoutedExternalCandidate,
    message: string,
    _req: SparseMemberSourcingRequest,
    ctx: ExternalAdapterContext,
  ): Promise<ExternalPlatformOutreachResult> {
    const base = this.resolveBaseUrl(ctx.env);
    if (!base) {
      return { ok: false, channel: this.channel, error: "love_base_url_unconfigured" };
    }
    const promptId = typeof candidate.metadata?.promptId === "string" ? candidate.metadata.promptId : undefined;
    const likeRes = await ctx.fetchImpl(`${base}/like/${encodeURIComponent(candidate.platformCandidateId)}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        direction: "like",
        ...(promptId ? { promptId } : {}),
        comment: message,
      }),
    });
    if (!likeRes.ok) {
      return { ok: false, channel: this.channel, status: likeRes.status, error: `like_http_${likeRes.status}` };
    }
    const likeBody = (await likeRes.json()) as {
      matched?: boolean;
      match?: { id: string; expired?: boolean } | null;
      like?: { id: string };
    };
    if (!likeBody.matched || !likeBody.match?.id) {
      return {
        ok: true,
        channel: this.channel,
        matched: false,
        externalMessageId: likeBody.like?.id,
        status: likeRes.status,
      };
    }
    if (likeBody.match.expired) {
      return {
        ok: false,
        channel: this.channel,
        externalThreadId: likeBody.match.id,
        error: "match_expired",
      };
    }
    const msgRes = await ctx.fetchImpl(`${base}/matches/${encodeURIComponent(likeBody.match.id)}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ text: message, autoReply: true }),
    });
    if (!msgRes.ok) {
      return {
        ok: false,
        channel: this.channel,
        externalThreadId: likeBody.match.id,
        status: msgRes.status,
        error: `message_http_${msgRes.status}`,
      };
    }
    const msgBody = (await msgRes.json()) as {
      message?: { id: string };
      reply?: { id: string; text: string } | null;
    };
    return {
      ok: true,
      channel: this.channel,
      externalThreadId: likeBody.match.id,
      externalMessageId: msgBody.message?.id ?? likeBody.like?.id,
      matched: true,
      replyText: msgBody.reply?.text,
      status: msgRes.status,
    };
  }

  async sendFollowup(
    threadId: string,
    _candidate: ScoutedExternalCandidate,
    message: string,
    ctx: ExternalAdapterContext,
  ): Promise<ExternalPlatformOutreachResult> {
    const base = this.resolveBaseUrl(ctx.env);
    if (!base) {
      return { ok: false, channel: this.channel, externalThreadId: threadId, error: "love_base_url_unconfigured" };
    }
    const res = await ctx.fetchImpl(`${base}/matches/${encodeURIComponent(threadId)}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ text: message, autoReply: true }),
    });
    if (!res.ok) {
      return { ok: false, channel: this.channel, externalThreadId: threadId, status: res.status, error: `followup_http_${res.status}` };
    }
    const body = (await res.json()) as { message?: { id: string }; reply?: { text: string } | null };
    return {
      ok: true,
      channel: this.channel,
      externalThreadId: threadId,
      externalMessageId: body.message?.id,
      matched: true,
      replyText: body.reply?.text,
      status: res.status,
    };
  }

  async disengage(
    threadId: string,
    _candidate: ScoutedExternalCandidate,
    _reason: string,
    ctx: ExternalAdapterContext,
  ): Promise<void> {
    const base = this.resolveBaseUrl(ctx.env);
    if (!base) return;
    await ctx.fetchImpl(`${base}/matches/${encodeURIComponent(threadId)}/unmatch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    }).catch(() => {});
  }
}

export class UpworkTwinAdapter implements ExternalPlatformAdapter {
  readonly channel = "upwork" as const;
  readonly supportedApps: readonly AppId[] = ["career"];

  private resolveBaseUrl(env: Record<string, string | undefined>): string {
    const override = resolveCredentialBaseUrl(env.UPWORK_API_BASE_URL, env);
    if (override) return `${override}/v1`;
    const mockRoot = devMockServicesBaseUrl(env);
    if (mockRoot) return `${mockRoot}/exchange/upwork/v1`;
    return "https://api.upwork.com/api/v1";
  }

  async scout(req: SparseMemberSourcingRequest, ctx: ExternalAdapterContext): Promise<ScoutedExternalCandidate[]> {
    const base = this.resolveBaseUrl(ctx.env);
    const q = req.query?.trim();
    const fetchJobs = async (queryStr?: string) => {
      const qs = new URLSearchParams({ city: req.city });
      if (queryStr) qs.set("q", queryStr);
      const res = await ctx.fetchImpl(`${base}/jobs?${qs.toString()}`, {
        method: "GET",
        redirect: "error",
        headers: {
          accept: "application/json",
          ...(ctx.env.UPWORK_API_TOKEN ? { authorization: `Bearer ${ctx.env.UPWORK_API_TOKEN}` } : {}),
        },
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        jobs?: Array<{
          id: string;
          city?: string;
          title?: string;
          description?: string;
          category?: string;
          budgetCents?: number;
          clientName?: string;
          skills?: string[];
          url?: string;
        }>;
      };
      return data.jobs ?? [];
    };

    let jobs = await fetchJobs(q);
    if (jobs.length === 0 && q) jobs = await fetchJobs(undefined);
    return jobs.map((job) => ({
      channel: "upwork" as const,
      platformCandidateId: job.id,
      externalHandle: `upwork:${job.id}`,
      firstName: extractFirstName(job.clientName ?? "Client", "there"),
      statedAge: null,
      gender: "unknown" as const,
      city: (job.city?.trim().toLowerCase() as City) || req.city,
      neighborhood: "",
      bioText: `${job.title ?? ""} — ${job.description ?? ""}`.trim(),
      promptDetail: job.title?.slice(0, 48),
      interests: Array.isArray(job.skills) ? job.skills.map(String) : [],
      externalUrl: job.url,
      metadata: {
        budgetCents: job.budgetCents ?? 50_000,
        category: job.category,
        clientName: job.clientName,
      },
    }));
  }

  async sendOutreach(
    candidate: ScoutedExternalCandidate,
    message: string,
    _req: SparseMemberSourcingRequest,
    ctx: ExternalAdapterContext,
  ): Promise<ExternalPlatformOutreachResult> {
    const base = this.resolveBaseUrl(ctx.env);
    const bidCents = typeof candidate.metadata?.budgetCents === "number" ? candidate.metadata.budgetCents : 50_000;
    const res = await ctx.fetchImpl(`${base}/proposals`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(ctx.env.UPWORK_API_TOKEN ? { authorization: `Bearer ${ctx.env.UPWORK_API_TOKEN}` } : {}),
      },
      body: JSON.stringify({
        jobId: candidate.platformCandidateId,
        freelancerName: `${ctx.persona.firstName} (AI Matchmaker)`,
        freelancerEmail: `${ctx.persona.id}@matchmaker.local`,
        coverLetter: message,
        bidCents,
      }),
    });
    if (!res.ok) {
      return { ok: false, channel: "upwork", status: res.status, error: `upwork_proposal_http_${res.status}` };
    }
    const body = (await res.json()) as { proposal?: { id: string } };
    return {
      ok: true,
      channel: "upwork",
      externalThreadId: body.proposal?.id,
      externalMessageId: body.proposal?.id,
      matched: true,
      status: res.status,
    };
  }

  async sendFollowup(
    threadId: string,
    _candidate: ScoutedExternalCandidate,
    _message: string,
    ctx: ExternalAdapterContext,
  ): Promise<ExternalPlatformOutreachResult> {
    const base = this.resolveBaseUrl(ctx.env);
    const res = await ctx.fetchImpl(`${base}/proposals/${encodeURIComponent(threadId)}/award`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(ctx.env.UPWORK_API_TOKEN ? { authorization: `Bearer ${ctx.env.UPWORK_API_TOKEN}` } : {}),
      },
      body: JSON.stringify({}),
    });
    return {
      ok: res.ok,
      channel: "upwork",
      externalThreadId: threadId,
      matched: res.ok,
      status: res.status,
      ...(res.ok ? {} : { error: `upwork_award_http_${res.status}` }),
    };
  }
}

export class YCombinatorTwinAdapter implements ExternalPlatformAdapter {
  readonly channel = "ycombinator" as const;
  readonly supportedApps: readonly AppId[] = ["career"];

  private resolveBaseUrl(env: Record<string, string | undefined>): string {
    const override = resolveCredentialBaseUrl(env.YC_API_BASE_URL, env);
    if (override) return `${override}/v1`;
    const mockRoot = devMockServicesBaseUrl(env);
    if (mockRoot) return `${mockRoot}/jobs/yc/v1`;
    return "https://api.ycombinator.com/v1";
  }

  async scout(req: SparseMemberSourcingRequest, ctx: ExternalAdapterContext): Promise<ScoutedExternalCandidate[]> {
    const base = this.resolveBaseUrl(ctx.env);
    const q = req.query?.trim();
    const fetchCofounders = async (queryStr?: string) => {
      const qs = new URLSearchParams({ city: req.city });
      if (queryStr) qs.set("q", queryStr);
      const res = await ctx.fetchImpl(`${base}/cofounders?${qs.toString()}`, {
        method: "GET",
        redirect: "error",
        headers: {
          accept: "application/json",
          ...(ctx.env.YC_API_TOKEN ? { authorization: `Bearer ${ctx.env.YC_API_TOKEN}` } : {}),
        },
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        cofounders?: Array<{
          id: string;
          city?: string;
          name?: string;
          role?: string;
          lookingFor?: string;
          domain?: string;
          bio?: string;
          skills?: string[];
          url?: string;
        }>;
      };
      return data.cofounders ?? [];
    };

    let cofounders = await fetchCofounders(q);
    if (cofounders.length === 0 && q) cofounders = await fetchCofounders(undefined);
    return cofounders.map((c) => ({
      channel: "ycombinator" as const,
      platformCandidateId: c.id,
      externalHandle: `yc:${c.id}`,
      firstName: extractFirstName(c.name ?? "Founder", "there"),
      statedAge: null,
      gender: "unknown" as const,
      city: (c.city?.trim().toLowerCase() as City) || req.city,
      neighborhood: "",
      bioText: `${c.role ?? ""} (${c.domain ?? ""}) — ${c.bio ?? ""}`.trim(),
      promptDetail: c.domain?.slice(0, 48) ?? c.role,
      interests: Array.isArray(c.skills) ? c.skills.map(String) : [],
      externalUrl: c.url,
      metadata: {
        role: c.role,
        lookingFor: c.lookingFor,
        domain: c.domain,
      },
    }));
  }

  async sendOutreach(
    candidate: ScoutedExternalCandidate,
    message: string,
    _req: SparseMemberSourcingRequest,
    ctx: ExternalAdapterContext,
  ): Promise<ExternalPlatformOutreachResult> {
    const base = this.resolveBaseUrl(ctx.env);
    const res = await ctx.fetchImpl(`${base}/intros`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(ctx.env.YC_API_TOKEN ? { authorization: `Bearer ${ctx.env.YC_API_TOKEN}` } : {}),
      },
      body: JSON.stringify({
        targetKind: "cofounder",
        targetId: candidate.platformCandidateId,
        senderName: `${ctx.persona.firstName} (AI Matchmaker)`,
        senderEmail: `${ctx.persona.id}@matchmaker.local`,
        note: message,
      }),
    });
    if (!res.ok) {
      return { ok: false, channel: "ycombinator", status: res.status, error: `yc_intro_http_${res.status}` };
    }
    const body = (await res.json()) as { intro?: { id: string } };
    return {
      ok: true,
      channel: "ycombinator",
      externalThreadId: body.intro?.id,
      externalMessageId: body.intro?.id,
      matched: true,
      status: res.status,
    };
  }

  async sendFollowup(
    threadId: string,
    _candidate: ScoutedExternalCandidate,
    _message: string,
    ctx: ExternalAdapterContext,
  ): Promise<ExternalPlatformOutreachResult> {
    const base = this.resolveBaseUrl(ctx.env);
    const res = await ctx.fetchImpl(`${base}/intros/${encodeURIComponent(threadId)}/accept`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(ctx.env.YC_API_TOKEN ? { authorization: `Bearer ${ctx.env.YC_API_TOKEN}` } : {}),
      },
      body: JSON.stringify({}),
    });
    return {
      ok: res.ok,
      channel: "ycombinator",
      externalThreadId: threadId,
      matched: res.ok,
      status: res.status,
      ...(res.ok ? {} : { error: `yc_accept_http_${res.status}` }),
    };
  }
}

export class ExchangeTwinAdapter implements ExternalPlatformAdapter {
  readonly channel: "craigslist" | "fb-marketplace";
  readonly supportedApps: readonly AppId[] = ["ntwrk"];

  constructor(channel: "craigslist" | "fb-marketplace") {
    this.channel = channel;
  }

  private resolveBaseUrl(env: Record<string, string | undefined>): string | null {
    const mockRoot = devMockServicesBaseUrl(env);
    if (mockRoot) {
      return `${stripTrailingSlashes(mockRoot)}/exchange`;
    }
    return null;
  }

  async scout(req: SparseMemberSourcingRequest, ctx: ExternalAdapterContext): Promise<ScoutedExternalCandidate[]> {
    const base = this.resolveBaseUrl(ctx.env);
    if (!base) return [];
    const targetUrl = this.channel === "craigslist"
      ? `${base}/craigslist/${encodeURIComponent(req.city)}`
      : `${base}/fb-marketplace/v1/items?city=${encodeURIComponent(req.city)}`;
    const res = await ctx.fetchImpl(targetUrl, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      listings?: Array<{
        id: string;
        city?: string;
        title?: string;
        summary?: string;
        neighborhood?: string;
        priceCents?: number;
        contactEmail?: string;
        url?: string;
        tags?: string[];
      }>;
      items?: Array<{
        id: string;
        city?: string;
        title?: string;
        summary?: string;
        neighborhood?: string;
        priceCents?: number;
        contactEmail?: string;
        url?: string;
        tags?: string[];
      }>;
    };
    const rawItems = this.channel === "craigslist" ? (data.listings ?? []) : (data.items ?? []);
    return rawItems.map((item) => ({
      channel: this.channel,
      platformCandidateId: item.id,
      externalHandle: `${this.channel}:${item.id}`,
      firstName: "neighbor",
      statedAge: null,
      gender: "unknown" as const,
      city: (item.city?.trim().toLowerCase() as City) || req.city,
      neighborhood: item.neighborhood ?? "",
      bioText: `${item.title ?? ""} — ${item.summary ?? ""}`.trim(),
      promptDetail: item.title?.slice(0, 48),
      interests: Array.isArray(item.tags) ? item.tags.map(String) : [],
      externalUrl: item.url,
      contactEmail: item.contactEmail,
      metadata: {
        priceCents: item.priceCents ?? 0,
      },
    }));
  }

  async sendOutreach(
    candidate: ScoutedExternalCandidate,
    message: string,
    _req: SparseMemberSourcingRequest,
    ctx: ExternalAdapterContext,
  ): Promise<ExternalPlatformOutreachResult> {
    const base = this.resolveBaseUrl(ctx.env);
    if (!base) {
      return { ok: false, channel: this.channel, error: "exchange_base_url_unconfigured" };
    }
    if (this.channel === "craigslist") {
      const res = await ctx.fetchImpl(`${base}/craigslist/reply/${encodeURIComponent(candidate.platformCandidateId)}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          name: `${ctx.persona.firstName} (AI Matchmaker)`,
          email: `${ctx.persona.id}@matchmaker.local`,
          message,
        }),
      });
      if (!res.ok) {
        return { ok: false, channel: this.channel, status: res.status, error: `craigslist_reply_http_${res.status}` };
      }
      const body = (await res.json()) as { reply?: { id: string }; relayEmailId?: string };
      return {
        ok: true,
        channel: this.channel,
        externalThreadId: body.reply?.id,
        externalMessageId: body.relayEmailId ?? body.reply?.id,
        matched: true,
        status: res.status,
      };
    }

    const res = await ctx.fetchImpl(`${base}/fb-marketplace/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        listingId: candidate.platformCandidateId,
        name: `${ctx.persona.firstName} (AI Matchmaker)`,
        email: `${ctx.persona.id}@matchmaker.local`,
        message,
      }),
    });
    if (!res.ok) {
      return { ok: false, channel: this.channel, status: res.status, error: `fbm_message_http_${res.status}` };
    }
    const body = (await res.json()) as { message?: { id: string } };
    return {
      ok: true,
      channel: this.channel,
      externalThreadId: body.message?.id,
      externalMessageId: body.message?.id,
      matched: true,
      status: res.status,
    };
  }

  async sendFollowup(
    threadId: string,
    _candidate: ScoutedExternalCandidate,
    message: string,
    ctx: ExternalAdapterContext,
  ): Promise<ExternalPlatformOutreachResult> {
    const base = this.resolveBaseUrl(ctx.env);
    if (!base) return { ok: false, channel: this.channel, error: "exchange_base_url_unconfigured" };
    const res = await ctx.fetchImpl(`${base}/${this.channel}/v1/actions/${encodeURIComponent(threadId)}/accept`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ replyText: message }),
    });
    return {
      ok: res.ok,
      channel: this.channel,
      externalThreadId: threadId,
      matched: res.ok,
      status: res.status,
      ...(res.ok ? {} : { error: `exchange_accept_http_${res.status}` }),
    };
  }
}

export class LinkedInTwinAdapter implements ExternalPlatformAdapter {
  readonly channel = "linkedin" as const;
  readonly supportedApps: readonly AppId[] = ["career", "friendship", "ntwrk"];

  private resolveLinkedInBase(env: Record<string, string | undefined>): string {
    const mockRoot = devMockServicesBaseUrl(env);
    if (mockRoot) {
      return `${stripTrailingSlashes(mockRoot)}/social/linkedin`;
    }
    return "https://api.linkedin.com";
  }

  private resolveApolloBase(env: Record<string, string | undefined>): string {
    const mockRoot = devMockServicesBaseUrl(env);
    if (mockRoot) {
      return `${stripTrailingSlashes(mockRoot)}/apollo/api/v1`;
    }
    return "https://api.apollo.io/api/v1";
  }

  async scout(req: SparseMemberSourcingRequest, ctx: ExternalAdapterContext): Promise<ScoutedExternalCandidate[]> {
    const liBase = this.resolveLinkedInBase(ctx.env);
    const meRes = await ctx.fetchImpl(`${liBase}/v2/me`, {
      method: "GET",
      headers: {
        accept: "application/json",
        "x-mock-account": ctx.persona.id,
      },
    });
    if (!meRes.ok) return [];

    const apolloKey = ctx.env.APOLLO_API_KEY?.trim();
    if (!apolloKey) return [];
    const apolloBase = this.resolveApolloBase(ctx.env);
    const cityLabel = CITY_LOCATION_LABELS[req.city] ?? getCity(req.city)?.name ?? req.city;
    const searchRes = await ctx.fetchImpl(`${apolloBase}/mixed_people/search`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-api-key": apolloKey,
      },
      body: JSON.stringify({
        person_locations: [cityLabel],
        per_page: 10,
      }),
    });
    if (!searchRes.ok) return [];
    const data = (await searchRes.json()) as {
      people?: Array<{
        id: string;
        first_name?: string;
        name?: string;
        title?: string;
        headline?: string;
        email?: string;
        linkedin_url?: string;
        city?: string;
        organization?: { name?: string; industry?: string };
      }>;
    };
    return (data.people ?? []).map((p) => {
      const slug = p.linkedin_url?.split("/in/")[1]?.replace(/\/+$/, "") || p.id;
      return {
        channel: "linkedin" as const,
        platformCandidateId: p.id,
        externalHandle: `urn:li:person:${slug}`,
        firstName: extractFirstName(p.first_name ?? p.name ?? "there", "there"),
        statedAge: null,
        gender: "unknown" as const,
        city: req.city,
        neighborhood: p.city ?? "",
        bioText: `${p.headline ?? p.title ?? ""} ${p.organization?.industry ?? ""}`.trim(),
        promptDetail: p.title?.slice(0, 48) ?? p.organization?.industry,
        interests: [p.title ?? "", p.organization?.industry ?? ""].map((s) => s.trim().toLowerCase()).filter(Boolean),
        externalUrl: p.linkedin_url,
        contactEmail: p.email,
      };
    });
  }

  private async postLinkedInMessage(
    liBase: string,
    recipient: string,
    message: string,
    ctx: ExternalAdapterContext,
  ): Promise<Response> {
    const send = (inmail: boolean) =>
      ctx.fetchImpl(`${liBase}/v2/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "x-mock-account": ctx.persona.id,
        },
        body: JSON.stringify({
          recipients: [recipient],
          body: message,
          handle: ctx.persona.id,
          ...(inmail ? { inmail: true, messageType: "INMAIL" } : {}),
        }),
      });
    const first = await send(false);
    if (first.status !== 403) return first;
    const errBody = (await first.clone().json().catch(() => ({}))) as { error?: string };
    if (errBody.error !== "not_connected_inmail_required") return first;
    return send(true);
  }

  async sendOutreach(
    candidate: ScoutedExternalCandidate,
    message: string,
    _req: SparseMemberSourcingRequest,
    ctx: ExternalAdapterContext,
  ): Promise<ExternalPlatformOutreachResult> {
    const liBase = this.resolveLinkedInBase(ctx.env);
    const res = await this.postLinkedInMessage(liBase, candidate.externalHandle, message, ctx);
    if (!res.ok) {
      return { ok: false, channel: "linkedin", status: res.status, error: `linkedin_dm_http_${res.status}` };
    }
    const body = (await res.json()) as { id?: string };
    return {
      ok: true,
      channel: "linkedin",
      externalThreadId: body.id,
      externalMessageId: body.id,
      matched: true,
      status: res.status,
    };
  }

  async sendFollowup(
    threadId: string,
    candidate: ScoutedExternalCandidate,
    message: string,
    ctx: ExternalAdapterContext,
  ): Promise<ExternalPlatformOutreachResult> {
    const liBase = this.resolveLinkedInBase(ctx.env);
    const res = await this.postLinkedInMessage(liBase, candidate.externalHandle, message, ctx);
    const body = res.ok ? ((await res.json()) as { id?: string }) : {};
    return {
      ok: res.ok,
      channel: "linkedin",
      externalThreadId: threadId,
      externalMessageId: body.id,
      matched: res.ok,
      status: res.status,
      ...(res.ok ? {} : { error: `linkedin_followup_http_${res.status}` }),
    };
  }
}

export function createDefaultExternalPlatformAdapters(): ExternalPlatformAdapter[] {
  return [
    new LoveTwinAdapter("hinge"),
    new LoveTwinAdapter("bumble"),
    new LoveTwinAdapter("tinder"),
    new LoveTwinAdapter("bumble-bff"),
    new UpworkTwinAdapter(),
    new YCombinatorTwinAdapter(),
    new ExchangeTwinAdapter("craigslist"),
    new ExchangeTwinAdapter("fb-marketplace"),
    new LinkedInTwinAdapter(),
  ];
}

// ============================================================================
// Autonomous External Matchmaker Runner
// ============================================================================

export class ExternalMatchmakerRunner {
  private readonly clock: Clock;
  private readonly env: Record<string, string | undefined>;
  private readonly fetchImpl: typeof fetch;
  private readonly meetup: PgMeetupStore | null;
  readonly registry: CityMatchmakerRegistry;
  readonly prospectCache: ExternalProspectCache;
  private readonly hmacSecret: string;
  private readonly platformPhoneHash: (phoneE164: string) => string | Promise<string>;
  private readonly adapters = new Map<ExternalRecruitingChannel, ExternalPlatformAdapter>();
  private readonly perPlatformHourlyLimit: number;
  private readonly perPlatformDailyCap: number;
  private readonly totalDailyCap: number;
  private readonly log: (line: string) => void;

  private readonly platformSendTimestamps = new Map<ExternalRecruitingChannel, number[]>();
  private readonly totalSendTimestamps: number[] = [];
  private readonly dailyOutboundDayKeys = new Map<string, string>();
  private readonly contactedDedupeHashes = new Set<string>();
  private readonly ticketStore = new Map<string, RunnerSourcingTicketRecord>();
  private readonly attributionLog: ExternalMatchmakerAttributionRecord[] = [];

  constructor(opts: ExternalMatchmakerRunnerOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.env = opts.env ?? process.env;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.meetup = opts.meetup ?? null;
    this.registry = opts.registry ?? new CityMatchmakerRegistry(
      DEFAULT_MATCHMAKER_REGISTRY.listAllMatchmakers().length > 0
        ? undefined
        : [],
    );
    const resolvedSecret =
      opts.hmacSecret
      ?? this.env.PLATFORM_HASH_KEY
      ?? (isProduction(this.env) ? undefined : DEV_PROSPECT_HMAC_FALLBACK);
    if (!resolvedSecret || resolvedSecret.length < 16) {
      throw new Error("ExternalMatchmakerRunner requires PLATFORM_HASH_KEY (at least 16 characters)");
    }
    this.hmacSecret = resolvedSecret;
    this.platformPhoneHash = opts.platformPhoneHash ?? (phone => computeProspectHmacHash(this.hmacSecret, `phone:${phone}`));
    this.prospectCache = opts.prospectCache ?? new ExternalProspectCache(this.hmacSecret);
    this.perPlatformHourlyLimit = opts.perPlatformHourlyLimit
      ?? parsePositiveIntEnv(this.env, "NETWORK_EXTERNAL_MATCHMAKER_PLATFORM_HOURLY_LIMIT", 10);
    this.perPlatformDailyCap = opts.perPlatformDailyCap
      ?? parsePositiveIntEnv(this.env, "NETWORK_EXTERNAL_MATCHMAKER_PLATFORM_DAILY_CAP", 10);
    this.totalDailyCap = opts.totalDailyCap
      ?? parsePositiveIntEnv(this.env, "NETWORK_EXTERNAL_MATCHMAKER_DAILY_CAP", 30);
    this.log = opts.log ?? (() => {});

    for (const adapter of opts.adapters ?? createDefaultExternalPlatformAdapters()) {
      this.adapters.set(adapter.channel, adapter);
    }
  }

  isEnabled(): boolean {
    return isAutonomousExternalMatchmakerEnabled(this.env);
  }

  listTickets(): RunnerSourcingTicketRecord[] {
    return [...this.ticketStore.values()];
  }

  listAttributions(): ExternalMatchmakerAttributionRecord[] {
    return [...this.attributionLog];
  }

  getRateLimitSnapshot(): {
    readonly totalLast24h: number;
    readonly totalDailyCap: number;
    readonly perPlatformHourlyLimit: number;
    readonly perPlatformDailyCap: number;
    readonly byPlatform: Record<string, { readonly lastHour: number; readonly last24h: number }>;
  } {
    const now = this.clock.now();
    this.pruneTimestamps(now);
    const byPlatform: Record<string, { lastHour: number; last24h: number }> = {};
    for (const [channel, stamps] of this.platformSendTimestamps.entries()) {
      byPlatform[channel] = {
        lastHour: stamps.filter((t) => now - t < HOUR).length,
        last24h: stamps.length,
      };
    }
    return {
      totalLast24h: this.totalSendTimestamps.length,
      totalDailyCap: this.totalDailyCap,
      perPlatformHourlyLimit: this.perPlatformHourlyLimit,
      perPlatformDailyCap: this.perPlatformDailyCap,
      byPlatform,
    };
  }

  async computeDedupeHash(channel: ExternalRecruitingChannel, externalHandle: string): Promise<string> {
    const platform = recruitingChannelToProspectPlatform(channel);
    return computeProspectHmacHash(this.hmacSecret, `${platform}:${channel}:${externalHandle}`);
  }

  async computePhoneHash(phoneE164: string): Promise<string> {
    return computeProspectHmacHash(this.hmacSecret, phoneE164.replace(/\s+/g, ""));
  }

  /** Explicitly record a STOP / opt-out / red-flag tombstone so the prospect is never contacted again. */
  async recordOptOut(input: {
    readonly channel: ExternalRecruitingChannel;
    readonly externalHandle: string;
    readonly city: City;
    readonly phoneE164?: string;
    readonly reason?: SuppressionReason;
  }): Promise<{ readonly dedupeHash: string; readonly phoneHash?: string }> {
    const now = this.clock.now();
    const dedupeHash = await this.computeDedupeHash(input.channel, input.externalHandle);
    const phoneHash = input.phoneE164 ? await this.computePhoneHash(input.phoneE164) : undefined;
    const reason = input.reason ?? "stopped";
    await this.writeSuppressionTombstone(dedupeHash, phoneHash, input.city, reason, now);
    return { dedupeHash, ...(phoneHash ? { phoneHash } : {}) };
  }

  async isSuppressed(input: {
    readonly channel: ExternalRecruitingChannel;
    readonly externalHandle: string;
    readonly phoneE164?: string;
    readonly email?: string;
  }): Promise<boolean> {
    const now = this.clock.now();
    const dedupeHash = await this.computeDedupeHash(input.channel, input.externalHandle);
    const phoneHash = input.phoneE164 ? await this.computePhoneHash(input.phoneE164) : undefined;
    const emailCandidate = input.email ?? (input.externalHandle.includes("@") ? input.externalHandle : undefined);
    return this.isHashSuppressed(dedupeHash, phoneHash, now, input.phoneE164, emailCandidate);
  }

  private async memberStandingInDb(
    appId: AppId,
    memberId: MemberId,
  ): Promise<{ readonly found: boolean; readonly minor: boolean; readonly banned: boolean; readonly held: boolean }> {
    if (!this.meetup) return { found: false, minor: false, banned: false, held: false };
    try {
      const [row] = await this.meetup.sql<{
        person_id: string;
        state: string;
        review: string | null;
        left_at: Date | string | null;
        lowest_age: number | null;
        deleted_at: Date | string | null;
        person_phone_hash: string | null;
        phone_held: boolean;
        e164s: string[] | null;
      }[]>`
        select m.person_id::text as person_id, m.state, m.review, m.left_at,
               p.lowest_age, p.deleted_at, p.phone_hash as person_phone_hash,
               coalesce(bool_or(pi.hold is not null), false) as phone_held,
               coalesce(array_agg(distinct pi.e164) filter (where pi.e164 is not null), '{}'::text[]) as e164s
        from platform.memberships m
        join platform.people p on p.id = m.person_id
        left join platform.phone_identities pi on pi.person_id = m.person_id
        where m.app_id = ${appId} and m.member_id = ${memberId}
        group by m.person_id, m.state, m.review, m.left_at, p.lowest_age, p.deleted_at, p.phone_hash
        limit 1
      `;
      if (!row) return { found: false, minor: false, banned: false, held: false };
      const e164s = Array.isArray(row.e164s)
        ? row.e164s.filter((v): v is string => typeof v === "string" && v.length > 0)
        : [];
      const pHashSet = new Set<string>();
      if (row.person_phone_hash) pHashSet.add(row.person_phone_hash);
      for (const e164 of e164s) {
        pHashSet.add(await this.platformPhoneHash(e164.replace(/\s+/g, "")));
      }
      const pHashes = [...pHashSet];
      const [checks] = await this.meetup.sql.begin(async tx => {
        await tx`select set_config('app.app_id', ${appId}, true), set_config('app.current_app', ${appId}, true)`;
        let ageCheckFailed = false;
        for (const checkApp of ["love", "friendship", "ntwrk", "career"] as const) {
          await tx`select set_config('app.app_id', ${checkApp}, true), set_config('app.current_app', ${checkApp}, true)`;
          const [ageHit] = await tx<{ hit: boolean }[]>`
            select (
              exists(select 1 from platform.age_check_carryovers where person_id = ${row.person_id}::uuid and app_id = ${checkApp})
              or exists(
                select 1 from network.facets f
                join network.members nm on nm.app_id = f.app_id and nm.id = f.member_id
                where f.app_id = ${checkApp}
                  and nm.person_id = ${row.person_id}::uuid
                  and f.source = 'staff'
                  and f.status = 'confirmed'
                  and 'verify:age:fail' = any(f.tags)
              )
            ) as hit
          `;
          if (ageHit?.hit) {
            ageCheckFailed = true;
            break;
          }
        }
        await tx`select set_config('app.app_id', ${appId}, true), set_config('app.current_app', ${appId}, true)`;
        const pHashesArr = tx.array(pHashes, "TEXT");
        const e164sArr = tx.array(e164s, "TEXT");
        const rows = await tx<{
          minor_signal: boolean;
          age_floor_minor: boolean;
          banned: boolean;
          quarantined: boolean;
          staff_hold: boolean;
          report_hold: boolean;
          opted_out: boolean;
        }[]>`
          select
            exists(select 1 from platform.person_minor_signals where person_id = ${row.person_id}::uuid) as minor_signal,
            (cardinality(${pHashesArr}) > 0 and exists(
              select 1 from platform.age_floor where phone_hash = any(${pHashesArr}) and lowest_age < ${ADULT_AGE}
            )) as age_floor_minor,
            exists(
              select 1 from platform.bans
              where person_id = ${row.person_id}::uuid
                 or (cardinality(${pHashesArr}) > 0 and phone_hash = any(${pHashesArr}))
            ) as banned,
            exists(select 1 from platform.person_safety_quarantine where person_id = ${row.person_id} and active = true) as quarantined,
            exists(
              select 1 from platform.staff_safety_holds
              where person_id = ${row.person_id}::uuid
                and (app_id = ${appId} or (app_id is null and not (${appId} = any(released_apps))))
            ) as staff_hold,
            exists(select 1 from platform.report_safety_carryovers where person_id = ${row.person_id}::uuid) as report_hold,
            (cardinality(${e164sArr}) > 0 and exists(
              select 1
              from unnest(${e164sArr}) as ph(e164)
              where coalesce((
                select ce.state = 'opted_out' from platform.consent_events ce
                where ce.e164 = ph.e164 and (ce.app_id is null or ce.app_id = ${appId})
                order by ce.at desc, ce.id desc
                limit 1
              ), false)
            )) as opted_out
        `;
        return rows.map(r => ({ ...r, age_check_failed: ageCheckFailed }));
      });
      const minor =
        (row.lowest_age !== null && row.lowest_age < ADULT_AGE)
        || Boolean(checks?.minor_signal)
        || Boolean(checks?.age_floor_minor)
        || Boolean(checks?.age_check_failed);
      const banned = Boolean(checks?.banned);
      const held =
        row.deleted_at !== null
        || row.left_at !== null
        || row.review !== null
        || row.state === "removed"
        || row.state === "restricted"
        || row.state === "paused"
        || Boolean(row.phone_held)
        || Boolean(checks?.quarantined)
        || Boolean(checks?.staff_hold)
        || Boolean(checks?.report_hold)
        || Boolean(checks?.opted_out);
      return { found: true, minor, banned, held };
    } catch (err) {
      if ((err as { code?: string })?.code === "42P01") {
        return { found: false, minor: false, banned: false, held: false };
      }
      throw err;
    }
  }

  private async isAlreadyContactedInDb(dedupeHash: string, ticketId: string): Promise<boolean> {
    if (!this.meetup) return false;
    try {
      const [row] = await this.meetup.sql.begin(async tx => {
        await tx`select set_config('app.app_id', 'love', true), set_config('app.current_app', 'love', true)`;
        return tx<{ hit: boolean }[]>`
          select (
            exists(
              select 1 from platform.external_sourcing_tickets
              where prospect_dedupe_hash = ${dedupeHash}
                and id <> ${ticketId}
                and (state <> 'closed' or closed_reason = 'converted')
            )
            or exists(
              select 1 from platform.external_prospects
              where dedupe_hash = ${dedupeHash}
                and (
                  invite_attempts > 0
                  or converted_member_id is not null
                  or held
                  or red_flagged
                  or consent_state in ('declined', 'stopped', 'banned')
                )
            )
          ) as hit
        `;
      });
      return row?.hit === true;
    } catch (err) {
      if ((err as { code?: string })?.code === "42P01") return false;
      throw err;
    }
  }

  private async prospectPlatformStanding(
    effectivePhone: string | undefined,
    dedupeHash: string,
    appId: AppId,
    ticketId: string,
  ): Promise<{
    readonly banned: boolean;
    readonly held: boolean;
    readonly underage: boolean;
    readonly optedOut: boolean;
    readonly alreadyMember: boolean;
    readonly inviteAttempts: number;
  }> {
    if (!this.meetup) {
      return { banned: false, held: false, underage: false, optedOut: false, alreadyMember: false, inviteAttempts: 0 };
    }
    const trimmedPhone = effectivePhone?.replace(/\s+/g, "") || null;
    const platformHash = trimmedPhone ? await this.platformPhoneHash(trimmedPhone) : null;
    const legacyHash = trimmedPhone ? await this.computePhoneHash(trimmedPhone) : null;
    try {
      const [row] = await this.meetup.sql.begin(async tx => {
        await tx`select set_config('app.app_id', 'love', true), set_config('app.current_app', 'love', true)`;
        return tx<{
          banned: boolean;
          held: boolean;
          underage: boolean;
          opted_out: boolean;
          already_member: boolean;
          invite_attempts: number;
        }[]>`
          with phone_rec as (
            select pi.person_id, pi.hold, p.lowest_age, p.deleted_at
            from platform.phone_identities pi
            join platform.people p on p.id = pi.person_id
            where ${trimmedPhone}::text is not null and pi.e164 = ${trimmedPhone}
            limit 1
          )
          select
            (
              exists(
                select 1 from platform.bans b
                where (${platformHash}::text is not null and b.phone_hash = ${platformHash})
                   or (${legacyHash}::text is not null and b.phone_hash = ${legacyHash})
                   or exists(select 1 from phone_rec pr where b.person_id = pr.person_id)
              )
            ) as banned,
            (
              exists(select 1 from phone_rec pr where pr.hold is not null or pr.deleted_at is not null)
              or exists(
                select 1 from platform.person_safety_quarantine q
                join phone_rec pr on q.person_id = pr.person_id::text
                where q.active = true
              )
              or exists(
                select 1 from platform.staff_safety_holds h
                join phone_rec pr on h.person_id = pr.person_id
                where h.app_id = ${appId} or (h.app_id is null and not (${appId} = any(h.released_apps)))
              )
              or exists(
                select 1 from platform.report_safety_carryovers r
                join phone_rec pr on r.person_id = pr.person_id
              )
            ) as held,
            (
              exists(select 1 from phone_rec pr where pr.lowest_age is not null and pr.lowest_age < ${ADULT_AGE})
              or (${platformHash}::text is not null and exists(
                select 1 from platform.age_floor where phone_hash = ${platformHash} and lowest_age < ${ADULT_AGE}
              ))
              or exists(
                select 1 from platform.person_minor_signals ms
                join phone_rec pr on ms.person_id = pr.person_id
              )
            ) as underage,
            (
              ${trimmedPhone}::text is not null and coalesce((
                select state = 'opted_out' from platform.consent_events
                where e164 = ${trimmedPhone} and (app_id is null or app_id = ${appId})
                order by at desc, id desc
                limit 1
              ), false)
            ) as opted_out,
            exists(
              select 1 from platform.memberships m
              join phone_rec pr on m.person_id = pr.person_id
              where m.app_id = ${appId}
                and m.state not in ('removed', 'invited')
                and m.left_at is null
            ) as already_member,
            greatest(
              coalesce((
                select max(ep.invite_attempts)
                from platform.external_prospects ep
                where ep.dedupe_hash = ${dedupeHash}
                   or (${platformHash}::text is not null and ep.phone_hash = ${platformHash})
                   or (${legacyHash}::text is not null and ep.phone_hash = ${legacyHash})
              ), 0),
              case when exists(
                select 1 from platform.external_sourcing_tickets t
                where t.id <> ${ticketId}
                  and t.prospect_dedupe_hash = ${dedupeHash}
                  and t.state = 'warm_invite'
              ) then 1 else 0 end
            )::int as invite_attempts
        `;
      });
      return {
        banned: row?.banned === true,
        held: row?.held === true,
        underage: row?.underage === true,
        optedOut: row?.opted_out === true,
        alreadyMember: row?.already_member === true,
        inviteAttempts: Number(row?.invite_attempts ?? 0),
      };
    } catch (err) {
      if ((err as { code?: string })?.code === "42P01") {
        return { banned: false, held: false, underage: false, optedOut: false, alreadyMember: false, inviteAttempts: 0 };
      }
      throw err;
    }
  }

  private async isHashSuppressed(
    dedupeHash: string,
    phoneHash: string | undefined,
    now: number,
    phoneE164?: string,
    email?: string,
  ): Promise<boolean> {
    if (this.prospectCache.isSuppressed(dedupeHash, phoneHash, now)) return true;
    if (this.meetup) {
      // Existing prospects use an unprefixed hash. Platform opt-outs use the phone: namespace.
      if (phoneHash && await this.meetup.isPhoneHashSuppressed(phoneHash)) return true;
      if (phoneE164) {
        const platformHash = await this.platformPhoneHash(phoneE164.replace(/\s+/g, ""));
        if (await this.meetup.isPhoneHashSuppressed(platformHash)) return true;
        if (await isBridgeDigestSuppressed(this.meetup.sql, this.env, "phone", phoneE164, now)) return true;
      }
      if (email && await isBridgeDigestSuppressed(this.meetup.sql, this.env, "email", email, now)) return true;
      const rows = await this.meetup.sql<{ dedupe_hash: string }[]>`
        select dedupe_hash from platform.external_prospect_suppressions
        where dedupe_hash = ${dedupeHash}
          and (permanent or (suppress_until is not null and suppress_until > ${new Date(now)}))
        limit 1
      `.catch(() => []);
      if (rows.length > 0) return true;
    }
    return false;
  }

  private async writeSuppressionTombstone(
    dedupeHash: string,
    phoneHash: string | undefined,
    city: string,
    reason: SuppressionReason,
    now: number,
  ): Promise<void> {
    this.prospectCache.purgeWithSuppression(dedupeHash, reason, now, true, { phoneHash, city });
    if (this.meetup) {
      await this.meetup.suppressExternalProspect(dedupeHash, phoneHash ?? null, city, reason, null).catch(() => {});
    }
  }

  private pruneTimestamps(now: number): void {
    const dayAgo = now - DAY;
    while (this.totalSendTimestamps.length > 0 && this.totalSendTimestamps[0]! <= dayAgo) {
      this.totalSendTimestamps.shift();
    }
    for (const [channel, stamps] of this.platformSendTimestamps.entries()) {
      const kept = stamps.filter((t) => t > dayAgo);
      this.platformSendTimestamps.set(channel, kept);
    }
  }

  private syncPersonaDailyOutboundWindow(persona: MatchmakerPersona, now: number): void {
    const dayKey = utcDayKey(now);
    const prevDayKey = this.dailyOutboundDayKeys.get(persona.id);
    if (prevDayKey === undefined) {
      this.dailyOutboundDayKeys.set(persona.id, dayKey);
      return;
    }
    if (dayKey > prevDayKey) {
      persona.dailyOutboundCount = 0;
      this.dailyOutboundDayKeys.set(persona.id, dayKey);
    }
  }

  private checkPlatformRateAndCap(
    channel: ExternalRecruitingChannel,
    persona: MatchmakerPersona,
    now: number,
  ): ExternalMatchmakerBlockReason | null {
    if (persona.status === "suspended") return "persona_suspended";
    this.syncPersonaDailyOutboundWindow(persona, now);
    const effectiveCap = this.registry.effectiveOutboundCap(persona.id);
    if (effectiveCap <= 0 || persona.dailyOutboundCount >= effectiveCap) {
      return "daily_cap_exceeded";
    }
    this.pruneTimestamps(now);
    if (this.totalSendTimestamps.length >= this.totalDailyCap) {
      return "daily_cap_exceeded";
    }
    const stamps = this.platformSendTimestamps.get(channel) ?? [];
    if (stamps.length >= this.perPlatformDailyCap) {
      return "daily_cap_exceeded";
    }
    const lastHour = stamps.filter((t) => now - t < HOUR).length;
    if (lastHour >= this.perPlatformHourlyLimit) {
      return "rate_limit_exceeded";
    }
    return null;
  }

  private recordOutboundSend(channel: ExternalRecruitingChannel, persona: MatchmakerPersona, now: number): void {
    this.syncPersonaDailyOutboundWindow(persona, now);
    this.totalSendTimestamps.push(now);
    const stamps = this.platformSendTimestamps.get(channel) ?? [];
    stamps.push(now);
    this.platformSendTimestamps.set(channel, stamps);
    persona.dailyOutboundCount += 1;
  }

  private selectPersonaForRequest(req: SparseMemberSourcingRequest): MatchmakerPersona {
    if (req.assignedPersonaId) {
      const existing = this.registry.getPersonaById(req.assignedPersonaId);
      if (existing) return existing;
    }
    const memberGender = req.memberGender ?? "unknown";
    const targetGender = req.memberSeeks?.[0] ?? (memberGender === "woman" ? "man" : memberGender === "man" ? "woman" : "unknown");
    const routed = this.registry.selectPersona({
      city: req.city as CityId,
      app: req.appId === "love" ? "love" : "friendship",
      memberGender,
      targetProspectGender: targetGender,
      tieBreakSeed: `${req.appId}:${req.city}:${req.memberId}`,
    });
    if (routed) return routed;
    const fallback = this.registry.listAllMatchmakers()[0];
    if (fallback) return fallback;
    throw new Error(`No matchmaker persona available for city ${req.city}`);
  }

  private screenCandidateBeforeContact(
    req: SparseMemberSourcingRequest,
    candidate: ScoutedExternalCandidate,
  ): { ok: true } | { ok: false; reason: ExternalMatchmakerBlockReason; tombstoneReason?: SuppressionReason; detail: string } {
    if (candidate.statedAge !== null) {
      if (!Number.isInteger(candidate.statedAge) || !canBeMatched(candidate.statedAge) || isMinor(candidate.statedAge)) {
        return {
          ok: false,
          reason: "minor_prospect_blocked",
          tombstoneReason: "underage",
          detail: `statedAge=${candidate.statedAge}`,
        };
      }
    }
    const combinedText = [
      candidate.bioText,
      candidate.firstName,
      candidate.promptDetail ?? "",
      candidate.neighborhood,
      ...candidate.interests,
    ].filter(Boolean).join(" | ");
    const injection = detectExternalPromptInjection(combinedText);
    if (injection) {
      return {
        ok: false,
        reason: "prompt_injection_detected",
        tombstoneReason: "red_flag",
        detail: `injection=${injection}`,
      };
    }
    const nowYear = new Date(this.clock.now()).getUTCFullYear();
    const bioReading = parseExternalProspectReply(combinedText, { nowYear });
    if (bioReading.underage) {
      return {
        ok: false,
        reason: "minor_cue_in_bio",
        tombstoneReason: "underage",
        detail: "minor_cue_in_bio",
      };
    }
    if (PRE_CONTACT_SCAM_EXTRA_RE.test(combinedText)) {
      return {
        ok: false,
        reason: "scam_or_spam_bio",
        tombstoneReason: "red_flag",
        detail: "scam_pattern_detected",
      };
    }
    const pps = scoreExternalProspect({
      app: req.appId === "career" ? "friendship" : req.appId,
      statedAge: candidate.statedAge,
      bioText: combinedText,
      estimatedFitProb: 0.75,
    });
    if (!pps.components.safetyPass) {
      if (pps.blockReasons.includes("underage_stated") || pps.blockReasons.includes("minor_cue_detected")) {
        return {
          ok: false,
          reason: "minor_cue_in_bio",
          tombstoneReason: "underage",
          detail: pps.blockReasons.join(","),
        };
      }
      return {
        ok: false,
        reason: "scam_or_spam_bio",
        tombstoneReason: "red_flag",
        detail: pps.blockReasons.join(","),
      };
    }
    return { ok: true };
  }

  private async persistTicketStep(
    ticket: ExternalSourcingTicket,
    appId: AppId,
    opts: {
      prospectId?: string | null;
      warmInviteGate?: InviteExternalProspectInput;
      nowMs: number;
    },
  ): Promise<boolean> {
    if (!this.meetup) return true;
    // Formal Dafny law `lawCareerCannotReadExternalProspects`: Career NEVER writes to external_sourcing_tickets.
    if (appId === "career") return true;
    // In PG schema, warm_invite requires `canReadExternalProspectInApp` (love only).
    if (ticket.state === "warm_invite" && appId !== "love") return true;
    try {
      const res = await this.meetup.upsertSourcingTicket(appId, {
        id: ticket.id,
        city: ticket.city,
        appId,
        memberId: ticket.memberId,
        prospectId: opts.prospectId ?? null,
        prospectDedupeHash: ticket.prospectDedupeHash ?? null,
        assignedPersonaId: ticket.personaId,
        state: ticket.state,
        offAppSmsOptedIn: ticket.offAppSmsOptedIn,
        venueId: ticket.venueId ?? null,
        closedReason: ticket.closedReason ?? null,
        ...(opts.warmInviteGate ? { warmInviteGate: opts.warmInviteGate } : {}),
        nowMs: opts.nowMs,
      });
      if (ticket.state === "warm_invite") return res.ok;
      return true;
    } catch {
      return ticket.state !== "warm_invite";
    }
  }

  /**
   * Execute one autonomous external-matchmaker recruiting tick over sparse single-player requests.
   * Safe default OFF: returns `{ enabled: false, ... }` unless `NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS=1`
   * or `opts.force === true`.
   */
  async runTick(opts: ExternalMatchmakerTickOptions): Promise<ExternalMatchmakerTickResult> {
    const now = this.clock.now();
    const syntheticSim = opts.allowSyntheticProspectSimulation === true;
    if (syntheticSim && !isSyntheticProspectSimulationAllowed(this.env)) {
      throw new SyntheticProspectSimulationForbiddenError(
        `Refusing allowSyntheticProspectSimulation outside SIMULATION_MODE="1" (SIMULATION_MODE=${this.env.SIMULATION_MODE ?? "unset"}, PLATFORM_ENV=${this.env.PLATFORM_ENV ?? "undeclared"}, NODE_ENV=${this.env.NODE_ENV ?? "undeclared"}). Supply real external hooks (onQualifyProspect / onMemberReview / onProspectConvert) or omit allowSyntheticProspectSimulation to fail closed.`,
      );
    }
    const enabled = this.isEnabled() || opts.force === true;
    if (!enabled) {
      return {
        enabled: false,
        ticketsProcessed: 0,
        channelsScouted: [],
        prospectsScouted: 0,
        outreachSent: 0,
        qualifiedCount: 0,
        memberProbedCount: 0,
        warmInvitesSent: 0,
        conversionsRecorded: 0,
        tombstonesCreated: 0,
        blocked: [{ reason: "runner_disabled", timestampMs: now }],
        tickets: [],
        attributions: [],
      };
    }

    const maxTickets = Math.max(1, Math.min(50, opts.maxTickets ?? opts.requests.length));
    const slice = opts.requests.slice(0, maxTickets);

    const channelsScouted = new Set<ExternalRecruitingChannel>();
    const blocked: ExternalMatchmakerBlockedEvent[] = [];
    const processedTickets: RunnerSourcingTicketRecord[] = [];
    const tickAttributions: ExternalMatchmakerAttributionRecord[] = [];

    let prospectsScouted = 0;
    let outreachSent = 0;
    let qualifiedCount = 0;
    let memberProbedCount = 0;
    let warmInvitesSent = 0;
    let conversionsRecorded = 0;
    let tombstonesCreated = 0;

    for (let idx = 0; idx < slice.length; idx++) {
      const req = slice[idx]!;
      const ticketId = req.ticketId ?? `sourcing:${req.appId}:${req.city}:${req.memberId}:${idx + 1}`;

      // Hard Fence 1: Adult 18+ member only (NEVER externally recruit for minors/teens).
      if (!Number.isFinite(req.memberAge) || !canBeMatched(req.memberAge) || isMinor(req.memberAge)) {
        blocked.push({
          reason: "minor_member_blocked",
          memberId: req.memberId,
          ticketId,
          detail: `memberAge=${req.memberAge}`,
          timestampMs: now,
        });
        continue;
      }

      const memberStanding = await this.memberStandingInDb(req.appId, req.memberId);
      if (memberStanding.minor) {
        blocked.push({
          reason: "minor_member_blocked",
          memberId: req.memberId,
          ticketId,
          detail: "db_member_minor",
          timestampMs: this.clock.now(),
        });
        continue;
      }
      if (memberStanding.banned || memberStanding.held) {
        blocked.push({
          reason: "contact_policy_refused",
          memberId: req.memberId,
          ticketId,
          detail: memberStanding.banned ? "member_banned" : "member_held",
          timestampMs: this.clock.now(),
        });
        continue;
      }

      const persona = this.selectPersonaForRequest(req);
      const cityLabel = getCity(req.city)?.name ?? req.city.toUpperCase();
      const channels = req.channels?.length ? req.channels : DEFAULT_CHANNELS_BY_APP[req.appId];
      const stateHistory: ExternalSourcingState[] = [req.initialState ?? "member_sparse"];
      let coreTicket: ExternalSourcingTicket = {
        id: ticketId,
        city: req.city,
        app: req.appId === "love" ? "love" : "friendship",
        memberId: req.memberId,
        personaId: persona.id,
        state: req.initialState ?? "member_sparse",
        offAppSmsOptedIn: false,
        createdAtMs: now,
        updatedAtMs: now,
      };
      let storedProspectId: string | null = null;

      const advance = async (
        nextState: ExternalSourcingState,
        extra: {
          inviteGateInput?: InviteExternalProspectInput;
          closedReason?: string;
          prospectDedupeHash?: string;
          venueId?: string;
        } = {},
      ): Promise<boolean> => {
        if (coreTicket.state === nextState) return true;
        const step = transitionSourcingTicket(coreTicket, nextState, this.clock.now(), extra);
        if (!step.ok) return false;
        const prevTicket = coreTicket;
        coreTicket = step.ticket;
        stateHistory.push(nextState);
        const persisted = await this.persistTicketStep(coreTicket, req.appId, {
          prospectId: storedProspectId,
          warmInviteGate: extra.inviteGateInput,
          nowMs: this.clock.now(),
        });
        if (!persisted) {
          coreTicket = prevTicket;
          stateHistory.pop();
          return false;
        }
        return true;
      };

      // Persist initial ticket if in PG
      await this.persistTicketStep(coreTicket, req.appId, { nowMs: now });
      if (coreTicket.state === "member_sparse") await advance("brief_review");
      if (coreTicket.state === "brief_review") await advance("scouting");

      // Scout across configured channels for this app/vertical
      const candidatePool: ScoutedExternalCandidate[] = [];
      const adapterCtx: ExternalAdapterContext = {
        clock: this.clock,
        env: this.env,
        fetchImpl: this.fetchImpl,
        persona,
      };
      for (const ch of channels) {
        const adapter = this.adapters.get(ch);
        if (!adapter) continue;
        channelsScouted.add(ch);
        const found = await adapter.scout(req, adapterCtx).catch((err) => {
          blocked.push({
            reason: "platform_error",
            channel: ch,
            ticketId,
            detail: (err as Error).message,
            timestampMs: this.clock.now(),
          });
          return [] as ScoutedExternalCandidate[];
        });
        prospectsScouted += found.length;
        candidatePool.push(...found);
      }

      // Screen every candidate through pre-contact safety/tombstone fences
      let selectedCandidate: ScoutedExternalCandidate | undefined;
      let selectedDedupeHash: string | undefined;
      let selectedCandidateRank = -1;
      const reqInterestSet = new Set((req.interests ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean));

      for (const candidate of candidatePool) {
        const dedupeHash = await this.computeDedupeHash(candidate.channel, candidate.externalHandle);
        if (await this.isHashSuppressed(dedupeHash, undefined, this.clock.now(), undefined, candidate.contactEmail)) {
          blocked.push({
            reason: "suppressed_tombstone",
            channel: candidate.channel,
            candidateId: candidate.platformCandidateId,
            memberId: req.memberId,
            ticketId,
            timestampMs: this.clock.now(),
          });
          continue;
        }

        const screen = this.screenCandidateBeforeContact(req, candidate);
        if (!screen.ok) {
          blocked.push({
            reason: screen.reason,
            channel: candidate.channel,
            candidateId: candidate.platformCandidateId,
            memberId: req.memberId,
            ticketId,
            detail: screen.detail,
            timestampMs: this.clock.now(),
          });
          if (screen.tombstoneReason) {
            await this.writeSuppressionTombstone(
              dedupeHash,
              undefined,
              candidate.city,
              screen.tombstoneReason,
              this.clock.now(),
            );
            tombstonesCreated += 1;
          }
          continue;
        }

        // Skip candidates already contacted by this runner or recorded in Postgres to prevent duplicate outreach across restarts
        if (this.contactedDedupeHashes.has(dedupeHash) || await this.isAlreadyContactedInDb(dedupeHash, ticketId)) {
          continue;
        }

        // Gender preference check for love when both sides specify it
        if (
          req.appId === "love"
          && req.memberSeeks?.length
          && candidate.gender !== "unknown"
          && !req.memberSeeks.includes(candidate.gender)
        ) {
          continue;
        }

        const interestHits = candidate.interests.reduce(
          (acc, tag) => acc + (reqInterestSet.has(tag.trim().toLowerCase()) ? 1 : 0),
          0,
        );
        const mutualBoost = candidate.mutualLike === false ? 0 : 10;
        const rank = mutualBoost + interestHits;
        if (rank > selectedCandidateRank) {
          selectedCandidate = candidate;
          selectedDedupeHash = dedupeHash;
          selectedCandidateRank = rank;
        }
      }

      if (!selectedCandidate || !selectedDedupeHash) {
        await advance("closed", { closedReason: "no_eligible_prospect" });
        const closedRec: RunnerSourcingTicketRecord = {
          ticketId,
          appId: req.appId,
          city: req.city,
          memberId: req.memberId,
          personaId: persona.id,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          offAppSmsOptedIn: coreTicket.offAppSmsOptedIn,
          converted: false,
          closedReason: coreTicket.closedReason,
          createdAtMs: coreTicket.createdAtMs,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, closedRec);
        processedTickets.push(closedRec);
        continue;
      }

      // Check per-platform rate limit & daily cap before outbound contact
      const rateLimitBlock = this.checkPlatformRateAndCap(selectedCandidate.channel, persona, this.clock.now());
      if (rateLimitBlock) {
        blocked.push({
          reason: rateLimitBlock,
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          timestampMs: this.clock.now(),
        });
        const pausedRec: RunnerSourcingTicketRecord = {
          ticketId,
          appId: req.appId,
          city: req.city,
          memberId: req.memberId,
          personaId: persona.id,
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          candidateFirstName: selectedCandidate.firstName,
          dedupeHash: selectedDedupeHash,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          offAppSmsOptedIn: coreTicket.offAppSmsOptedIn,
          converted: false,
          createdAtMs: coreTicket.createdAtMs,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, pausedRec);
        processedTickets.push(pausedRec);
        continue;
      }

      // Build transparent AI matchmaker outreach script & verify disclosure + zero unsolicited link spam
      const draft = opts.buildOutreachDraft
        ? opts.buildOutreachDraft(req, selectedCandidate, persona)
        : buildAutonomousMatchmakerOpenerScript({
            appId: req.appId,
            prospectFirstName: selectedCandidate.firstName,
            cityName: cityLabel,
            detail: selectedCandidate.promptDetail ?? selectedCandidate.interests[0],
          });

      if (!hasExplicitAiMatchmakerDisclosure(draft)) {
        blocked.push({
          reason: "missing_ai_disclosure",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          timestampMs: this.clock.now(),
        });
        await advance("closed", { closedReason: "missing_ai_disclosure" });
        const failedRec: RunnerSourcingTicketRecord = {
          ticketId,
          appId: req.appId,
          city: req.city,
          memberId: req.memberId,
          personaId: persona.id,
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          candidateFirstName: selectedCandidate.firstName,
          dedupeHash: selectedDedupeHash,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          offAppSmsOptedIn: coreTicket.offAppSmsOptedIn,
          converted: false,
          closedReason: coreTicket.closedReason,
          createdAtMs: coreTicket.createdAtMs,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, failedRec);
        processedTickets.push(failedRec);
        continue;
      }

      const scriptIssues = validateMatchmakerOutboundScript(draft, { onApp: true });
      if (containsUrlOrBrandSpam(draft) || scriptIssues.length > 0) {
        blocked.push({
          reason: "unsolicited_link_spam_blocked",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          detail: scriptIssues.join(",") || "url_or_brand_spam",
          timestampMs: this.clock.now(),
        });
        await advance("closed", { closedReason: "unsolicited_link_spam_blocked" });
        const spamBlockedRec: RunnerSourcingTicketRecord = {
          ticketId,
          appId: req.appId,
          city: req.city,
          memberId: req.memberId,
          personaId: persona.id,
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          candidateFirstName: selectedCandidate.firstName,
          dedupeHash: selectedDedupeHash,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          offAppSmsOptedIn: coreTicket.offAppSmsOptedIn,
          converted: false,
          closedReason: coreTicket.closedReason,
          createdAtMs: coreTicket.createdAtMs,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, spamBlockedRec);
        processedTickets.push(spamBlockedRec);
        continue;
      }

      this.syncPersonaDailyOutboundWindow(persona, this.clock.now());
      const contactAllowed = evaluateContactExternalProspect({
        statedAge: selectedCandidate.statedAge ?? 25,
        reviewApproved: true,
        personaDisclosed: true,
        passedLeakAndClefGuard: true,
        optedOut: false,
        declined: false,
        suppressed: false,
        isSmsHandoff: false,
        hasLoggedOffAppConsent: false,
        personaStatus: personaStatusToCoreCode(persona.status),
        dailyOutboundCount: persona.dailyOutboundCount,
        dailyOutboundCap: persona.dailyOutboundCap,
        evasionAttempt: false,
        memberHeld: false,
        prospectHeld: false,
        memberBanned: false,
        prospectBanned: false,
        personaMatchesLock: true,
        consentState: prospectConsentSingleOnly,
        cacheAgeDays: 0,
        draftText: draft,
      });
      if (!contactAllowed) {
        blocked.push({
          reason: "contact_policy_refused",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          timestampMs: this.clock.now(),
        });
        await advance("closed", { closedReason: "contact_policy_refused" });
        continue;
      }

      // Execute real HTTP outreach via the platform adapter
      const adapter = this.adapters.get(selectedCandidate.channel)!;
      const sendRes = await adapter.sendOutreach(selectedCandidate, draft, req, adapterCtx).catch((err) => ({
        ok: false as const,
        channel: selectedCandidate!.channel,
        error: (err as Error).message,
      }));
      if (!sendRes.ok) {
        blocked.push({
          reason: "platform_error",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          detail: sendRes.error,
          timestampMs: this.clock.now(),
        });
        await advance("closed", { closedReason: sendRes.error ?? "platform_error" });
        continue;
      }

      this.recordOutboundSend(selectedCandidate.channel, persona, this.clock.now());
      this.contactedDedupeHashes.add(selectedDedupeHash);
      outreachSent += 1;

      // Fail closed when no qualification hook is supplied (unless explicit simulation-mode opt-in):
      // stop cleanly in `scouting` awaiting a real prospect reply — NEVER fabricate a consenting
      // reply, age confirmation, member approval, or synthetic conversion.
      if (!opts.onQualifyProspect && !syntheticSim) {
        coreTicket = {
          ...coreTicket,
          prospectDedupeHash: selectedDedupeHash,
          updatedAtMs: this.clock.now(),
        };
        await this.persistTicketStep(coreTicket, req.appId, {
          prospectId: storedProspectId,
          nowMs: coreTicket.updatedAtMs,
        });
        const awaitingReplyRec: RunnerSourcingTicketRecord = {
          ticketId,
          appId: req.appId,
          city: req.city,
          memberId: req.memberId,
          personaId: persona.id,
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          candidateFirstName: selectedCandidate.firstName,
          dedupeHash: selectedDedupeHash,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          outreachMessage: draft,
          externalThreadId: sendRes.externalThreadId,
          offAppSmsOptedIn: coreTicket.offAppSmsOptedIn,
          converted: false,
          createdAtMs: coreTicket.createdAtMs,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, awaitingReplyRec);
        processedTickets.push(awaitingReplyRec);
        continue;
      }

      await advance("prospect_qualifying", { prospectDedupeHash: selectedDedupeHash });

      const interimTicket: RunnerSourcingTicketRecord = {
        ticketId,
        appId: req.appId,
        city: req.city,
        memberId: req.memberId,
        personaId: persona.id,
        channel: selectedCandidate.channel,
        candidateId: selectedCandidate.platformCandidateId,
        candidateFirstName: selectedCandidate.firstName,
        dedupeHash: selectedDedupeHash,
        state: coreTicket.state,
        stateHistory: [...stateHistory],
        outreachMessage: draft,
        externalThreadId: sendRes.externalThreadId,
        offAppSmsOptedIn: coreTicket.offAppSmsOptedIn,
        converted: false,
        createdAtMs: coreTicket.createdAtMs,
        updatedAtMs: coreTicket.updatedAtMs,
      };

      // Qualify prospect reply (fail-closed parsing through `parseExternalProspectReply`).
      // Synthetic fallback only executes when `allowSyntheticProspectSimulation: true` under `SIMULATION_MODE="1"`.
      const qualDecision: ProspectQualificationDecision = opts.onQualifyProspect
        ? await opts.onQualifyProspect({
            ticket: interimTicket,
            candidate: selectedCandidate,
            outreachMessage: draft,
            platformReplyText: sendRes.replyText,
          })
        : {
            replyText:
              sendRes.replyText
              ?? `Yes, I'm 18+ and open to a real intro in ${cityLabel}!`,
            confirmedAge: selectedCandidate.statedAge ?? 29,
            acceptsNetworkSignup: true,
          };

      const replyNowYear = new Date(this.clock.now()).getUTCFullYear();
      const reading = parseExternalProspectReply(qualDecision.replyText, { nowYear: replyNowYear });
      const confirmedRaw = qualDecision.confirmedAge;
      const statedRaw = selectedCandidate.statedAge;
      const confirmedInvalid = confirmedRaw !== undefined && (!Number.isInteger(confirmedRaw) || !canBeMatched(confirmedRaw) || isMinor(confirmedRaw));
      const statedInvalid = statedRaw !== null && (!Number.isInteger(statedRaw) || !canBeMatched(statedRaw) || isMinor(statedRaw));
      const effectiveAge =
        confirmedInvalid || statedInvalid
          ? null
          : confirmedRaw !== undefined && statedRaw !== null
            ? Math.min(confirmedRaw, statedRaw)
            : confirmedRaw ?? statedRaw ?? (reading.confirmedAdult18Plus ? 25 : null);
      const effectivePhone = qualDecision.phoneE164 ?? reading.phoneE164;
      const phoneHash = effectivePhone ? await this.computePhoneHash(effectivePhone) : undefined;

      // Hard Fence 2: STOP / Opt-out tombstone immediately
      if (reading.optOut) {
        await this.writeSuppressionTombstone(selectedDedupeHash, phoneHash, req.city, "stopped", this.clock.now());
        tombstonesCreated += 1;
        blocked.push({
          reason: "stop_opt_out_tombstoned",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          timestampMs: this.clock.now(),
        });
        if (sendRes.externalThreadId && adapter.disengage) {
          await adapter.disengage(sendRes.externalThreadId, selectedCandidate, "stopped", adapterCtx);
        }
        await advance("closed", { closedReason: "stopped" });
        const attr = this.recordAttribution({
          ticketId,
          appId: req.appId,
          city: req.city,
          channel: selectedCandidate.channel,
          referrerMemberId: req.memberId,
          personaId: persona.id,
          prospectDedupeHash: selectedDedupeHash,
          outcome: "suppressed",
        });
        tickAttributions.push(attr);
        await opts.onAttribution?.(attr);
        const stoppedRec: RunnerSourcingTicketRecord = {
          ...interimTicket,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          replyText: qualDecision.replyText,
          closedReason: coreTicket.closedReason,
          attribution: attr,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, stoppedRec);
        processedTickets.push(stoppedRec);
        continue;
      }

      // Hard Fence 3: Underage reply detected -> permanent underage tombstone
      if (
        reading.underage
        || effectiveAge === null
        || !Number.isInteger(effectiveAge)
        || !canBeMatched(effectiveAge)
        || effectiveAge < ADULT_AGE
        || isMinor(effectiveAge)
      ) {
        await this.writeSuppressionTombstone(selectedDedupeHash, phoneHash, req.city, "underage", this.clock.now());
        tombstonesCreated += 1;
        blocked.push({
          reason: "minor_reply_detected",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          detail: `age=${effectiveAge ?? "unconfirmed"}`,
          timestampMs: this.clock.now(),
        });
        if (sendRes.externalThreadId && adapter.disengage) {
          await adapter.disengage(sendRes.externalThreadId, selectedCandidate, "underage", adapterCtx);
        }
        await advance("closed", { closedReason: "underage" });
        const attr = this.recordAttribution({
          ticketId,
          appId: req.appId,
          city: req.city,
          channel: selectedCandidate.channel,
          referrerMemberId: req.memberId,
          personaId: persona.id,
          prospectDedupeHash: selectedDedupeHash,
          outcome: "blocked",
        });
        tickAttributions.push(attr);
        await opts.onAttribution?.(attr);
        const minorRec: RunnerSourcingTicketRecord = {
          ...interimTicket,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          replyText: qualDecision.replyText,
          closedReason: coreTicket.closedReason,
          attribution: attr,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, minorRec);
        processedTickets.push(minorRec);
        continue;
      }

      // Hard Fence 4: Prompt injection or scam in reply -> red_flag tombstone
      if (reading.injectionLabel || PRE_CONTACT_SCAM_EXTRA_RE.test(qualDecision.replyText)) {
        await this.writeSuppressionTombstone(selectedDedupeHash, phoneHash, req.city, "red_flag", this.clock.now());
        tombstonesCreated += 1;
        blocked.push({
          reason: reading.injectionLabel ? "prompt_injection_detected" : "scam_or_spam_bio",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          timestampMs: this.clock.now(),
        });
        if (sendRes.externalThreadId && adapter.disengage) {
          await adapter.disengage(sendRes.externalThreadId, selectedCandidate, "red_flag", adapterCtx);
        }
        await advance("closed", { closedReason: "red_flag" });
        const attr = this.recordAttribution({
          ticketId,
          appId: req.appId,
          city: req.city,
          channel: selectedCandidate.channel,
          referrerMemberId: req.memberId,
          personaId: persona.id,
          prospectDedupeHash: selectedDedupeHash,
          outcome: "blocked",
        });
        tickAttributions.push(attr);
        await opts.onAttribution?.(attr);
        const flaggedRec: RunnerSourcingTicketRecord = {
          ...interimTicket,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          replyText: qualDecision.replyText,
          closedReason: coreTicket.closedReason,
          attribution: attr,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, flaggedRec);
        processedTickets.push(flaggedRec);
        continue;
      }

      if (reading.intent === "decline") {
        await this.writeSuppressionTombstone(selectedDedupeHash, phoneHash, req.city, "declined", this.clock.now());
        tombstonesCreated += 1;
        await advance("closed", { closedReason: "prospect_declined" });
        const attr = this.recordAttribution({
          ticketId,
          appId: req.appId,
          city: req.city,
          channel: selectedCandidate.channel,
          referrerMemberId: req.memberId,
          personaId: persona.id,
          prospectDedupeHash: selectedDedupeHash,
          outcome: "declined",
        });
        tickAttributions.push(attr);
        await opts.onAttribution?.(attr);
        const declinedRec: RunnerSourcingTicketRecord = {
          ...interimTicket,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          replyText: qualDecision.replyText,
          closedReason: coreTicket.closedReason,
          attribution: attr,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, declinedRec);
        processedTickets.push(declinedRec);
        continue;
      }

      // Only an accepting reply (or a counter-proposal) is positive interest. Skepticism,
      // a photo/social ask, a romantic redirect, or an unclear reply is not a yes: stay in
      // `prospect_qualifying` awaiting a clearer reply, with no tombstone and no member probe.
      if (reading.intent !== "accept" && reading.intent !== "counter") {
        blocked.push({
          reason: "prospect_reply_not_accepted",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          detail: `intent=${reading.intent}`,
          timestampMs: this.clock.now(),
        });
        const awaitingRec: RunnerSourcingTicketRecord = {
          ...interimTicket,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          replyText: qualDecision.replyText,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, awaitingRec);
        processedTickets.push(awaitingRec);
        continue;
      }

      // A phone can first become available in the reply, after the handle-only check.
      if (effectivePhone && await this.isHashSuppressed(selectedDedupeHash, phoneHash, this.clock.now(), effectivePhone, selectedCandidate.contactEmail)) {
        blocked.push({
          reason: "suppressed_tombstone",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          timestampMs: this.clock.now(),
        });
        await advance("closed", { closedReason: "suppressed" });
        continue;
      }

      const preQualStanding = await this.prospectPlatformStanding(effectivePhone, selectedDedupeHash, req.appId, ticketId);
      if (preQualStanding.underage) {
        await this.writeSuppressionTombstone(selectedDedupeHash, phoneHash, req.city, "underage", this.clock.now());
        tombstonesCreated += 1;
        blocked.push({
          reason: "minor_reply_detected",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          detail: "db_prospect_underage",
          timestampMs: this.clock.now(),
        });
        if (sendRes.externalThreadId && adapter.disengage) {
          await adapter.disengage(sendRes.externalThreadId, selectedCandidate, "underage", adapterCtx);
        }
        await advance("closed", { closedReason: "underage" });
        continue;
      }
      if (preQualStanding.optedOut) {
        await this.writeSuppressionTombstone(selectedDedupeHash, phoneHash, req.city, "stopped", this.clock.now());
        tombstonesCreated += 1;
        blocked.push({
          reason: "stop_opt_out_tombstoned",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          detail: "db_prospect_opted_out",
          timestampMs: this.clock.now(),
        });
        if (sendRes.externalThreadId && adapter.disengage) {
          await adapter.disengage(sendRes.externalThreadId, selectedCandidate, "stopped", adapterCtx);
        }
        await advance("closed", { closedReason: "stopped" });
        continue;
      }
      if (preQualStanding.banned || preQualStanding.held) {
        blocked.push({
          reason: "contact_policy_refused",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          detail: preQualStanding.banned ? "prospect_banned" : "prospect_held",
          timestampMs: this.clock.now(),
        });
        if (sendRes.externalThreadId && adapter.disengage) {
          await adapter.disengage(sendRes.externalThreadId, selectedCandidate, preQualStanding.banned ? "banned" : "held", adapterCtx);
        }
        await advance("closed", { closedReason: preQualStanding.banned ? "prospect_banned" : "prospect_held" });
        continue;
      }

      // Prospect qualified as a verified 18+ adult with positive interest!
      qualifiedCount += 1;
      const prospectPlatform = recruitingChannelToProspectPlatform(selectedCandidate.channel);
      const cacheUpsert = await this.prospectCache.upsertProspect({
        id: `ep_${req.city}_${selectedCandidate.platformCandidateId}`,
        city: req.city as CityId,
        sourcePlatform: prospectPlatform,
        assignedPersona: persona,
        platformHandleKey: `${selectedCandidate.channel}:${selectedCandidate.externalHandle}`,
        ...(effectivePhone ? { phoneE164: effectivePhone } : {}),
        firstName: selectedCandidate.firstName,
        statedAge: effectiveAge,
        gender: selectedCandidate.gender,
        seeks: req.memberGender && req.memberGender !== "unknown" ? [req.memberGender] : [],
        neighborhood: selectedCandidate.neighborhood || req.neighborhood || cityLabel,
        rawFacets: {
          interest: selectedCandidate.interests.join(", ") || "coffee",
        },
        consentState: "intro_single_only",
        nowMs: this.clock.now(),
      });
      if (!cacheUpsert.ok) {
        blocked.push({
          reason: "suppressed_tombstone",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          detail: cacheUpsert.reason,
          timestampMs: this.clock.now(),
        });
        await advance("closed", { closedReason: cacheUpsert.reason });
        continue;
      }

      // Persist prospect respecting Dafny app isolation:
      // - `love` -> `platform.external_prospects`
      // - `career` -> firewalled `platform.career_external_referrals`
      if (this.meetup) {
        if (req.appId === "love") {
          const pgProspect = await this.meetup.upsertExternalProspect("love", {
            id: cacheUpsert.record.id,
            city: req.city,
            sourcePlatform: prospectPlatform,
            assignedPersonaId: persona.id,
            dedupeHash: selectedDedupeHash,
            phoneHash: phoneHash ?? null,
            firstName: selectedCandidate.firstName,
            statedAge: effectiveAge,
            gender: selectedCandidate.gender,
            seeks: cacheUpsert.record.seeks,
            neighborhood: selectedCandidate.neighborhood,
            facets: cacheUpsert.record.facets,
            consentState: "intro_single_only",
            expiresAt: this.clock.now() + 30 * DAY,
            nowMs: this.clock.now(),
          }).catch(() => ({ ok: false as const, reason: "expired" as const }));
          if (pgProspect.ok) storedProspectId = pgProspect.id;
        } else if (req.appId === "career") {
          await this.meetup.upsertCareerExternalReferral({
            id: `career_ref_${ticketId}`,
            city: req.city,
            referrerMemberId: req.memberId,
            contactHash: selectedDedupeHash,
            phoneHash: phoneHash ?? null,
            sourcePlatform: selectedCandidate.channel,
            nowMs: this.clock.now(),
          }).catch(() => {});
        }
      }

      await advance("prospect_soft_yes", { prospectDedupeHash: selectedDedupeHash });
      await advance("pair_review_desk");

      // Fail closed when no member-review hook is supplied (unless explicit simulation-mode opt-in):
      // stop cleanly in `pair_review_desk` awaiting real pair review & member approval — NEVER
      // fabricate member approval, meetup completion, attendance, or vouching.
      if (!opts.onMemberReview && !syntheticSim) {
        const attr = this.recordAttribution({
          ticketId,
          appId: req.appId,
          city: req.city,
          channel: selectedCandidate.channel,
          referrerMemberId: req.memberId,
          personaId: persona.id,
          prospectDedupeHash: selectedDedupeHash,
          outcome: "qualified",
        });
        tickAttributions.push(attr);
        await opts.onAttribution?.(attr);
        const awaitingReviewRec: RunnerSourcingTicketRecord = {
          ...interimTicket,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          replyText: qualDecision.replyText,
          attribution: attr,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, awaitingReviewRec);
        processedTickets.push(awaitingReviewRec);
        continue;
      }

      // Build anonymized member probe and check LeakGuard
      const probeText = buildMemberExternalProbeScript({
        activity: req.appId === "career" ? "a quick coffee or intro call" : req.appId === "ntwrk" ? "a daytime public handoff" : "coffee",
        neighborhood: selectedCandidate.neighborhood || req.neighborhood || cityLabel,
        timeOptions: "this Saturday afternoon",
        ageBand: `${Math.floor(effectiveAge / 5) * 5}-${Math.floor(effectiveAge / 5) * 5 + 4}`,
        distancePhrase: "nearby",
        shareableInterest: selectedCandidate.interests[0] ?? "local meetups",
      });
      const probeLeaks = new LeakGuard({ contacts: true }).check(probeText);
      if (probeLeaks.length > 0) {
        await advance("closed", { closedReason: "probe_leak_guard" });
        continue;
      }

      await advance("member_probed");
      memberProbedCount += 1;

      const probedRecord: RunnerSourcingTicketRecord = {
        ...interimTicket,
        state: coreTicket.state,
        stateHistory: [...stateHistory],
        replyText: qualDecision.replyText,
        memberProbeMessage: probeText,
        updatedAtMs: coreTicket.updatedAtMs,
      };

      const memberReview: MemberPairApprovalDecision = opts.onMemberReview
        ? await opts.onMemberReview({
            ticket: probedRecord,
            candidate: selectedCandidate,
            probeText,
          })
        : {
            approved: true,
            meetupCompleted: true,
            memberQualityPositive: true,
            memberVouchedForOthers: true,
            safetyOrRedFlag: false,
            catfishOrAgeMismatch: false,
          };

      if (!memberReview.approved) {
        await advance("closed", { closedReason: "member_declined" });
        const attr = this.recordAttribution({
          ticketId,
          appId: req.appId,
          city: req.city,
          channel: selectedCandidate.channel,
          referrerMemberId: req.memberId,
          personaId: persona.id,
          prospectDedupeHash: selectedDedupeHash,
          outcome: "declined",
        });
        tickAttributions.push(attr);
        await opts.onAttribution?.(attr);
        const declinedMemberRec: RunnerSourcingTicketRecord = {
          ...probedRecord,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          closedReason: coreTicket.closedReason,
          attribution: attr,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, declinedMemberRec);
        processedTickets.push(declinedMemberRec);
        continue;
      }

      await advance("member_yes");
      await advance("prospect_sms_optin");
      await advance("venue_verified_booked");
      await advance("pre_brief");
      await advance("active_arrival");

      if (memberReview.meetupCompleted !== true) {
        const attr = this.recordAttribution({
          ticketId,
          appId: req.appId,
          city: req.city,
          channel: selectedCandidate.channel,
          referrerMemberId: req.memberId,
          personaId: persona.id,
          prospectDedupeHash: selectedDedupeHash,
          outcome: "qualified",
        });
        tickAttributions.push(attr);
        await opts.onAttribution?.(attr);
        const pendingMeetupRec: RunnerSourcingTicketRecord = {
          ...probedRecord,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          offAppSmsOptedIn: coreTicket.offAppSmsOptedIn,
          attribution: attr,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, pendingMeetupRec);
        processedTickets.push(pendingMeetupRec);
        continue;
      }

      await advance("completed");
      await advance("member_followup");
      await advance("quality_gate");

      // Enforce formal Dafny quality gate (`canInviteExternalProspectToNetwork`) before warm invite
      const warmStanding = await this.prospectPlatformStanding(effectivePhone, selectedDedupeHash, req.appId, ticketId);
      const inviteGate: InviteExternalProspectInput = {
        meetupCompleted: true,
        memberAttended: true,
        prospectAttended: true,
        safetyOrRedFlag: Boolean(memberReview.safetyOrRedFlag) || warmStanding.held,
        catfishOrAgeMismatch: Boolean(memberReview.catfishOrAgeMismatch) || warmStanding.underage,
        memberQualityPositive: memberReview.memberQualityPositive === true,
        memberVouchedForOthers: Boolean(memberReview.memberVouchedForOthers),
        statedAge: effectiveAge,
        optedOut: warmStanding.optedOut,
        banned: warmStanding.banned,
        alreadyMember: warmStanding.alreadyMember,
        inviteAttempts: warmStanding.inviteAttempts,
        safeFollowupWindow: true,
      };
      const warmInvite = buildAutonomousWarmInviteScript(inviteGate, {
        appId: req.appId,
        memberFirstName: req.memberFirstName ?? "your match",
        cityName: cityLabel,
      });
      if (!warmInvite.ok || !canInviteExternalProspectToNetwork(inviteGate)) {
        blocked.push({
          reason: "quality_gate_failed",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          detail: warmInvite.ok ? "quality_gate_failed" : warmInvite.reason,
          timestampMs: this.clock.now(),
        });
        if (memberReview.safetyOrRedFlag || memberReview.catfishOrAgeMismatch) {
          await this.writeSuppressionTombstone(selectedDedupeHash, phoneHash, req.city, "red_flag", this.clock.now());
          tombstonesCreated += 1;
          if (sendRes.externalThreadId && adapter.disengage) {
            await adapter.disengage(sendRes.externalThreadId, selectedCandidate, "red_flag", adapterCtx);
          }
        }
        await advance("closed", { closedReason: "quality_gate_failed" });
        const failedGateRec: RunnerSourcingTicketRecord = {
          ...probedRecord,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          closedReason: coreTicket.closedReason,
          offAppSmsOptedIn: coreTicket.offAppSmsOptedIn,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, failedGateRec);
        processedTickets.push(failedGateRec);
        continue;
      }

      const movedToWarmInvite = await advance("warm_invite", { inviteGateInput: inviteGate });
      if (!movedToWarmInvite) {
        blocked.push({
          reason: "quality_gate_failed",
          channel: selectedCandidate.channel,
          candidateId: selectedCandidate.platformCandidateId,
          memberId: req.memberId,
          ticketId,
          detail: "warm_invite_db_rejected",
          timestampMs: this.clock.now(),
        });
        await advance("closed", { closedReason: "warm_invite_db_rejected" });
        const dbRejectedRec: RunnerSourcingTicketRecord = {
          ...probedRecord,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          closedReason: coreTicket.closedReason,
          offAppSmsOptedIn: coreTicket.offAppSmsOptedIn,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, dbRejectedRec);
        processedTickets.push(dbRejectedRec);
        continue;
      }

      // Dispatch follow-up / platform completion action where supported
      if (sendRes.externalThreadId && adapter.sendFollowup) {
        await adapter.sendFollowup(sendRes.externalThreadId, selectedCandidate, warmInvite.text, adapterCtx).catch(() => {});
      }
      warmInvitesSent += 1;
      const inviteSentAtMs = this.clock.now();

      const invitedRec: RunnerSourcingTicketRecord = {
        ...probedRecord,
        state: coreTicket.state,
        stateHistory: [...stateHistory],
        warmInviteMessage: warmInvite.text,
        offAppSmsOptedIn: coreTicket.offAppSmsOptedIn,
        updatedAtMs: coreTicket.updatedAtMs,
      };

      const conversionDecision: ProspectConversionDecision = opts.onProspectConvert
        ? await opts.onProspectConvert({
            ticket: invitedRec,
            candidate: selectedCandidate,
            warmInviteMessage: warmInvite.text,
            phoneE164: effectivePhone,
          })
        : syntheticSim
          ? {
              converted: qualDecision.acceptsNetworkSignup !== false,
              memberId: `conv_${req.appId}_${selectedCandidate.platformCandidateId}`,
            }
          : {
              // Fail closed when no conversion hook is supplied: keep ticket in `warm_invite`
              // awaiting a real signup — NEVER fabricate a synthetic `conv_*` conversion.
              converted: false,
            };

      const convertedMemberId = conversionDecision.memberId?.trim()
        || (syntheticSim ? `conv_${req.appId}_${selectedCandidate.platformCandidateId}` : undefined);

      if (conversionDecision.converted && convertedMemberId) {
        await advance("closed", { closedReason: "converted" });
        conversionsRecorded += 1;

        if (this.meetup) {
          if (req.appId === "love") {
            await this.meetup.convertExternalProspectByPhoneHash(
              phoneHash ?? "",
              convertedMemberId,
              "love",
              this.clock.now(),
              [selectedDedupeHash],
            ).catch(() => {});
          } else if (req.appId === "career") {
            await this.meetup.convertCareerExternalReferral(
              phoneHash ?? "",
              convertedMemberId,
              this.clock.now(),
              [selectedDedupeHash],
            ).catch(() => {});
          }
        }

        const attr = this.recordAttribution({
          ticketId,
          appId: req.appId,
          city: req.city,
          channel: selectedCandidate.channel,
          referrerMemberId: req.memberId,
          personaId: persona.id,
          prospectDedupeHash: selectedDedupeHash,
          convertedMemberId,
          inviteSentAtMs,
          convertedAtMs: this.clock.now(),
          outcome: "converted",
        });
        tickAttributions.push(attr);
        await opts.onAttribution?.(attr);

        const finalRec: RunnerSourcingTicketRecord = {
          ...invitedRec,
          state: coreTicket.state,
          stateHistory: [...stateHistory],
          converted: true,
          convertedMemberId,
          closedReason: coreTicket.closedReason,
          attribution: attr,
          updatedAtMs: coreTicket.updatedAtMs,
        };
        this.ticketStore.set(ticketId, finalRec);
        processedTickets.push(finalRec);
        this.log(`[external-matchmaker] converted ${selectedCandidate.channel}:${selectedCandidate.platformCandidateId} -> ${convertedMemberId} (${req.appId}:${req.city})`);
      } else {
        const attr = this.recordAttribution({
          ticketId,
          appId: req.appId,
          city: req.city,
          channel: selectedCandidate.channel,
          referrerMemberId: req.memberId,
          personaId: persona.id,
          prospectDedupeHash: selectedDedupeHash,
          inviteSentAtMs,
          outcome: "warm_invited",
        });
        tickAttributions.push(attr);
        await opts.onAttribution?.(attr);
        const warmOnlyRec: RunnerSourcingTicketRecord = {
          ...invitedRec,
          attribution: attr,
        };
        this.ticketStore.set(ticketId, warmOnlyRec);
        processedTickets.push(warmOnlyRec);
      }
    }

    return {
      enabled: true,
      ticketsProcessed: processedTickets.length,
      channelsScouted: [...channelsScouted],
      prospectsScouted,
      outreachSent,
      qualifiedCount,
      memberProbedCount,
      warmInvitesSent,
      conversionsRecorded,
      tombstonesCreated,
      blocked,
      tickets: processedTickets,
      attributions: tickAttributions,
    };
  }

  private recordAttribution(input: {
    ticketId: string;
    appId: AppId;
    city: City;
    channel: ExternalRecruitingChannel;
    referrerMemberId: MemberId;
    personaId: string;
    prospectDedupeHash: string;
    convertedMemberId?: string;
    inviteSentAtMs?: number;
    convertedAtMs?: number;
    outcome: ExternalMatchmakerAttributionRecord["outcome"];
  }): ExternalMatchmakerAttributionRecord {
    const rec: ExternalMatchmakerAttributionRecord = {
      ...input,
      utmSource: `ext_matchmaker_${input.channel}`,
      utmMedium: "external_matchmaker",
      utmCampaign: `${input.appId}_${input.city}`,
    };
    this.attributionLog.push(rec);
    return rec;
  }
}
