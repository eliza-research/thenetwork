import {
  canBeMatched,
  DAY,
  externalAttributionLabel,
  externalDefaultMinInNetwork,
  externalDefaultWaitHours,
  externalFallbackBudgetAllowed,
  externalFallbackTriggered,
  externalRecAllowedForAge,
  externalRecAllowedInApp,
  type AppId,
  type City,
  type Clock,
  type ExternalRecAction,
  type ExternalRecDomain,
  type ExternalRecKind,
  type ExternalRecProviderId,
  type ExternalRecommendation,
  type MemberId,
} from "@thenetwork/core";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import {
  CompositeExternalRecProvider,
  CraigslistProvider,
  createCareerExternalProviders,
  EventbriteEventsProvider,
  LumaEventsProvider,
  MeetupEventsProvider,
  MunicipalOpenDataProvider,
  SimulatedExternalProvider,
  SinglesCuratedEventsProvider,
  type ExternalRecProvider,
} from "../../platform/src/external-recs/index.ts";

export interface FallbackProviderConfig {
  readonly clock: Clock;
  readonly sql?: SQL | null;
  readonly env?: Record<string, string | undefined>;
  readonly allowLiveNetwork?: boolean;
  readonly providers?: readonly ExternalRecProvider[];
}

export function createDefaultExternalRecProvider(cfg: FallbackProviderConfig): CompositeExternalRecProvider {
  const allowLiveNetwork = cfg.allowLiveNetwork ?? false;
  const providers: ExternalRecProvider[] = cfg.providers
    ? [...cfg.providers]
    : allowLiveNetwork
      ? [
          new MunicipalOpenDataProvider(),
          new MeetupEventsProvider(),
          new LumaEventsProvider(),
          new EventbriteEventsProvider(),
          new CraigslistProvider(),
          new SinglesCuratedEventsProvider(),
          ...createCareerExternalProviders(),
        ]
      : [new SimulatedExternalProvider()];
  return new CompositeExternalRecProvider({
    clock: cfg.clock,
    providers,
    sql: cfg.sql ?? null,
    env: cfg.env ?? {},
    allowLiveNetwork,
  });
}

export interface ExternalFallbackTriggerInput {
  readonly inNetworkCount: number;
  readonly hoursWaited: number;
  readonly minInNetwork?: number;
  readonly waitHours?: number;
  readonly memberRequested?: boolean;
}

export interface ExternalFallbackFetchInput {
  readonly appId: AppId;
  readonly memberId: MemberId;
  readonly memberAge: number;
  readonly city: City;
  readonly domain: ExternalRecDomain;
  readonly kind?: ExternalRecKind;
  readonly candidateTags: readonly string[];
  readonly category?: string;
  readonly limit?: number;
  readonly inNetworkCount: number;
  readonly hoursWaited: number;
  readonly memberRequested?: boolean;
  readonly memberName?: string;
  readonly memberPhone?: string;
  readonly memberEmail?: string;
  readonly memberNeighborhood?: string;
  readonly privateFacts?: readonly string[];
  readonly excludedEmployers?: readonly string[];
  readonly redLines?: {
    readonly strictSober?: boolean;
    readonly nonDrinker?: boolean;
    readonly lowWalking?: boolean;
    readonly lowNoise?: boolean;
    readonly daytimeOnly?: boolean;
  };
  readonly offset?: number;
}

export interface ExternalFallbackResult {
  readonly triggered: boolean;
  readonly blockedReason?: string;
  readonly recs: readonly ExternalRecommendation[];
  readonly publicLinks: readonly string[];
  readonly body?: string;
}

export interface ExternalFeedbackRecordInput {
  readonly appId: AppId;
  readonly memberId: MemberId;
  readonly memberAge: number;
  readonly recId: string;
  readonly provider: ExternalRecProviderId;
  readonly domain: ExternalRecDomain;
  readonly city: City;
  readonly tags?: readonly string[];
  readonly action: ExternalRecAction;
  readonly simHashHex?: string;
  readonly now?: number;
}

export interface SupplyGapPocketSignal {
  readonly city: City;
  readonly domain: ExternalRecDomain;
  readonly tags: readonly string[];
  readonly distinctAdults: number;
  readonly engagementCount: number;
  readonly observedAt: number;
}

export type FallbackSmsCommand =
  | { readonly kind: "more" }
  | { readonly kind: "skip" }
  | { readonly kind: "save"; readonly index: number }
  | { readonly kind: "report"; readonly index: number };

const MORE_CMD_RE = /^\s*(?:more|show\s+more|more\s+ideas|next)\s*[.!?]*\s*$/i;
const SKIP_CMD_RE = /^\s*(?:skip|pass|not\s+interested)\s*[.!?]*\s*$/i;
const SAVE_CMD_RE = /^\s*(?:save|bookmark|like)\s+#?(\d{1,2})\s*[.!?]*\s*$/i;
const REPORT_CMD_RE = /^\s*(?:report|flag|scam)\s+#?(\d{1,2})\s*[.!?]*\s*$/i;

export function parseFallbackSmsCommand(text: string): FallbackSmsCommand | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (MORE_CMD_RE.test(trimmed)) return { kind: "more" };
  if (SKIP_CMD_RE.test(trimmed)) return { kind: "skip" };
  const save = SAVE_CMD_RE.exec(trimmed);
  if (save) {
    const index = Number(save[1]);
    if (Number.isInteger(index) && index >= 1 && index <= 20) return { kind: "save", index };
  }
  const report = REPORT_CMD_RE.exec(trimmed);
  if (report) {
    const index = Number(report[1]);
    if (Number.isInteger(index) && index >= 1 && index <= 20) return { kind: "report", index };
  }
  return undefined;
}

function defaultKindForDomain(domain: ExternalRecDomain, isMinor: boolean): ExternalRecKind {
  if (isMinor) return "ExtPublicMunicipalEvent";
  switch (domain) {
    case "dating":
      return "ExtDatingSingles";
    case "business":
      return "ExtJobOrGig";
    case "exchange":
      return "ExtClassifiedExchange";
    case "friendship":
    default:
      return "ExtPublicEvent";
  }
}

function isMissingRelation(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  return code === "42P01";
}

interface MemberFallbackSession {
  readonly appId: AppId;
  readonly city: City;
  readonly domain: ExternalRecDomain;
  readonly kind: ExternalRecKind;
  readonly candidateTags: readonly string[];
  readonly category?: string;
  readonly shownIds: Set<string>;
  readonly lastShown: readonly ExternalRecommendation[];
  readonly offset: number;
  readonly updatedAt: number;
}

export function formatExternalRecsSms(
  recs: readonly ExternalRecommendation[],
  opts: { readonly includeControls?: boolean; readonly label?: string } = {},
): { readonly body: string; readonly publicLinks: string[] } {
  if (recs.length === 0) return { body: "", publicLinks: [] };
  const label = opts.label ?? externalAttributionLabel;
  const publicLinks: string[] = [];
  const lines = recs.map((rec, idx) => {
    publicLinks.push(rec.url);
    const where = rec.venue ? rec.venue : rec.city.toUpperCase();
    const title = rec.title.trim().slice(0, 80);
    return `${idx + 1}. ${title} (${where}) — ${rec.url}`;
  });
  const footer = opts.includeControls === false
    ? ""
    : ' Reply "save 1", "report 1", "more", or "skip".';
  return {
    body: `${label}:\n${lines.join("\n")}${footer}`,
    publicLinks,
  };
}

export class ExternalFallbackOrchestrator {
  readonly provider: CompositeExternalRecProvider;
  private readonly clock: Clock;
  private readonly onSupplyGap?: (signal: SupplyGapPocketSignal) => Promise<void> | void;
  private readonly sessions = new Map<string, MemberFallbackSession>();

  constructor(opts: {
    readonly clock: Clock;
    readonly provider?: CompositeExternalRecProvider;
    readonly sql?: SQL | null;
    readonly env?: Record<string, string | undefined>;
    readonly allowLiveNetwork?: boolean;
    readonly onSupplyGap?: (signal: SupplyGapPocketSignal) => Promise<void> | void;
  }) {
    this.clock = opts.clock;
    this.provider = opts.provider ?? createDefaultExternalRecProvider({
      clock: opts.clock,
      sql: opts.sql,
      env: opts.env,
      allowLiveNetwork: opts.allowLiveNetwork,
    });
    this.onSupplyGap = opts.onSupplyGap;
  }

  private sessionKey(appId: AppId, memberId: MemberId): string {
    return `${appId}:${memberId}`;
  }

  hasActiveSession(appId: AppId, memberId: MemberId, maxAgeMs = 24 * 3_600_000): boolean {
    const s = this.sessions.get(this.sessionKey(appId, memberId));
    return !!s && this.clock.now() - s.updatedAt <= maxAgeMs && s.lastShown.length > 0;
  }

  clearMemberSession(appId: AppId, memberId: MemberId): void {
    this.sessions.delete(this.sessionKey(appId, memberId));
  }

  shouldTrigger(input: ExternalFallbackTriggerInput): boolean {
    const minInNetwork = input.minInNetwork ?? externalDefaultMinInNetwork;
    const waitHours = input.waitHours ?? externalDefaultWaitHours;
    if (input.memberRequested && input.inNetworkCount < minInNetwork) return true;
    return externalFallbackTriggered(input.inNetworkCount, minInNetwork, input.hoursWaited, waitHours);
  }

  async checkBudget(tx: SQL | null, appId: AppId, memberId: MemberId, now = this.clock.now()): Promise<boolean> {
    if (!tx) return true;
    try {
      const dayAgo = new Date(now - DAY);
      const weekAgo = new Date(now - 7 * DAY);
      const [row] = await tx<{ daily: number; weekly: number }[]>`
        select
          count(*) filter (where created_at >= ${dayAgo})::int as daily,
          count(*) filter (where created_at >= ${weekAgo})::int as weekly
        from network.external_rec_feedback
        where app_id = ${appId} and member_id = ${memberId} and action = 'shown'`;
      return externalFallbackBudgetAllowed(Number(row?.daily ?? 0), Number(row?.weekly ?? 0), false);
    } catch (err) {
      if (isMissingRelation(err)) return true;
      throw err;
    }
  }

  async fetchRecommendations(tx: SQL | null, input: ExternalFallbackFetchInput): Promise<ExternalFallbackResult> {
    const now = this.clock.now();
    if (!this.shouldTrigger(input)) {
      return { triggered: false, recs: [], publicLinks: [] };
    }

    const isMinor = !canBeMatched(input.memberAge);
    const domain: ExternalRecDomain = isMinor ? "friendship" : input.domain;
    const kind: ExternalRecKind = isMinor
      ? "ExtPublicMunicipalEvent"
      : (input.kind ?? defaultKindForDomain(domain, false));

    if (!externalRecAllowedInApp(input.appId, kind)) {
      return { triggered: false, blockedReason: "app_disallowed", recs: [], publicLinks: [] };
    }
    if (isMinor && !externalRecAllowedForAge(kind, "AudienceAllAges", true, input.memberAge)) {
      return { triggered: false, blockedReason: "age_disallowed", recs: [], publicLinks: [] };
    }

    const budgetOk = await this.checkBudget(tx, input.appId, input.memberId, now);
    if (!budgetOk) {
      return { triggered: false, blockedReason: "budget_exceeded", recs: [], publicLinks: [] };
    }

    const limit = Math.max(1, Math.min(5, input.limit ?? 3));
    const offset = Math.max(0, input.offset ?? 0);

    const res = await this.provider.query({
      appId: input.appId,
      city: input.city,
      domain,
      kind,
      memberAge: input.memberAge,
      candidateTags: input.candidateTags,
      ...(input.category ? { category: input.category } : {}),
      limit: Math.min(12, limit + offset + 3),
      ...(input.memberName ? { memberName: input.memberName } : {}),
      ...(input.memberPhone ? { memberPhone: input.memberPhone } : {}),
      ...(input.memberEmail ? { memberEmail: input.memberEmail } : {}),
      ...(input.memberNeighborhood ? { memberNeighborhood: input.memberNeighborhood } : {}),
      ...(input.privateFacts ? { privateFacts: input.privateFacts } : {}),
      ...(input.excludedEmployers ? { excludedEmployers: input.excludedEmployers } : {}),
      ...(input.redLines ? { redLines: input.redLines } : {}),
    });

    if (!res.ok) {
      return { triggered: false, blockedReason: res.blockedReason ?? "provider_unavailable", recs: [], publicLinks: [] };
    }

    const session = this.sessions.get(this.sessionKey(input.appId, input.memberId));
    const dismissed = await this.memberHiddenRecIds(tx, input.appId, input.memberId);
    const filtered = res.items.filter(item => {
      if (dismissed.has(item.id)) return false;
      if (session && offset > 0 && session.shownIds.has(item.id)) return false;
      if (isMinor && (item.audienceCeiling !== "AudienceAllAges" || !item.vettedAllAges)) return false;
      return externalRecAllowedForAge(item.kind, item.audienceCeiling, item.vettedAllAges, input.memberAge)
        && externalRecAllowedInApp(input.appId, item.kind);
    });

    const page = filtered.slice(0, limit);
    if (page.length === 0) {
      return { triggered: true, recs: [], publicLinks: [] };
    }

    for (const rec of page) {
      await this.recordFeedback(tx, {
        appId: input.appId,
        memberId: input.memberId,
        memberAge: input.memberAge,
        recId: rec.id,
        provider: rec.provider,
        domain,
        city: input.city,
        tags: rec.tags,
        action: "shown",
        simHashHex: rec.simHashHex,
        now,
      });
    }

    const shownIds = new Set(session?.shownIds ?? []);
    for (const rec of page) shownIds.add(rec.id);
    this.sessions.set(this.sessionKey(input.appId, input.memberId), {
      appId: input.appId,
      city: input.city,
      domain,
      kind,
      candidateTags: [...input.candidateTags],
      ...(input.category ? { category: input.category } : {}),
      shownIds,
      lastShown: page,
      offset: offset + page.length,
      updatedAt: now,
    });

    const formatted = formatExternalRecsSms(page);
    return {
      triggered: true,
      recs: page,
      publicLinks: formatted.publicLinks,
      body: formatted.body,
    };
  }

  private async memberHiddenRecIds(tx: SQL | null, appId: AppId, memberId: MemberId): Promise<Set<string>> {
    if (!tx) return new Set();
    try {
      const rows = await tx<{ rec_id: string }[]>`
        select distinct rec_id from network.external_rec_feedback
        where app_id = ${appId} and member_id = ${memberId}
          and action in ('dismissed', 'reported_scam')`;
      return new Set(rows.map(r => r.rec_id));
    } catch (err) {
      if (isMissingRelation(err)) return new Set();
      throw err;
    }
  }

  async recordVerifiedMemberFeedback(
    tx: SQL | null,
    input: {
      readonly appId: AppId;
      readonly memberId: MemberId;
      readonly memberAge: number;
      readonly recId: string;
      readonly action: ExternalRecAction;
      readonly now?: number;
    },
  ): Promise<boolean> {
    if (input.action === "shown") return false;
    const session = this.sessions.get(this.sessionKey(input.appId, input.memberId));
    const fromSession = session?.lastShown.find(r => r.id === input.recId);
    if (fromSession) {
      await this.recordFeedback(tx, {
        appId: input.appId,
        memberId: input.memberId,
        memberAge: input.memberAge,
        recId: fromSession.id,
        provider: fromSession.provider,
        domain: fromSession.domain,
        city: fromSession.city,
        tags: fromSession.tags,
        action: input.action,
        simHashHex: fromSession.simHashHex,
        now: input.now,
      });
      return true;
    }
    if (!tx) return false;
    try {
      const [shown] = await tx<{
        provider: ExternalRecProviderId;
        domain: ExternalRecDomain;
        city: City;
        tags: string[];
      }[]>`
        select provider, domain, city, tags from network.external_rec_feedback
        where app_id = ${input.appId}
          and member_id = ${input.memberId}
          and rec_id = ${input.recId}
          and action = 'shown'
        order by created_at desc
        limit 1`;
      if (!shown) return false;
      await this.recordFeedback(tx, {
        appId: input.appId,
        memberId: input.memberId,
        memberAge: input.memberAge,
        recId: input.recId,
        provider: shown.provider,
        domain: shown.domain,
        city: shown.city,
        tags: Array.isArray(shown.tags) ? shown.tags : [],
        action: input.action,
        now: input.now,
      });
      return true;
    } catch (err) {
      if (isMissingRelation(err)) return false;
      throw err;
    }
  }

  async recordFeedback(tx: SQL | null, input: ExternalFeedbackRecordInput): Promise<void> {
    const now = input.now ?? this.clock.now();
    if (input.action === "reported_scam") {
      await this.provider.quarantineKey(input.recId, "rec_id", "member_reported_scam");
      if (input.simHashHex) {
        await this.provider.quarantineKey(input.simHashHex, "simhash", "member_reported_scam");
      }
    }
    if (!tx) return;
    try {
      await tx`
        insert into network.external_rec_feedback (app_id, member_id, rec_id, provider, domain, city, tags, action, created_at)
        values (
          ${input.appId},
          ${input.memberId},
          ${input.recId},
          ${input.provider},
          ${input.domain},
          ${input.city},
          ${tx.array([...(input.tags ?? [])], "TEXT")},
          ${input.action},
          ${new Date(now)}
        )`;
    } catch (err) {
      if (!isMissingRelation(err)) throw err;
    }

    // Emit k>=5 adult-only supply-gap pocket signal when engaged adults cross the anonymity threshold.
    if (
      canBeMatched(input.memberAge)
      && this.onSupplyGap
      && (input.action === "clicked" || input.action === "liked" || input.action === "saved" || input.action === "went")
    ) {
      await this.maybeEmitSupplyGapPocket(tx, input.city, input.domain, input.tags ?? [], now);
    }
  }

  private async maybeEmitSupplyGapPocket(
    tx: SQL,
    city: City,
    domain: ExternalRecDomain,
    tags: readonly string[],
    now: number,
  ): Promise<void> {
    if (!this.onSupplyGap) return;
    try {
      const since = new Date(now - 30 * DAY);
      const [row] = await tx<{ adults: number; engagements: number }[]>`
        select
          count(distinct f.member_id)::int as adults,
          count(*)::int as engagements
        from network.external_rec_feedback f
        join network.members m on m.app_id = f.app_id and m.id = f.member_id
        where f.city = ${city}
          and f.domain = ${domain}
          and f.action in ('clicked', 'liked', 'saved', 'went')
          and f.created_at >= ${since}
          and m.age >= 18`;
      const adults = Number(row?.adults ?? 0);
      const engagements = Number(row?.engagements ?? 0);
      if (adults >= 5) {
        await this.onSupplyGap({
          city,
          domain,
          tags: [...tags].slice(0, 6),
          distinctAdults: adults,
          engagementCount: engagements,
          observedAt: now,
        });
      }
    } catch (err) {
      if (!isMissingRelation(err)) throw err;
    }
  }

  async handleSmsCommand(
    tx: SQL | null,
    opts: {
      readonly appId: AppId;
      readonly memberId: MemberId;
      readonly memberAge: number;
      readonly command: FallbackSmsCommand;
    },
  ): Promise<{ readonly body: string; readonly publicLinks: readonly string[] } | undefined> {
    const session = this.sessions.get(this.sessionKey(opts.appId, opts.memberId));
    if (!session || session.lastShown.length === 0) return undefined;
    const now = this.clock.now();

    if (opts.command.kind === "skip") {
      for (const rec of session.lastShown) {
        await this.recordFeedback(tx, {
          appId: opts.appId,
          memberId: opts.memberId,
          memberAge: opts.memberAge,
          recId: rec.id,
          provider: rec.provider,
          domain: session.domain,
          city: session.city,
          tags: rec.tags,
          action: "dismissed",
          simHashHex: rec.simHashHex,
          now,
        });
      }
      this.clearMemberSession(opts.appId, opts.memberId);
      return { body: "Got it — skipped those external picks. I'll keep looking inside The Network.", publicLinks: [] };
    }

    if (opts.command.kind === "save") {
      const rec = session.lastShown[opts.command.index - 1];
      if (!rec) return { body: `Pick a number between 1 and ${session.lastShown.length} to save.`, publicLinks: [] };
      await this.recordFeedback(tx, {
        appId: opts.appId,
        memberId: opts.memberId,
        memberAge: opts.memberAge,
        recId: rec.id,
        provider: rec.provider,
        domain: session.domain,
        city: session.city,
        tags: rec.tags,
        action: "saved",
        simHashHex: rec.simHashHex,
        now,
      });
      return { body: `Saved #${opts.command.index} (${rec.title}).`, publicLinks: [] };
    }

    if (opts.command.kind === "report") {
      const rec = session.lastShown[opts.command.index - 1];
      if (!rec) return { body: `Pick a number between 1 and ${session.lastShown.length} to report.`, publicLinks: [] };
      await this.recordFeedback(tx, {
        appId: opts.appId,
        memberId: opts.memberId,
        memberAge: opts.memberAge,
        recId: rec.id,
        provider: rec.provider,
        domain: session.domain,
        city: session.city,
        tags: rec.tags,
        action: "reported_scam",
        simHashHex: rec.simHashHex,
        now,
      });
      return { body: `Thanks — reported and hidden #${opts.command.index} (${rec.title}).`, publicLinks: [] };
    }

    // "more"
    const next = await this.fetchRecommendations(tx, {
      appId: opts.appId,
      memberId: opts.memberId,
      memberAge: opts.memberAge,
      city: session.city,
      domain: session.domain,
      kind: session.kind,
      candidateTags: session.candidateTags,
      ...(session.category ? { category: session.category } : {}),
      inNetworkCount: 0,
      hoursWaited: externalDefaultWaitHours,
      memberRequested: true,
      offset: session.offset,
      limit: 3,
    });
    if (!next.body) {
      return { body: "That's all the public options I have right now. I'll text you when someone in The Network matches.", publicLinks: [] };
    }
    return { body: next.body, publicLinks: next.publicLinks };
  }
}

export async function purgeExpiredExternalRecCache(tx: SQL, now: number): Promise<number> {
  try {
    const rows = await tx<{ cache_key: string }[]>`
      delete from platform.external_rec_cache
      where expires_at <= ${new Date(now)}
      returning cache_key`;
    return rows.length;
  } catch (err) {
    if (isMissingRelation(err)) return 0;
    throw err;
  }
}
