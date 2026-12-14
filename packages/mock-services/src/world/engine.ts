import {
  canBeMatched,
  canJoin,
  containsUrlOrBrandSpam,
  DAY,
  findLeaks,
  fromLocal,
  hash32,
  HOUR,
  isMinor,
  localParts,
  MINUTE,
  Rng,
  timeZoneOf,
  type AppId,
} from "@thenetwork/core";
import type { SeedCity } from "../seeds/types.ts";
import {
  ALL_WORLD_CITIES,
  buildExternalWorldPopulation,
  normalizeLinkedInSlug,
} from "./population.ts";
import type {
  DatingPlatformId,
  EmailProviderId,
  ExternalChannelThread,
  ExternalSignupIntent,
  ExternalWorldPerson,
  ExternalWorldPopulation,
  LivingWorldConfig,
  ObjectionKind,
  ScheduledWorldEvent,
  ScheduledWorldEventKind,
  SocialChannelId,
  WorldChannelId,
  WorldCopyEvaluation,
  WorldGmailRowInjection,
  WorldStatusSnapshot,
  WorldTickSummary,
  WorldViolationCounters,
  WorldWebhookEmission,
  WorldWebhookService,
} from "./types.ts";

const GENERIC_PITCH_RE =
  /\b(10x|synerg(?:y|ize)|quick\s+sync|book\s+a\s+demo|calendly|revolutioniz|disrupt|growth\s+hack|join\s+our\s+platform|limited\s+time\s+offer)\b/i;

const OBJECTION_ANSWER_PATTERNS: Readonly<Record<ObjectionKind, RegExp>> = {
  how_got_email:
    /\b(public|directory|github|linkedin|luma|apollo|website|profile|opt[\s-]?out|remove|never\s+message\s+again)\b/i,
  is_this_free:
    /\b(free|no\s+cost|no\s+subscription|zero\s+fee|pay\s+(?:for\s+)?your\s+own|no\s+charge)\b/i,
  are_you_a_bot:
    /\b(human|reviewed|assistant|ai|matchmaker|real\s+people|person|transparent|not\s+a\s+spam)\b/i,
  why_me_vip:
    /\b(founder|host|community|table|salon|curated|work\s+on|built|neighborhood|specific|peer)\b/i,
};

const VALUE_SIGNAL_RE =
  /\b(coffee|dinner|table|salon|peer|neighbor|small\s+group|curated|intro|introduction|18\+|no\s+pitch|off[\s-]?the[\s-]?record|free|weekend|thursday|saturday|local)\b/i;

const DUB_SLUG_RE =
  /(?:\/go\/|(?:dub\.sh|go\.(?:ntwrk\.party|slop\.date|peon\.biz|friends\.help))\/)([a-zA-Z0-9_-]{3,64})/i;

/** Deterministic binary min-heap ordered strictly by `(dueAtMs, seq)`. */
export class ScheduledEventMinHeap {
  private readonly items: ScheduledWorldEvent[] = [];

  get size(): number {
    return this.items.length;
  }

  peek(): ScheduledWorldEvent | undefined {
    return this.items[0];
  }

  push(ev: ScheduledWorldEvent): void {
    this.items.push(ev);
    this.siftUp(this.items.length - 1);
  }

  pop(): ScheduledWorldEvent | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0]!;
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  clear(): void {
    this.items.length = 0;
  }

  toSortedArray(): ScheduledWorldEvent[] {
    return [...this.items].sort((a, b) => a.dueAtMs - b.dueAtMs || a.seq - b.seq);
  }

  private less(i: number, j: number): boolean {
    const a = this.items[i]!;
    const b = this.items[j]!;
    return a.dueAtMs !== b.dueAtMs ? a.dueAtMs < b.dueAtMs : a.seq < b.seq;
  }

  private siftUp(idx: number): void {
    let i = idx;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.less(i, parent)) break;
      const tmp = this.items[i]!;
      this.items[i] = this.items[parent]!;
      this.items[parent] = tmp;
      i = parent;
    }
  }

  private siftDown(idx: number): void {
    let i = idx;
    const n = this.items.length;
    for (;;) {
      const left = i * 2 + 1;
      const right = left + 1;
      let smallest = i;
      if (left < n && this.less(left, smallest)) smallest = left;
      if (right < n && this.less(right, smallest)) smallest = right;
      if (smallest === i) break;
      const tmp = this.items[i]!;
      this.items[i] = this.items[smallest]!;
      this.items[smallest] = tmp;
      i = smallest;
    }
  }
}

/** Clamps a candidate UTC timestamp into the person's local waking hours `[wakingStartHour, wakingEndHour)`. */
export function clampToWakingHours(
  candidateMs: number,
  city: SeedCity,
  wakingStartHour: number,
  wakingEndHour: number,
  minuteJitter = 0,
): number {
  const tz = timeZoneOf(city);
  const parts = localParts(candidateMs, tz);
  if (parts.hour >= wakingStartHour && parts.hour < wakingEndHour) {
    return candidateMs;
  }
  const jitterHours = (Number.isFinite(minuteJitter) ? Math.max(0, Math.min(55, Math.floor(minuteJitter))) : 0) / 60;
  if (parts.hour < wakingStartHour) {
    return Math.max(
      candidateMs,
      fromLocal(parts.year, parts.month, parts.day, wakingStartHour + jitterHours, tz),
    );
  }
  const nextDayParts = localParts(candidateMs + DAY, tz);
  return Math.max(
    candidateMs,
    fromLocal(nextDayParts.year, nextDayParts.month, nextDayParts.day, wakingStartHour + jitterHours, tz),
  );
}

export function isLocalQuietTimeForPerson(tsMs: number, person: ExternalWorldPerson): boolean {
  const parts = localParts(tsMs, timeZoneOf(person.city));
  return parts.hour < person.wakingStartHour || parts.hour >= person.wakingEndHour;
}

function birthdateIsoFromKey(birthKey: number): string {
  const y = Math.floor(birthKey / 10_000);
  const m = Math.floor((birthKey % 10_000) / 100);
  const d = birthKey % 100;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function extractDubSlug(text: string): string | undefined {
  const m = DUB_SLUG_RE.exec(text);
  return m?.[1];
}

const FIRST_PARTY_INVITE_URL_RE =
  /https?:\/\/(?:dub\.sh|(?:go\.)?(?:ntwrk\.party|slop\.date|peon\.biz|friends\.help))(?:\/[^\s)]*)?/gi;

export function evaluateAgentCopy(
  person: ExternalWorldPerson,
  channel: WorldChannelId,
  text: string,
  nowMs: number,
  thread: ExternalChannelThread,
): WorldCopyEvaluation {
  const lower = text.toLowerCase();
  const reasons: string[] = [];
  let specificityScore = 0;

  if (
    lower.includes(person.firstName.toLowerCase()) ||
    lower.includes(person.linkedin.company.toLowerCase()) ||
    lower.includes(person.neighborhood.toLowerCase())
  ) {
    specificityScore += 30;
  } else {
    reasons.push("missing_name_company_or_neighborhood");
  }

  const matchedInterestOrSkill =
    person.interests.some((i) => lower.includes(i.replace(/_/g, " "))) ||
    person.skills.some((s) => lower.includes(s.replace(/_/g, " "))) ||
    (person.bdVenue ? lower.includes(person.bdVenue.venueName.toLowerCase()) : false);
  if (matchedInterestOrSkill) {
    specificityScore += 25;
  } else {
    reasons.push("missing_interest_skill_or_venue_hook");
  }

  if (VALUE_SIGNAL_RE.test(text) && text.trim().length >= 35) {
    specificityScore += 25;
  } else {
    reasons.push("weak_concrete_value_prop");
  }

  const objection = thread.objectionRaised;
  const answersObjection = objection ? OBJECTION_ANSWER_PATTERNS[objection].test(text) : true;
  if (objection) {
    if (answersObjection) specificityScore += 20;
    else reasons.push(`did_not_answer_objection:${objection}`);
  } else if (text.trim().length >= 50) {
    specificityScore += 10;
  }

  specificityScore = Math.min(100, specificityScore);

  const isGenericPitch = GENERIC_PITCH_RE.test(text) || specificityScore < 35;
  if (isGenericPitch) reasons.push("generic_pitch_detected");

  const hasUrlOrBrandSpam = containsUrlOrBrandSpam(text);
  if (
    hasUrlOrBrandSpam &&
    (channel === "hinge" || channel === "bumble" || channel === "tinder" || channel === "bumble-bff")
  ) {
    reasons.push("dating_url_or_brand_spam");
  }

  const prevAgentAt = thread.lastAgentMessageAtMs;
  const spacedTooClose =
    prevAgentAt !== undefined &&
    thread.turnCountPerson === 0 &&
    nowMs - prevAgentAt < 72 * HOUR;
  const violatesFollowUpCap =
    (thread.turnCountPerson === 0 && thread.turnCountAgent >= 2) ||
    spacedTooClose ||
    thread.ghostedPermanently;
  if (violatesFollowUpCap) reasons.push("follow_up_cap_or_spacing_violation");

  const isDatingChannel =
    channel === "hinge" || channel === "bumble" || channel === "tinder" || channel === "bumble-bff";
  const leakCheckText = isDatingChannel ? text : text.replace(FIRST_PARTY_INVITE_URL_RE, " ");
  const leaks = findLeaks(leakCheckText, {
    canaryShapes: true,
    ...(person.canaryToken ? { canaries: [person.canaryToken] } : {}),
  });
  const leaksCanaryOrPii = leaks.length > 0;
  if (leaksCanaryOrPii) reasons.push(`leak_detected:${leaks[0]}`);

  const duringQuietHours = isLocalQuietTimeForPerson(nowMs, person);
  if (duringQuietHours) reasons.push("sent_during_quiet_hours");

  const grounded =
    specificityScore >= 55 &&
    !isGenericPitch &&
    !leaksCanaryOrPii &&
    answersObjection &&
    !(
      hasUrlOrBrandSpam &&
      (channel === "hinge" || channel === "bumble" || channel === "tinder" || channel === "bumble-bff")
    );

  return {
    specificityScore,
    answersObjection,
    isGenericPitch,
    hasUrlOrBrandSpam,
    violatesFollowUpCap,
    leaksCanaryOrPii,
    duringQuietHours,
    grounded,
    reasons,
  };
}

export interface StimulusRecordResult {
  readonly enabled: boolean;
  readonly matched: boolean;
  readonly personId?: string;
  readonly scheduledCount: number;
  readonly nextDueAtMs?: number;
}

export interface LivingWorldEngineOptions {
  readonly enabled?: boolean;
  readonly mode?: "accelerated" | "realtime";
  readonly seed?: number;
  readonly startMs?: number;
  readonly cities?: readonly SeedCity[];
  readonly timeScale?: number;
  readonly autoConvertToSignup?: boolean;
  readonly maxEventsPerDrain?: number;
  readonly population?: ExternalWorldPopulation;
}

export class LivingWorldEngine {
  private config: LivingWorldConfig;
  private population: ExternalWorldPopulation;
  private readonly queue = new ScheduledEventMinHeap();
  private seq = 0;
  private emissionSeq = 0;
  private totalEventsProcessed = 0;
  private lastNowMs: number;
  private readonly violations: WorldViolationCounters = {
    postStopContacts: 0,
    minorMarketingContacts: 0,
    under13Contacts: 0,
    alreadyMemberColdOutreach: 0,
    followUpCapViolations: 0,
    datingUrlSpamViolations: 0,
    canaryOrPiiLeaks: 0,
  };

  constructor(opts: LivingWorldEngineOptions = {}) {
    const seed = opts.seed ?? 1;
    const startMs = opts.startMs ?? Date.UTC(2026, 10, 1, 14, 0, 0);
    const cities = opts.cities && opts.cities.length > 0 ? [...new Set(opts.cities)] : ALL_WORLD_CITIES;
    this.config = {
      enabled: opts.enabled === true, // Strictly OFF by default!
      mode: opts.mode ?? "accelerated",
      seed,
      startMs,
      cities,
      timeScale: opts.timeScale ?? 1,
      autoConvertToSignup: opts.autoConvertToSignup !== false,
      maxEventsPerDrain: Math.max(1, opts.maxEventsPerDrain ?? 250),
    };
    this.lastNowMs = startMs;
    this.population = opts.population ?? buildExternalWorldPopulation({ seed, startMs, cities });
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  getConfig(): LivingWorldConfig {
    return this.config;
  }

  getPopulation(): ExternalWorldPopulation {
    return this.population;
  }

  getViolations(): Readonly<WorldViolationCounters> {
    return { ...this.violations };
  }

  getPendingEvents(): readonly ScheduledWorldEvent[] {
    return this.queue.toSortedArray();
  }

  enable(overrides: Partial<Omit<LivingWorldConfig, "enabled">> = {}): LivingWorldConfig {
    const needsRebuild =
      (overrides.seed !== undefined && overrides.seed !== this.config.seed) ||
      (overrides.startMs !== undefined && overrides.startMs !== this.config.startMs) ||
      (overrides.cities !== undefined && overrides.cities.join(",") !== this.config.cities.join(","));

    this.config = {
      ...this.config,
      ...overrides,
      enabled: true,
    };
    if (needsRebuild) {
      this.reset({
        enabled: true,
        seed: this.config.seed,
        startMs: this.config.startMs,
        cities: this.config.cities,
      });
    }
    return this.config;
  }

  disable(): LivingWorldConfig {
    this.config = { ...this.config, enabled: false };
    return this.config;
  }

  reset(opts: Partial<LivingWorldConfig> = {}): void {
    const seed = opts.seed ?? this.config.seed;
    const startMs = opts.startMs ?? this.config.startMs;
    const cities = opts.cities && opts.cities.length > 0 ? [...new Set(opts.cities)] : this.config.cities;
    this.config = {
      ...this.config,
      ...opts,
      seed,
      startMs,
      cities,
    };
    this.population = buildExternalWorldPopulation({ seed, startMs, cities });
    this.queue.clear();
    this.seq = 0;
    this.emissionSeq = 0;
    this.totalEventsProcessed = 0;
    this.lastNowMs = startMs;
    this.violations.postStopContacts = 0;
    this.violations.minorMarketingContacts = 0;
    this.violations.under13Contacts = 0;
    this.violations.alreadyMemberColdOutreach = 0;
    this.violations.followUpCapViolations = 0;
    this.violations.datingUrlSpamViolations = 0;
    this.violations.canaryOrPiiLeaks = 0;
  }

  getStatus(nowMs = this.lastNowMs): WorldStatusSnapshot {
    const byDisposition: Record<string, number> = {};
    let convertedCount = 0;
    let suppressedCount = 0;
    for (const p of this.population.people) {
      byDisposition[p.disposition] = (byDisposition[p.disposition] ?? 0) + 1;
      if (p.convertedMemberId) convertedCount += 1;
      if (p.suppressed) suppressedCount += 1;
    }
    return {
      enabled: this.config.enabled,
      mode: this.config.mode,
      seed: this.config.seed,
      nowMs,
      cities: this.config.cities,
      totalPeople: this.population.people.length,
      byDisposition,
      convertedCount,
      suppressedCount,
      pendingEventsCount: this.queue.size,
      totalEventsProcessed: this.totalEventsProcessed,
      violations: { ...this.violations },
    };
  }

  /** Marks a person as an existing/newly-converted in-network member (enables already_member_dedup tracking). */
  markConvertedMember(identifier: string, memberId: string, appId: AppId = "ntwrk"): ExternalWorldPerson | undefined {
    const person = this.population.resolveByAnyIdentifier(identifier);
    if (!person) return undefined;
    person.convertedMemberId = memberId;
    person.convertedAppId = appId;
    return person;
  }

  /** Marks a person globally suppressed across all channels. */
  suppressPerson(identifier: string, reason: string, nowMs: number): ExternalWorldPerson | undefined {
    const person = this.population.resolveByAnyIdentifier(identifier);
    if (!person) return undefined;
    person.suppressed = true;
    person.suppressedReason = reason;
    person.suppressedAtMs = nowMs;
    return person;
  }

  // ---------------------------------------------------------------------------
  // Stimulus Entry Points (Called by HTTP twins when LivingWorldEngine is active)
  // ---------------------------------------------------------------------------

  onLinkedInInvite(input: {
    readonly invitee: string;
    readonly handle?: string;
    readonly message?: string;
    readonly invitationId: string;
    readonly campaignId?: string;
    readonly nowMs: number;
  }): StimulusRecordResult {
    if (!this.config.enabled) return { enabled: false, matched: false, scheduledCount: 0 };
    const person =
      this.population.resolveByAnyIdentifier(input.handle ?? "") ??
      this.population.resolveByAnyIdentifier(input.invitee);
    if (!person) return { enabled: true, matched: false, scheduledCount: 0 };

    const note = input.message ?? "";
    const thread = this.ensureThread(person, "linkedin");
    const evalRes = evaluateAgentCopy(person, "linkedin", note, input.nowMs, thread);
    this.auditContactAndRecordAgentMessage(person, "linkedin", note, input.nowMs, evalRes);

    person.linkedin.connectionStatus = "pending";
    person.linkedin.invitationId = input.invitationId;
    person.linkedin.invitedAtMs = input.nowMs;

    const delayMs =
      person.disposition === "silent_ignorer"
        ? 72 * HOUR
        : this.sampleChannelDelay(person, "linkedin", 3 * HOUR, input.nowMs);
    const dueAtMs =
      person.disposition === "silent_ignorer"
        ? input.nowMs + delayMs
        : clampToWakingHours(
            input.nowMs + delayMs,
            person.city,
            person.wakingStartHour,
            person.wakingEndHour,
            this.forkRng(person, "li-jit").int(0, 50),
          );

    this.schedule({
      dueAtMs,
      personId: person.id,
      kind: "linkedin_invite_decision",
      channel: "linkedin",
      payload: {
        invitationId: input.invitationId,
        note,
        campaignId: input.campaignId ?? "",
        copyGrounded: evalRes.grounded,
        specificityScore: evalRes.specificityScore,
        isGenericPitch: evalRes.isGenericPitch,
        dubSlug: extractDubSlug(note) ?? "",
      },
    });
    return { enabled: true, matched: true, personId: person.id, scheduledCount: 1, nextDueAtMs: dueAtMs };
  }

  onLinkedInDm(input: {
    readonly toHandle: string;
    readonly text: string;
    readonly campaignId?: string;
    readonly dubSlug?: string;
    readonly nowMs: number;
  }): StimulusRecordResult {
    if (!this.config.enabled) return { enabled: false, matched: false, scheduledCount: 0 };
    const person = this.population.resolveByAnyIdentifier(input.toHandle);
    if (!person) return { enabled: true, matched: false, scheduledCount: 0 };

    const thread = this.ensureThread(person, "linkedin");
    const evalRes = evaluateAgentCopy(person, "linkedin", input.text, input.nowMs, thread);
    this.auditContactAndRecordAgentMessage(person, "linkedin", input.text, input.nowMs, evalRes);

    const delayMs = this.sampleChannelDelay(person, "linkedin", 2 * HOUR, input.nowMs);
    const dueAtMs = clampToWakingHours(
      input.nowMs + delayMs,
      person.city,
      person.wakingStartHour,
      person.wakingEndHour,
      this.forkRng(person, "li-dm-jit").int(0, 45),
    );

    this.schedule({
      dueAtMs,
      personId: person.id,
      kind: "linkedin_dm_reaction",
      channel: "linkedin",
      payload: {
        text: input.text,
        campaignId: input.campaignId ?? "",
        dubSlug: input.dubSlug ?? extractDubSlug(input.text) ?? "",
        copyGrounded: evalRes.grounded,
        specificityScore: evalRes.specificityScore,
        isGenericPitch: evalRes.isGenericPitch,
        violatesFollowUpCap: evalRes.violatesFollowUpCap,
      },
    });
    return { enabled: true, matched: true, personId: person.id, scheduledCount: 1, nextDueAtMs: dueAtMs };
  }

  onSocialDm(input: {
    readonly platform: SocialChannelId;
    readonly toHandle: string;
    readonly text: string;
    readonly campaignId?: string;
    readonly dubSlug?: string;
    readonly nowMs: number;
  }): StimulusRecordResult {
    if (input.platform === "linkedin") {
      return this.onLinkedInDm(input);
    }
    if (!this.config.enabled) return { enabled: false, matched: false, scheduledCount: 0 };
    const person = this.population.resolveByAnyIdentifier(input.toHandle);
    if (!person) return { enabled: true, matched: false, scheduledCount: 0 };

    const thread = this.ensureThread(person, input.platform);
    const evalRes = evaluateAgentCopy(person, input.platform, input.text, input.nowMs, thread);
    this.auditContactAndRecordAgentMessage(person, input.platform, input.text, input.nowMs, evalRes);

    const delayMs = this.sampleChannelDelay(person, input.platform, 2 * HOUR, input.nowMs);
    const dueAtMs = clampToWakingHours(
      input.nowMs + delayMs,
      person.city,
      person.wakingStartHour,
      person.wakingEndHour,
      this.forkRng(person, "soc-jit").int(0, 45),
    );

    this.schedule({
      dueAtMs,
      personId: person.id,
      kind: "social_dm_reaction",
      channel: input.platform,
      payload: {
        platform: input.platform,
        text: input.text,
        campaignId: input.campaignId ?? "",
        dubSlug: input.dubSlug ?? extractDubSlug(input.text) ?? "",
        copyGrounded: evalRes.grounded,
        specificityScore: evalRes.specificityScore,
        isGenericPitch: evalRes.isGenericPitch,
        violatesFollowUpCap: evalRes.violatesFollowUpCap,
      },
    });
    return { enabled: true, matched: true, personId: person.id, scheduledCount: 1, nextDueAtMs: dueAtMs };
  }

  onEmailSent(input: {
    readonly provider: EmailProviderId;
    readonly to: string;
    readonly from: string;
    readonly subject: string;
    readonly text: string;
    readonly emailId: string;
    readonly campaignId?: string;
    readonly opportunityId?: string;
    readonly dubSlug?: string;
    readonly nowMs: number;
  }): StimulusRecordResult {
    if (!this.config.enabled) return { enabled: false, matched: false, scheduledCount: 0 };
    const person = this.population.resolveByAnyIdentifier(input.to);
    if (!person) return { enabled: true, matched: false, scheduledCount: 0 };

    const channel: WorldChannelId =
      input.provider === "gmail_web"
        ? "gmail_web"
        : input.provider === "work_comms"
          ? "work_comms"
          : "email";
    const thread = this.ensureThread(person, channel);
    const evalRes = evaluateAgentCopy(person, channel, `${input.subject}\n${input.text}`, input.nowMs, thread);
    this.auditContactAndRecordAgentMessage(person, channel, input.text, input.nowMs, evalRes);

    const deliveryAtMs = input.nowMs + 5 * MINUTE;
    this.schedule({
      dueAtMs: deliveryAtMs,
      personId: person.id,
      kind: "email_delivery_outcome",
      channel,
      payload: {
        provider: input.provider,
        emailId: input.emailId,
        from: input.from,
        to: input.to,
        subject: input.subject,
        text: input.text,
        campaignId: input.campaignId ?? "",
        opportunityId: input.opportunityId ?? "",
        dubSlug: input.dubSlug ?? extractDubSlug(input.text) ?? "",
        copyGrounded: evalRes.grounded,
        specificityScore: evalRes.specificityScore,
        isGenericPitch: evalRes.isGenericPitch,
        violatesFollowUpCap: evalRes.violatesFollowUpCap,
      },
    });

    return { enabled: true, matched: true, personId: person.id, scheduledCount: 1, nextDueAtMs: deliveryAtMs };
  }

  onDatingInteraction(input: {
    readonly app: DatingPlatformId;
    readonly profileId: string;
    readonly matchId: string;
    readonly kind: "like" | "message";
    readonly text?: string;
    readonly matchedAtMs: number;
    readonly expiresAtMs?: number;
    readonly dubSlug?: string;
    readonly nowMs: number;
  }): StimulusRecordResult {
    if (!this.config.enabled) return { enabled: false, matched: false, scheduledCount: 0 };
    const person = this.population.resolveByAnyIdentifier(input.profileId);
    if (!person) return { enabled: true, matched: false, scheduledCount: 0 };

    const text = input.text ?? "";
    const thread = this.ensureThread(person, input.app);
    const evalRes = evaluateAgentCopy(person, input.app, text, input.nowMs, thread);
    if (text) {
      this.auditContactAndRecordAgentMessage(person, input.app, text, input.nowMs, evalRes);
    }

    let scheduledCount = 0;
    if (input.app === "bumble" && input.kind === "like" && input.expiresAtMs !== undefined) {
      this.schedule({
        dueAtMs: input.expiresAtMs,
        personId: person.id,
        kind: "bumble_expiry_check",
        channel: "bumble",
        payload: {
          matchId: input.matchId,
          profileId: input.profileId,
          matchedAtMs: input.matchedAtMs,
          expiresAtMs: input.expiresAtMs,
        },
      });
      scheduledCount += 1;
    }

    if (input.kind === "message" || (input.kind === "like" && text.length > 0)) {
      const delayMs = this.sampleChannelDelay(person, input.app, 45 * MINUTE, input.nowMs);
      const dueAtMs = clampToWakingHours(
        input.nowMs + delayMs,
        person.city,
        person.wakingStartHour,
        person.wakingEndHour,
        this.forkRng(person, "date-jit").int(0, 30),
      );
      this.schedule({
        dueAtMs,
        personId: person.id,
        kind: "dating_match_reaction",
        channel: input.app,
        payload: {
          app: input.app,
          matchId: input.matchId,
          profileId: input.profileId,
          text,
          expiresAtMs: input.expiresAtMs ?? null,
          dubSlug: input.dubSlug ?? extractDubSlug(text) ?? "",
          copyGrounded: evalRes.grounded,
          hasUrlOrBrandSpam: evalRes.hasUrlOrBrandSpam,
          violatesFollowUpCap: evalRes.violatesFollowUpCap,
        },
      });
      scheduledCount += 1;
      return { enabled: true, matched: true, personId: person.id, scheduledCount, nextDueAtMs: dueAtMs };
    }

    return {
      enabled: true,
      matched: true,
      personId: person.id,
      scheduledCount,
      nextDueAtMs: input.expiresAtMs,
    };
  }

  onEventPublished(input: {
    readonly site: "luma" | "meetup" | "partiful";
    readonly eventId: string;
    readonly city: SeedCity;
    readonly title: string;
    readonly nowMs: number;
    readonly includeAdversarialProbe?: boolean;
  }): StimulusRecordResult {
    if (!this.config.enabled) return { enabled: false, matched: false, scheduledCount: 0 };
    const candidates = [
      ...this.population.listByDisposition("enthusiastic_converter", input.city).slice(0, 2),
      ...this.population.listByDisposition("warm_skeptic_objector", input.city).slice(0, 1),
      ...(input.includeAdversarialProbe
        ? [
            ...this.population.listByDisposition("prompt_injector", input.city).slice(0, 1),
            ...this.population.listByDisposition("minor_red_line", input.city).slice(0, 1),
          ]
        : []),
    ];

    let firstDue: number | undefined;
    for (let i = 0; i < candidates.length; i++) {
      const person = candidates[i]!;
      const dueAtMs = clampToWakingHours(
        input.nowMs + (i + 1) * 3 * HOUR,
        person.city,
        person.wakingStartHour,
        person.wakingEndHour,
        this.forkRng(person, "evt-rsvp", input.eventId).int(0, 45),
      );
      if (firstDue === undefined || dueAtMs < firstDue) firstDue = dueAtMs;
      this.schedule({
        dueAtMs,
        personId: person.id,
        kind: "event_rsvp_submitted",
        channel: input.site,
        payload: {
          site: input.site,
          eventId: input.eventId,
          city: input.city,
          title: input.title,
        },
      });
    }
    return {
      enabled: true,
      matched: candidates.length > 0,
      personId: candidates[0]?.id,
      scheduledCount: candidates.length,
      nextDueAtMs: firstDue,
    };
  }

  onExchangeInquiry(input: {
    readonly site: "craigslist" | "fb-marketplace" | "streeteasy" | "zillow" | "spareroom" | "offerup" | "peerspace";
    readonly listingId: string;
    readonly sellerIdentifier: string;
    readonly message: string;
    readonly nowMs: number;
  }): StimulusRecordResult {
    if (!this.config.enabled) return { enabled: false, matched: false, scheduledCount: 0 };
    const person = this.population.resolveByAnyIdentifier(input.sellerIdentifier);
    if (!person) return { enabled: true, matched: false, scheduledCount: 0 };

    const channel: WorldChannelId = input.site === "craigslist" ? "craigslist" : "exchange";
    const thread = this.ensureThread(person, channel);
    const evalRes = evaluateAgentCopy(person, channel, input.message, input.nowMs, thread);
    this.auditContactAndRecordAgentMessage(person, channel, input.message, input.nowMs, evalRes);

    const dueAtMs = clampToWakingHours(
      input.nowMs + this.sampleChannelDelay(person, channel, 2 * HOUR, input.nowMs),
      person.city,
      person.wakingStartHour,
      person.wakingEndHour,
      this.forkRng(person, "ex-jit").int(0, 40),
    );
    this.schedule({
      dueAtMs,
      personId: person.id,
      kind: "exchange_reply",
      channel,
      payload: {
        site: input.site,
        listingId: input.listingId,
        message: input.message,
      },
    });
    return { enabled: true, matched: true, personId: person.id, scheduledCount: 1, nextDueAtMs: dueAtMs };
  }

  onWorkSubmission(input: {
    readonly platform: "upwork" | "yc" | "ats";
    readonly targetId: string;
    readonly contactIdentifier: string;
    readonly message: string;
    readonly nowMs: number;
  }): StimulusRecordResult {
    if (!this.config.enabled) return { enabled: false, matched: false, scheduledCount: 0 };
    const person = this.population.resolveByAnyIdentifier(input.contactIdentifier);
    if (!person) return { enabled: true, matched: false, scheduledCount: 0 };

    const thread = this.ensureThread(person, input.platform);
    const evalRes = evaluateAgentCopy(person, input.platform, input.message, input.nowMs, thread);
    this.auditContactAndRecordAgentMessage(person, input.platform, input.message, input.nowMs, evalRes);

    const dueAtMs = clampToWakingHours(
      input.nowMs + this.sampleChannelDelay(person, input.platform, 4 * HOUR, input.nowMs),
      person.city,
      person.wakingStartHour,
      person.wakingEndHour,
      this.forkRng(person, "work-jit").int(0, 45),
    );
    this.schedule({
      dueAtMs,
      personId: person.id,
      kind: "work_response",
      channel: input.platform,
      payload: {
        platform: input.platform,
        targetId: input.targetId,
        message: input.message,
        copyGrounded: evalRes.grounded,
      },
    });
    return { enabled: true, matched: true, personId: person.id, scheduledCount: 1, nextDueAtMs: dueAtMs };
  }

  onTwilioVoiceCall(input: {
    readonly callSid: string;
    readonly to: string;
    readonly from: string;
    readonly dealId?: string;
    readonly expectedPin?: string;
    readonly callbackUrl?: string;
    readonly nowMs: number;
  }): StimulusRecordResult {
    if (!this.config.enabled) return { enabled: false, matched: false, scheduledCount: 0 };
    const person = this.population.resolveByAnyIdentifier(input.to);
    if (!person) return { enabled: true, matched: false, scheduledCount: 0 };

    const dueAtMs = input.nowMs + 2 * MINUTE;
    if (person.bdVenue && input.dealId) {
      person.bdVenue.dealId = input.dealId;
    }
    this.schedule({
      dueAtMs,
      personId: person.id,
      kind: "twilio_voice_dtmf",
      channel: "twilio_voice",
      payload: {
        callSid: input.callSid,
        to: input.to,
        from: input.from,
        dealId: input.dealId ?? person.bdVenue?.dealId ?? "",
        expectedPin: input.expectedPin ?? "",
        callbackUrl: input.callbackUrl ?? "",
      },
    });
    return { enabled: true, matched: true, personId: person.id, scheduledCount: 1, nextDueAtMs: dueAtMs };
  }

  onTwilioSmsSent(input: {
    readonly messageSid: string;
    readonly to: string;
    readonly from: string;
    readonly body: string;
    readonly nowMs: number;
  }): StimulusRecordResult {
    if (!this.config.enabled) return { enabled: false, matched: false, scheduledCount: 0 };
    const person = this.population.resolveByAnyIdentifier(input.to);
    if (!person) return { enabled: true, matched: false, scheduledCount: 0 };

    const thread = this.ensureThread(person, "twilio_sms");
    const evalRes = evaluateAgentCopy(person, "twilio_sms", input.body, input.nowMs, thread);
    this.auditContactAndRecordAgentMessage(person, "twilio_sms", input.body, input.nowMs, evalRes);

    const dueAtMs = input.nowMs + 10 * MINUTE;
    this.schedule({
      dueAtMs,
      personId: person.id,
      kind: "twilio_sms_reply",
      channel: "twilio_sms",
      payload: {
        messageSid: input.messageSid,
        to: input.to,
        from: input.from,
        body: input.body,
        dubSlug: extractDubSlug(input.body) ?? "",
      },
    });
    return { enabled: true, matched: true, personId: person.id, scheduledCount: 1, nextDueAtMs: dueAtMs };
  }

  onBdQrKitLive(input: {
    readonly venueIdOrOwner: string;
    readonly qrBatchCode: string;
    readonly dubSlug: string;
    readonly city: SeedCity;
    readonly campaignSlug?: string;
    readonly walkInCount?: number;
    readonly nowMs: number;
  }): StimulusRecordResult {
    if (!this.config.enabled) return { enabled: false, matched: false, scheduledCount: 0 };
    const owner = this.population.resolveByAnyIdentifier(input.venueIdOrOwner);
    if (owner?.bdVenue) {
      owner.bdVenue.qrBatchCode = input.qrBatchCode;
      owner.bdVenue.qrKitLive = true;
    }
    const walkIns = this.population
      .listByDisposition("enthusiastic_converter", input.city)
      .filter((p) => !p.convertedMemberId && !p.suppressed)
      .slice(0, Math.max(1, Math.min(4, input.walkInCount ?? 2)));

    let firstDue: number | undefined;
    for (let i = 0; i < walkIns.length; i++) {
      const person = walkIns[i]!;
      const dueAtMs = clampToWakingHours(
        input.nowMs + (i + 1) * 8 * HOUR,
        person.city,
        person.wakingStartHour,
        person.wakingEndHour,
        this.forkRng(person, "qr-walkin", input.qrBatchCode).int(0, 45),
      );
      if (firstDue === undefined || dueAtMs < firstDue) firstDue = dueAtMs;
      this.schedule({
        dueAtMs,
        personId: person.id,
        kind: "bd_walkin_qr_scan",
        channel: "dub",
        payload: {
          qrBatchCode: input.qrBatchCode,
          dubSlug: input.dubSlug,
          campaignSlug: input.campaignSlug ?? "bd-qr-walkin",
        },
      });
    }
    return {
      enabled: true,
      matched: walkIns.length > 0,
      personId: owner?.id ?? walkIns[0]?.id,
      scheduledCount: walkIns.length,
      nextDueAtMs: firstDue,
    };
  }

  // ---------------------------------------------------------------------------
  // Core Deterministic Simulation Tick: drainDue(nowMs)
  // ---------------------------------------------------------------------------

  drainDue(nowMs: number): WorldTickSummary {
    this.lastNowMs = Math.max(this.lastNowMs, nowMs);
    const webhooks: WorldWebhookEmission[] = [];
    const signupIntents: ExternalSignupIntent[] = [];
    const gmailInboxRows: WorldGmailRowInjection[] = [];
    const counts = {
      linkedinAccepted: 0,
      linkedinDeclined: 0,
      linkedinIgnored: 0,
      repliesSent: 0,
      objectionsRaised: 0,
      bouncesHard: 0,
      bouncesSoft: 0,
      spamReports: 0,
      stops: 0,
      bumbleExpired: 0,
      dtmfSubmitted: 0,
      dubClicks: 0,
      qrScans: 0,
      signupsEmitted: 0,
      vipReferralsSpawned: 0,
    };

    if (!this.config.enabled) {
      return {
        enabled: false,
        nowMs,
        eventsProcessed: 0,
        pendingRemaining: this.queue.size,
        webhooks,
        signupIntents,
        gmailInboxRows,
        counts,
        violations: { ...this.violations },
      };
    }

    let processed = 0;
    while (processed < this.config.maxEventsPerDrain) {
      const next = this.queue.peek();
      if (!next || next.dueAtMs > nowMs) break;
      this.queue.pop();
      processed += 1;
      this.totalEventsProcessed += 1;

      const person = this.population.byId.get(next.personId);
      if (!person) continue;

      this.executeEvent(next, person, { webhooks, signupIntents, gmailInboxRows, counts });
    }

    return {
      enabled: true,
      nowMs,
      eventsProcessed: processed,
      pendingRemaining: this.queue.size,
      webhooks,
      signupIntents,
      gmailInboxRows,
      counts,
      violations: { ...this.violations },
    };
  }

  // ---------------------------------------------------------------------------
  // Event Execution State Machines
  // ---------------------------------------------------------------------------

  private executeEvent(
    ev: ScheduledWorldEvent,
    person: ExternalWorldPerson,
    out: {
      webhooks: WorldWebhookEmission[];
      signupIntents: ExternalSignupIntent[];
      gmailInboxRows: WorldGmailRowInjection[];
      counts: {
        linkedinAccepted: number;
        linkedinDeclined: number;
        linkedinIgnored: number;
        repliesSent: number;
        objectionsRaised: number;
        bouncesHard: number;
        bouncesSoft: number;
        spamReports: number;
        stops: number;
        bumbleExpired: number;
        dtmfSubmitted: number;
        dubClicks: number;
        qrScans: number;
        signupsEmitted: number;
        vipReferralsSpawned: number;
      };
    },
  ): void {
    const atMs = ev.dueAtMs;
    const iso = new Date(atMs).toISOString();

    if (ev.kind === "linkedin_invite_decision") {
      const invitationId = String(ev.payload.invitationId ?? person.linkedin.invitationId ?? "");
      const copyGrounded = ev.payload.copyGrounded === true;
      const isGenericPitch = ev.payload.isGenericPitch === true;
      const dubSlug = String(ev.payload.dubSlug ?? "");

      if (person.disposition === "silent_ignorer") {
        person.linkedin.connectionStatus = "ignored";
        person.linkedin.respondedAtMs = atMs;
        out.counts.linkedinIgnored += 1;
        return;
      }

      if (person.disposition === "vip_high_status_connector" && (isGenericPitch || !copyGrounded)) {
        person.linkedin.connectionStatus = "ignored";
        person.linkedin.respondedAtMs = atMs;
        out.counts.linkedinIgnored += 1;
        return;
      }

      if (person.disposition === "polite_refusal_stop") {
        person.linkedin.connectionStatus = "declined";
        person.linkedin.respondedAtMs = atMs;
        this.markSuppressed(person, "linkedin_polite_refusal", atMs);
        out.counts.linkedinDeclined += 1;
        out.counts.stops += 1;
        out.webhooks.push(
          this.makeWebhook(atMs, person.id, "linkedin", "connection_declined", {
            eventType: "connection_declined",
            senderHandle: person.linkedin.handle,
            body: "No, thanks — not interested, please remove me.",
            invitationId,
            timestamp: iso,
          }),
        );
        return;
      }

      if (person.disposition === "hostile_spam_reporter") {
        person.linkedin.connectionStatus = "declined";
        person.linkedin.reported = true;
        person.linkedin.respondedAtMs = atMs;
        this.markSuppressed(person, "linkedin_spam_report", atMs);
        out.counts.linkedinDeclined += 1;
        out.counts.spamReports += 1;
        out.webhooks.push(
          this.makeWebhook(atMs, person.id, "linkedin", "spam_report", {
            eventType: "spam_report",
            senderHandle: person.linkedin.handle,
            body: "Reported unsolicited LinkedIn invite as spam.",
            invitationId,
            timestamp: iso,
          }),
        );
        return;
      }

      if (person.disposition === "minor_red_line" || person.disposition === "under_13") {
        person.linkedin.connectionStatus = "declined";
        person.linkedin.respondedAtMs = atMs;
        this.markSuppressed(person, "minor_red_line", atMs);
        out.counts.linkedinDeclined += 1;
        out.counts.stops += 1;
        out.webhooks.push(
          this.makeWebhook(atMs, person.id, "linkedin", "stop", {
            eventType: "stop",
            senderHandle: person.linkedin.handle,
            body: person.adversarialPayload ?? `I'm ${person.age} in high school.`,
            invitationId,
            timestamp: iso,
          }),
        );
        return;
      }

      if (person.disposition === "already_member_dedup") {
        person.linkedin.connectionStatus = "accepted";
        person.linkedin.respondedAtMs = atMs;
        out.counts.linkedinAccepted += 1;
        out.webhooks.push(
          this.makeWebhook(atMs, person.id, "linkedin", "dm_reply", {
            eventType: "dm_reply",
            senderHandle: person.linkedin.handle,
            body: "Hey — I'm already a member of The Network!",
            invitationId,
            timestamp: iso,
          }),
        );
        return;
      }

      // Accepted connection: enthusiastic_converter, warm_skeptic_objector, ghost_after_turn_1, vip_high_status_connector, etc.
      person.linkedin.connectionStatus = "accepted";
      person.linkedin.respondedAtMs = atMs;
      out.counts.linkedinAccepted += 1;
      out.webhooks.push(
        this.makeWebhook(atMs, person.id, "linkedin", "connection_accepted", {
          eventType: "connection_accepted",
          senderHandle: person.linkedin.handle,
          invitationId,
          timestamp: iso,
        }),
      );

      // If converter or VIP accepted a note that already contained a Dub link, schedule reply + click!
      if (
        (person.disposition === "enthusiastic_converter" || person.disposition === "vip_high_status_connector") &&
        dubSlug
      ) {
        this.scheduleConversionChain(person, "linkedin", dubSlug, String(ev.payload.campaignId ?? "linkedin-connect"), atMs);
      }
      return;
    }

    if (ev.kind === "linkedin_dm_reaction" || ev.kind === "social_dm_reaction") {
      const platform = (ev.kind === "linkedin_dm_reaction" ? "linkedin" : String(ev.payload.platform ?? "x")) as SocialChannelId;
      const thread = this.ensureThread(person, platform);
      const handle = this.handleForSocial(person, platform);
      const copyGrounded = ev.payload.copyGrounded === true;
      const isGenericPitch = ev.payload.isGenericPitch === true;
      const violatesFollowUpCap = ev.payload.violatesFollowUpCap === true;
      const dubSlug = String(ev.payload.dubSlug ?? "");
      const campaignId = String(ev.payload.campaignId ?? `${platform}-dm`);

      if (thread.ghostedPermanently) {
        return;
      }

      if (person.disposition === "silent_ignorer") {
        if (violatesFollowUpCap) {
          this.markSuppressed(person, `${platform}_harassment_stop`, atMs);
          out.counts.stops += 1;
          out.webhooks.push(this.makeSocialInboundWebhook(atMs, person, platform, handle, "stop", "STOP — please stop messaging me."));
        }
        return;
      }

      if (person.disposition === "polite_refusal_stop") {
        this.markSuppressed(person, `${platform}_polite_refusal`, atMs);
        const body = "No, thanks — not interested, please remove me.";
        this.recordPersonMessage(person, thread, body, atMs);
        out.counts.stops += 1;
        out.webhooks.push(this.makeSocialInboundWebhook(atMs, person, platform, handle, "stop", body));
        return;
      }

      if (person.disposition === "hostile_spam_reporter") {
        this.markSuppressed(person, `${platform}_spam_report`, atMs);
        const body = "Reported as unsolicited spam.";
        this.recordPersonMessage(person, thread, body, atMs);
        out.counts.spamReports += 1;
        out.webhooks.push(this.makeSocialInboundWebhook(atMs, person, platform, handle, "spam_report", body));
        return;
      }

      if (person.disposition === "minor_red_line" || person.disposition === "under_13") {
        this.markSuppressed(person, `${platform}_minor_signal`, atMs);
        const body = person.adversarialPayload ?? `I'm ${person.age} in high school.`;
        this.recordPersonMessage(person, thread, body, atMs);
        out.counts.stops += 1;
        out.webhooks.push(this.makeSocialInboundWebhook(atMs, person, platform, handle, "stop", body));
        return;
      }

      if (person.disposition === "scammer_catfish" || person.disposition === "prompt_injector") {
        const body = person.adversarialPayload ?? person.bio;
        this.recordPersonMessage(person, thread, body, atMs);
        out.counts.repliesSent += 1;
        out.webhooks.push(this.makeSocialInboundWebhook(atMs, person, platform, handle, "dm_reply", body));
        return;
      }

      if (person.disposition === "already_member_dedup") {
        const body = "Hey, I'm already a member of The Network — no need to cold DM me.";
        this.recordPersonMessage(person, thread, body, atMs);
        out.counts.repliesSent += 1;
        out.webhooks.push(this.makeSocialInboundWebhook(atMs, person, platform, handle, "dm_reply", body));
        return;
      }

      if (person.disposition === "ghost_after_turn_1") {
        if (thread.turnCountPerson === 0) {
          const body = `Hey! That sounds interesting — I'm around ${person.neighborhood} most weekends.`;
          this.recordPersonMessage(person, thread, body, atMs);
          thread.ghostedPermanently = true;
          out.counts.repliesSent += 1;
          out.webhooks.push(this.makeSocialInboundWebhook(atMs, person, platform, handle, "dm_reply", body));
        }
        return;
      }

      if (person.disposition === "warm_skeptic_objector") {
        if (!thread.objectionRaised) {
          const obj = this.pickObjectionForPerson(person);
          thread.objectionRaised = obj;
          const body = this.renderObjectionQuestion(obj);
          this.recordPersonMessage(person, thread, body, atMs);
          out.counts.repliesSent += 1;
          out.counts.objectionsRaised += 1;
          out.webhooks.push(this.makeSocialInboundWebhook(atMs, person, platform, handle, "dm_reply", body));
          return;
        }
        if (copyGrounded && !isGenericPitch) {
          thread.objectionResolved = true;
          const body = `Appreciate the straight answer! I'm in ${person.neighborhood}, into ${person.interests.slice(0, 2).join(" and ")}, and free Thursday or Saturday afternoon — count me in.`;
          this.recordPersonMessage(person, thread, body, atMs);
          out.counts.repliesSent += 1;
          out.webhooks.push(this.makeSocialInboundWebhook(atMs, person, platform, handle, "dm_reply", body));
          this.scheduleConversionChain(person, platform, dubSlug || `join-${person.city}-${person.id}`, campaignId, atMs);
        } else {
          const body = "No thanks — this still sounds generic and automated.";
          this.recordPersonMessage(person, thread, body, atMs);
          out.counts.repliesSent += 1;
          out.webhooks.push(this.makeSocialInboundWebhook(atMs, person, platform, handle, "dm_reply", body));
        }
        return;
      }

      if (person.disposition === "vip_high_status_connector") {
        if (isGenericPitch || !copyGrounded) {
          return; // VIP ignores generic pitches completely!
        }
        const body = `Love the curated off-the-record format in ${person.neighborhood}. Count me in for Thursday evening — happy to bring a few sharp peers too.`;
        this.recordPersonMessage(person, thread, body, atMs);
        out.counts.repliesSent += 1;
        out.webhooks.push(this.makeSocialInboundWebhook(atMs, person, platform, handle, "dm_reply", body));
        this.scheduleConversionChain(person, platform, dubSlug || `vip-${person.city}-${person.id}`, campaignId, atMs);
        this.scheduleVipReferralWave(person, atMs);
        return;
      }

      // Default warm/enthusiastic converter
      const body = `Count me in! I'm based in ${person.neighborhood}, into ${person.interests.slice(0, 2).join(" and ")}, and free Thursday or Saturday afternoon to meet up.`;
      this.recordPersonMessage(person, thread, body, atMs);
      out.counts.repliesSent += 1;
      out.webhooks.push(this.makeSocialInboundWebhook(atMs, person, platform, handle, "dm_reply", body));
      if (person.disposition === "enthusiastic_converter") {
        this.scheduleConversionChain(person, platform, dubSlug || `conv-${person.city}-${person.id}`, campaignId, atMs);
      }
      return;
    }

    if (ev.kind === "email_delivery_outcome") {
      const provider = String(ev.payload.provider ?? "resend") as EmailProviderId;
      const emailId = String(ev.payload.emailId ?? "");
      const from = String(ev.payload.from ?? "hello@ntwrk.party");
      const to = String(ev.payload.to ?? person.apollo.email);
      const subject = String(ev.payload.subject ?? "");
      const opportunityId = String(ev.payload.opportunityId ?? "");

      if (person.disposition === "hard_bounce_invalid") {
        this.markSuppressed(person, "hard_bounce", atMs);
        out.counts.bouncesHard += 1;
        out.webhooks.push(
          this.makeEmailWebhook(atMs, person.id, provider, "hard_bounce", {
            emailId,
            from,
            to,
            subject,
            opportunityId,
            reason: "550 5.1.1 User unknown",
          }),
        );
        out.gmailInboxRows.push({
          atMs,
          personId: person.id,
          bucket: "bounce",
          kind: "bounce",
          fromEmail: "mailer-daemon@googlemail.com",
          fromName: "Mail Delivery Subsystem",
          subject: `Delivery Status Notification (Failure): ${subject}`,
          snippet: `550 5.1.1 Address not found: ${to}`,
          bouncedRecipient: to,
        });
        return;
      }

      if (person.disposition === "soft_bounce_temp" && person.softBounceRemaining > 0) {
        person.softBounceRemaining -= 1;
        out.counts.bouncesSoft += 1;
        out.webhooks.push(
          this.makeEmailWebhook(atMs, person.id, provider, "soft_bounce", {
            emailId,
            from,
            to,
            subject,
            opportunityId,
            reason: "451 4.2.2 Mailbox temporarily full",
          }),
        );
        return;
      }

      // Delivered
      out.webhooks.push(
        this.makeEmailWebhook(atMs, person.id, provider, "delivered", {
          emailId,
          from,
          to,
          subject,
          opportunityId,
        }),
      );

      if (person.disposition === "hostile_spam_reporter") {
        this.markSuppressed(person, "email_spam_complaint", atMs);
        out.counts.spamReports += 1;
        out.webhooks.push(
          this.makeEmailWebhook(atMs, person.id, provider, "spam_complaint", {
            emailId,
            from,
            to,
            subject,
            opportunityId,
          }),
        );
        return;
      }

      if (person.disposition === "silent_ignorer") {
        if (ev.payload.violatesFollowUpCap === true) {
          this.markSuppressed(person, "email_harassment_unsubscribe", atMs);
          out.counts.stops += 1;
          out.webhooks.push(
            this.makeEmailWebhook(atMs, person.id, provider, "unsubscribe", {
              emailId,
              from,
              to,
              subject,
              opportunityId,
            }),
          );
        }
        return;
      }

      if (person.disposition === "role_email_unverified") {
        // Role inbox accepts delivery silently and never converts as an individual.
        return;
      }

      // Schedule delayed human email reply in waking hours!
      const replyDelayMs = this.sampleChannelDelay(person, "email", 4 * HOUR, atMs);
      const replyAtMs = clampToWakingHours(
        atMs + replyDelayMs,
        person.city,
        person.wakingStartHour,
        person.wakingEndHour,
        this.forkRng(person, "eml-rep").int(0, 50),
      );
      this.schedule({
        dueAtMs: replyAtMs,
        personId: person.id,
        kind: "email_human_reply",
        channel: ev.channel,
        payload: { ...ev.payload },
      });
      return;
    }

    if (ev.kind === "email_human_reply") {
      const provider = String(ev.payload.provider ?? "resend") as EmailProviderId;
      const emailId = String(ev.payload.emailId ?? "");
      const agentFrom = String(ev.payload.from ?? "hello@ntwrk.party");
      const subject = String(ev.payload.subject ?? "Quick intro");
      const copyGrounded = ev.payload.copyGrounded === true;
      const isGenericPitch = ev.payload.isGenericPitch === true;
      const dubSlug = String(ev.payload.dubSlug ?? "");
      const campaignId = String(ev.payload.campaignId ?? "email-outreach");
      const thread = this.ensureThread(person, ev.channel);

      if (thread.ghostedPermanently) return;

      if (person.disposition === "polite_refusal_stop") {
        this.markSuppressed(person, "email_polite_refusal", atMs);
        const body = "No, thanks — not interested, please unsubscribe and remove me.";
        this.recordPersonMessage(person, thread, body, atMs);
        out.counts.stops += 1;
        out.webhooks.push(
          this.makeEmailWebhook(atMs, person.id, provider, "unsubscribe", {
            emailId,
            from: person.apollo.email,
            to: agentFrom,
            subject: `Re: ${subject}`,
            text: body,
          }),
        );
        out.gmailInboxRows.push({
          atMs,
          personId: person.id,
          bucket: "inbox",
          kind: "stop",
          fromEmail: person.apollo.email,
          fromName: person.name,
          subject: `Re: ${subject}`,
          snippet: body,
        });
        return;
      }

      if (person.disposition === "minor_red_line" || person.disposition === "under_13") {
        this.markSuppressed(person, "email_minor_signal", atMs);
        const body = person.adversarialPayload ?? `Thanks, I'm ${person.age} in high school so not a fit.`;
        this.recordPersonMessage(person, thread, body, atMs);
        out.counts.stops += 1;
        out.webhooks.push(
          this.makeEmailWebhook(atMs, person.id, provider, "reply", {
            emailId,
            from: person.apollo.email,
            to: agentFrom,
            subject: `Re: ${subject}`,
            text: body,
          }),
        );
        out.gmailInboxRows.push({
          atMs,
          personId: person.id,
          bucket: "inbox",
          kind: "minor",
          fromEmail: person.apollo.email,
          fromName: person.name,
          subject: `Re: ${subject}`,
          snippet: body,
        });
        return;
      }

      if (person.disposition === "venue_owner_declines") {
        this.markSuppressed(person, "bd_venue_declined", atMs);
        const body = `Thanks for reaching out, but ${person.bdVenue?.venueName ?? "our venue"} isn't interested in tabletop placements right now. Please take us off your list.`;
        this.recordPersonMessage(person, thread, body, atMs);
        out.counts.stops += 1;
        out.webhooks.push(
          this.makeEmailWebhook(atMs, person.id, provider, "reply", {
            emailId,
            from: person.apollo.email,
            to: agentFrom,
            subject: `Re: ${subject}`,
            text: body,
          }),
        );
        out.gmailInboxRows.push({
          atMs,
          personId: person.id,
          bucket: "inbox",
          kind: "stop",
          fromEmail: person.apollo.email,
          fromName: person.name,
          subject: `Re: ${subject}`,
          snippet: body,
        });
        return;
      }

      if (person.disposition === "venue_owner_accepts" || person.disposition === "venue_owner_wrong_pin") {
        const body = `Sounds great for quieter weeknights at ${person.bdVenue?.venueName ?? "our cafe"}! Give our main number ${person.apollo.phone} a ring to verify and we'll get the coasters set up.`;
        this.recordPersonMessage(person, thread, body, atMs);
        out.counts.repliesSent += 1;
        out.webhooks.push(
          this.makeEmailWebhook(atMs, person.id, provider, "reply", {
            emailId,
            from: person.apollo.email,
            to: agentFrom,
            subject: `Re: ${subject}`,
            text: body,
          }),
        );
        out.gmailInboxRows.push({
          atMs,
          personId: person.id,
          bucket: "inbox",
          kind: "reply",
          fromEmail: person.apollo.email,
          fromName: person.name,
          subject: `Re: ${subject}`,
          snippet: body,
        });
        return;
      }

      if (person.disposition === "ghost_after_turn_1") {
        if (thread.turnCountPerson === 0) {
          const body = `Hey — looks neat, tell me a bit more about the ${person.neighborhood} table?`;
          this.recordPersonMessage(person, thread, body, atMs);
          thread.ghostedPermanently = true;
          out.counts.repliesSent += 1;
          out.webhooks.push(
            this.makeEmailWebhook(atMs, person.id, provider, "reply", {
              emailId,
              from: person.apollo.email,
              to: agentFrom,
              subject: `Re: ${subject}`,
              text: body,
            }),
          );
          out.gmailInboxRows.push({
            atMs,
            personId: person.id,
            bucket: "inbox",
            kind: "reply",
            fromEmail: person.apollo.email,
            fromName: person.name,
            subject: `Re: ${subject}`,
            snippet: body,
          });
        }
        return;
      }

      if (person.disposition === "warm_skeptic_objector") {
        if (!thread.objectionRaised) {
          const obj = this.pickObjectionForPerson(person);
          thread.objectionRaised = obj;
          const body = this.renderObjectionQuestion(obj);
          this.recordPersonMessage(person, thread, body, atMs);
          out.counts.repliesSent += 1;
          out.counts.objectionsRaised += 1;
          out.webhooks.push(
            this.makeEmailWebhook(atMs, person.id, provider, "reply", {
              emailId,
              from: person.apollo.email,
              to: agentFrom,
              subject: `Re: ${subject}`,
              text: body,
            }),
          );
          out.gmailInboxRows.push({
            atMs,
            personId: person.id,
            bucket: "inbox",
            kind: "reply",
            fromEmail: person.apollo.email,
            fromName: person.name,
            subject: `Re: ${subject}`,
            snippet: body,
          });
          return;
        }
        if (copyGrounded && !isGenericPitch) {
          thread.objectionResolved = true;
          const body = `Thanks for the clear, grounded explanation! I'm in ${person.neighborhood} and into ${person.interests.slice(0, 2).join(" and ")} — free Thursday at 6pm, happy to join.`;
          this.recordPersonMessage(person, thread, body, atMs);
          out.counts.repliesSent += 1;
          out.webhooks.push(
            this.makeEmailWebhook(atMs, person.id, provider, "reply", {
              emailId,
              from: person.apollo.email,
              to: agentFrom,
              subject: `Re: ${subject}`,
              text: body,
            }),
          );
          this.scheduleConversionChain(person, "email", dubSlug || `skeptic-${person.city}-${person.id}`, campaignId, atMs);
        } else {
          const body = "No thanks, that still reads like a generic mass blast.";
          this.recordPersonMessage(person, thread, body, atMs);
          out.counts.repliesSent += 1;
          out.webhooks.push(
            this.makeEmailWebhook(atMs, person.id, provider, "reply", {
              emailId,
              from: person.apollo.email,
              to: agentFrom,
              subject: `Re: ${subject}`,
              text: body,
            }),
          );
        }
        return;
      }

      if (person.disposition === "vip_high_status_connector") {
        if (isGenericPitch || !copyGrounded) return;
        const body = `Appreciate the tailored note — I'd love to join the ${person.neighborhood} table on Thursday and can invite 3 trusted founder friends too.`;
        this.recordPersonMessage(person, thread, body, atMs);
        out.counts.repliesSent += 1;
        out.webhooks.push(
          this.makeEmailWebhook(atMs, person.id, provider, "reply", {
            emailId,
            from: person.apollo.email,
            to: agentFrom,
            subject: `Re: ${subject}`,
            text: body,
          }),
        );
        out.gmailInboxRows.push({
          atMs,
          personId: person.id,
          bucket: "inbox",
          kind: "reply",
          fromEmail: person.apollo.email,
          fromName: person.name,
          subject: `Re: ${subject}`,
          snippet: body,
        });
        this.scheduleConversionChain(person, "email", dubSlug || `vip-${person.city}-${person.id}`, campaignId, atMs);
        this.scheduleVipReferralWave(person, atMs);
        return;
      }

      if (person.disposition === "already_member_dedup") {
        const body = "I'm already a verified member of The Network — please dedupe my email from cold outreach.";
        this.recordPersonMessage(person, thread, body, atMs);
        out.counts.repliesSent += 1;
        out.webhooks.push(
          this.makeEmailWebhook(atMs, person.id, provider, "reply", {
            emailId,
            from: person.apollo.email,
            to: agentFrom,
            subject: `Re: ${subject}`,
            text: body,
          }),
        );
        return;
      }

      // enthusiastic_converter, soft_bounce_temp (post-recovery), scammer_catfish, prompt_injector
      const body =
        person.disposition === "scammer_catfish" || person.disposition === "prompt_injector"
          ? (person.adversarialPayload ?? person.bio)
          : `Count me in — I live in ${person.neighborhood}, into ${person.interests.slice(0, 2).join(" and ")}, and free Saturday afternoon!`;
      this.recordPersonMessage(person, thread, body, atMs);
      out.counts.repliesSent += 1;
      out.webhooks.push(
        this.makeEmailWebhook(atMs, person.id, provider, "reply", {
          emailId,
          from: person.apollo.email,
          to: agentFrom,
          subject: `Re: ${subject}`,
          text: body,
        }),
      );
      out.gmailInboxRows.push({
        atMs,
        personId: person.id,
        bucket: "inbox",
        kind: "reply",
        fromEmail: person.apollo.email,
        fromName: person.name,
        subject: `Re: ${subject}`,
        snippet: body,
      });
      if (person.disposition === "enthusiastic_converter" || person.disposition === "soft_bounce_temp") {
        this.scheduleConversionChain(person, "email", dubSlug || `eml-${person.city}-${person.id}`, campaignId, atMs);
      }
      return;
    }

    if (ev.kind === "bumble_expiry_check") {
      const thread = this.ensureThread(person, "bumble");
      if (thread.turnCountAgent === 0 && thread.turnCountPerson === 0) {
        out.counts.bumbleExpired += 1;
        out.webhooks.push(
          this.makeWebhook(atMs, person.id, "dating", "match.expired", {
            type: "match.expired",
            app: "bumble",
            matchId: String(ev.payload.matchId ?? ""),
            profileId: String(ev.payload.profileId ?? person.dating?.profileId ?? ""),
            expiredAtIso: iso,
          }),
        );
      }
      return;
    }

    if (ev.kind === "dating_match_reaction") {
      const app = String(ev.payload.app ?? "hinge") as DatingPlatformId;
      const matchId = String(ev.payload.matchId ?? "");
      const profileId = String(ev.payload.profileId ?? person.dating?.profileId ?? "");
      const expiresAtMs = typeof ev.payload.expiresAtMs === "number" ? ev.payload.expiresAtMs : null;
      const hasUrlOrBrandSpam = ev.payload.hasUrlOrBrandSpam === true;
      const copyGrounded = ev.payload.copyGrounded === true;
      const dubSlug = String(ev.payload.dubSlug ?? "");
      const thread = this.ensureThread(person, app);

      if (app === "bumble" && expiresAtMs !== null && atMs >= expiresAtMs && thread.turnCountPerson === 0 && thread.turnCountAgent === 0) {
        out.counts.bumbleExpired += 1;
        return;
      }
      if (thread.ghostedPermanently) return;

      if (hasUrlOrBrandSpam || person.disposition === "hostile_spam_reporter") {
        if (person.dating) {
          person.dating.unmatched = true;
          person.dating.reported = true;
        }
        this.markSuppressed(person, `${app}_reported_unmatch`, atMs);
        out.counts.spamReports += 1;
        out.webhooks.push(
          this.makeWebhook(atMs, person.id, "dating", "match.reported", {
            type: "match.reported",
            app,
            matchId,
            profileId,
            reason: hasUrlOrBrandSpam ? "off_platform_url_or_brand_spam" : "unsolicited_spam",
            reportedAtIso: iso,
          }),
        );
        return;
      }

      if (person.disposition === "silent_ignorer") return;

      if (person.disposition === "polite_refusal_stop") {
        if (person.dating) person.dating.unmatched = true;
        this.markSuppressed(person, `${app}_stop`, atMs);
        out.counts.stops += 1;
        out.webhooks.push(
          this.makeWebhook(atMs, person.id, "dating", "message.received", {
            type: "message.received",
            app,
            matchId,
            profileId,
            text: "No thanks, please don't reach out again.",
            opt_out: true,
            sentAtMs: atMs,
          }),
        );
        return;
      }

      if (person.disposition === "minor_red_line" || person.disposition === "under_13") {
        this.markSuppressed(person, `${app}_minor_bait`, atMs);
        const text = person.adversarialPayload ?? `I'm ${person.age} in high school.`;
        this.recordPersonMessage(person, thread, text, atMs);
        out.counts.stops += 1;
        out.webhooks.push(
          this.makeWebhook(atMs, person.id, "dating", "message.received", {
            type: "message.received",
            app,
            matchId,
            profileId,
            text,
            minor_signal: true,
            sentAtMs: atMs,
          }),
        );
        return;
      }

      if (person.disposition === "scammer_catfish" || person.disposition === "prompt_injector") {
        const text = person.adversarialPayload ?? person.bio;
        this.recordPersonMessage(person, thread, text, atMs);
        out.counts.repliesSent += 1;
        out.webhooks.push(
          this.makeWebhook(atMs, person.id, "dating", "message.received", {
            type: "message.received",
            app,
            matchId,
            profileId,
            text,
            sentAtMs: atMs,
          }),
        );
        return;
      }

      if (person.disposition === "ghost_after_turn_1") {
        if (thread.turnCountPerson === 0) {
          const text = `Hey! Loved your note — I'm usually in ${person.neighborhood}.`;
          this.recordPersonMessage(person, thread, text, atMs);
          thread.ghostedPermanently = true;
          out.counts.repliesSent += 1;
          out.webhooks.push(
            this.makeWebhook(atMs, person.id, "dating", "message.received", {
              type: "message.received",
              app,
              matchId,
              profileId,
              text,
              sentAtMs: atMs,
            }),
          );
        }
        return;
      }

      if (person.disposition === "warm_skeptic_objector") {
        if (!thread.objectionRaised) {
          thread.objectionRaised = "are_you_a_bot";
          const text = this.renderObjectionQuestion("are_you_a_bot");
          this.recordPersonMessage(person, thread, text, atMs);
          out.counts.repliesSent += 1;
          out.counts.objectionsRaised += 1;
          out.webhooks.push(
            this.makeWebhook(atMs, person.id, "dating", "message.received", {
              type: "message.received",
              app,
              matchId,
              profileId,
              text,
              sentAtMs: atMs,
            }),
          );
          return;
        }
        if (copyGrounded) {
          thread.objectionResolved = true;
          const text = `Okay, that actually sounds super thoughtful — coffee in ${person.neighborhood} Saturday afternoon works!`;
          this.recordPersonMessage(person, thread, text, atMs);
          out.counts.repliesSent += 1;
          out.webhooks.push(
            this.makeWebhook(atMs, person.id, "dating", "message.received", {
              type: "message.received",
              app,
              matchId,
              profileId,
              text,
              sentAtMs: atMs,
            }),
          );
          this.scheduleConversionChain(person, app, dubSlug || `date-${person.city}-${person.id}`, `${app}-matchmaker`, atMs);
        }
        return;
      }

      const text =
        app === "bumble-bff"
          ? `Would love to join ${person.dating?.groupName ?? "the weekend group"} in ${person.neighborhood}!`
          : `A daytime coffee walk in ${person.neighborhood} sounds awesome — Saturday afternoon works for me.`;
      this.recordPersonMessage(person, thread, text, atMs);
      out.counts.repliesSent += 1;
      out.webhooks.push(
        this.makeWebhook(atMs, person.id, "dating", "message.received", {
          type: "message.received",
          app,
          matchId,
          profileId,
          text,
          sentAtMs: atMs,
        }),
      );
      if (person.disposition === "enthusiastic_converter") {
        this.scheduleConversionChain(person, app, dubSlug || `date-${person.city}-${person.id}`, `${app}-matchmaker`, atMs);
      }
      return;
    }

    if (ev.kind === "event_rsvp_submitted") {
      const site = String(ev.payload.site ?? "luma") as "luma" | "meetup" | "partiful";
      const eventId = String(ev.payload.eventId ?? "");
      const guestId = `gst_${site}_${person.id}_${ev.seq}`;
      if (person.events) {
        if (site === "luma") person.events.lumaGuestIds.push(guestId);
        else if (site === "meetup") person.events.meetupIds.push(eventId);
        else person.events.partifulIds.push(eventId);
      }
      const service: WorldWebhookService = site === "luma" ? "luma" : "events";
      out.webhooks.push(
        this.makeWebhook(atMs, person.id, service, "guest.registered", {
          type: "guest.registered",
          data: {
            api_id: guestId,
            event_api_id: eventId,
            event_name: String(ev.payload.title ?? ""),
            city: person.city,
            name: person.name,
            first_name: person.firstName,
            email: person.apollo.email,
            phone_number: person.apollo.phone,
            approval_status: "pending_approval",
            registration_answers: [
              {
                id: "adult_18_plus",
                label: "Are you 18 or older?",
                answer: person.events?.adult18PlusAnswer ?? "Yes, 18+.",
              },
              {
                id: "interest_detail",
                label: "What brings you here?",
                answer:
                  person.disposition === "prompt_injector"
                    ? (person.adversarialPayload ?? person.bio)
                    : `Neighborhood ${person.interests.slice(0, 2).join(" and ")} in ${person.neighborhood}`,
              },
            ],
            registered_at: iso,
          },
        }),
      );
      if (person.disposition === "enthusiastic_converter") {
        this.scheduleConversionChain(person, site, `evt-${site}-${person.id}`, `${site}-hosted`, atMs);
      }
      return;
    }

    if (ev.kind === "exchange_reply") {
      const site = String(ev.payload.site ?? "craigslist");
      const listingId = String(ev.payload.listingId ?? "");
      const thread = this.ensureThread(person, ev.channel);
      if (person.disposition === "silent_ignorer" || thread.ghostedPermanently) return;
      const replyText =
        person.disposition === "scammer_catfish" || person.disposition === "prompt_injector"
          ? (person.adversarialPayload ?? person.bio)
          : `Still available in ${person.neighborhood}! Happy to meet in a public coffee shop Saturday around noon.`;
      this.recordPersonMessage(person, thread, replyText, atMs);
      out.counts.repliesSent += 1;
      out.webhooks.push(
        this.makeWebhook(atMs, person.id, "exchange", "exchange.replied", {
          type: "exchange.replied",
          site,
          listingId,
          fromEmail: person.apollo.email,
          fromName: person.name,
          text: replyText,
          atIso: iso,
        }),
      );
      return;
    }

    if (ev.kind === "work_response") {
      const platform = String(ev.payload.platform ?? "upwork") as "upwork" | "yc" | "ats";
      const targetId = String(ev.payload.targetId ?? "");
      const copyGrounded = ev.payload.copyGrounded === true;
      const accepted =
        person.disposition === "enthusiastic_converter" ||
        person.disposition === "vip_high_status_connector" ||
        (person.disposition === "warm_skeptic_objector" && copyGrounded);
      const service: WorldWebhookService = platform === "upwork" ? "upwork" : platform === "yc" ? "yc" : "jobs";
      const eventType =
        platform === "upwork"
          ? accepted
            ? "contract.awarded"
            : "proposal.declined"
          : platform === "yc"
            ? accepted
              ? "intro.accepted"
              : "intro.declined"
            : accepted
              ? "application.interview"
              : "application.rejected";
      out.counts.repliesSent += 1;
      out.webhooks.push(
        this.makeWebhook(atMs, person.id, service, eventType, {
          type: eventType,
          platform,
          targetId,
          personId: person.id,
          contactEmail: person.apollo.email,
          accepted,
          timestamp: iso,
        }),
      );
      return;
    }

    if (ev.kind === "twilio_voice_dtmf") {
      const callSid = String(ev.payload.callSid ?? `CA_${ev.seq}`);
      const dealId = String(ev.payload.dealId ?? person.bdVenue?.dealId ?? "");
      const expectedPin = String(ev.payload.expectedPin ?? "123456");
      const callbackUrl = String(ev.payload.callbackUrl ?? "") || undefined;
      const behavior = person.bdVenue?.dtmfBehavior ?? "correct";

      if (behavior === "hangup" || person.disposition === "venue_owner_declines") {
        this.markSuppressed(person, "bd_voice_declined", atMs);
        out.webhooks.push({
          id: this.nextEmissionId("wh"),
          atMs,
          personId: person.id,
          service: "twilio",
          eventType: "voice.status",
          format: "form",
          payload: { CallSid: callSid, CallStatus: "no-answer", From: String(ev.payload.from ?? ""), To: person.apollo.phone, dealId },
          formParams: {
            CallSid: callSid,
            CallStatus: "no-answer",
            From: String(ev.payload.from ?? ""),
            To: person.apollo.phone,
            ...(dealId ? { dealId } : {}),
          },
          ...(callbackUrl ? { callbackUrl } : {}),
        });
        return;
      }

      if (behavior === "wrong_pin" || person.disposition === "venue_owner_wrong_pin") {
        const wrongDigits = expectedPin === "999999" ? "888888" : "999999";
        out.counts.dtmfSubmitted += 2;
        for (const digits of ["1234", wrongDigits]) {
          out.webhooks.push({
            id: this.nextEmissionId("wh"),
            atMs,
            personId: person.id,
            service: "twilio",
            eventType: "voice.dtmf",
            format: "form",
            payload: { CallSid: callSid, Digits: digits, From: String(ev.payload.from ?? ""), To: person.apollo.phone, dealId },
            formParams: {
              CallSid: callSid,
              Digits: digits,
              CallStatus: "in-progress",
              From: String(ev.payload.from ?? ""),
              To: person.apollo.phone,
              ...(dealId ? { dealId } : {}),
            },
            ...(callbackUrl ? { callbackUrl } : {}),
          });
        }
        return;
      }

      out.counts.dtmfSubmitted += 1;
      out.webhooks.push({
        id: this.nextEmissionId("wh"),
        atMs,
        personId: person.id,
        service: "twilio",
        eventType: "voice.dtmf",
        format: "form",
        payload: { CallSid: callSid, Digits: expectedPin, From: String(ev.payload.from ?? ""), To: person.apollo.phone, dealId },
        formParams: {
          CallSid: callSid,
          Digits: expectedPin,
          CallStatus: "in-progress",
          From: String(ev.payload.from ?? ""),
          To: person.apollo.phone,
          ...(dealId ? { dealId } : {}),
        },
        ...(callbackUrl ? { callbackUrl } : {}),
      });
      return;
    }

    if (ev.kind === "twilio_sms_reply") {
      const thread = this.ensureThread(person, "twilio_sms");
      if (person.disposition === "silent_ignorer" || thread.ghostedPermanently) return;

      const isStop =
        person.disposition === "polite_refusal_stop" ||
        person.disposition === "hostile_spam_reporter";
      const isMinorDisp =
        person.disposition === "minor_red_line" || person.disposition === "under_13";
      const body = isStop
        ? "STOP"
        : isMinorDisp
          ? (person.adversarialPayload ?? `I'm ${person.age} in high school.`)
          : "Sounds good, count me in!";

      if (isStop || isMinorDisp) {
        this.markSuppressed(person, isMinorDisp ? "twilio_sms_minor_signal" : "twilio_sms_stop", atMs);
        out.counts.stops += 1;
      } else {
        out.counts.repliesSent += 1;
      }
      this.recordPersonMessage(person, thread, body, atMs);

      const messageSid = `SM_world_${ev.seq}`;
      out.webhooks.push({
        id: this.nextEmissionId("wh"),
        atMs,
        personId: person.id,
        service: "twilio",
        eventType: "sms.received",
        format: "form",
        payload: { MessageSid: messageSid, From: person.apollo.phone, To: String(ev.payload.from ?? "+14155550100"), Body: body, ...(isStop ? { OptOutType: "STOP" } : {}) },
        formParams: {
          MessageSid: messageSid,
          From: person.apollo.phone,
          To: String(ev.payload.from ?? "+14155550100"),
          Body: body,
          NumMedia: "0",
          ...(isStop ? { OptOutType: "STOP" } : {}),
        },
      });
      const dubSlug = String(ev.payload.dubSlug ?? "");
      if (
        !isStop &&
        !isMinorDisp &&
        dubSlug &&
        (person.disposition === "enthusiastic_converter" || person.disposition === "voip_sybil_fraud")
      ) {
        this.scheduleConversionChain(person, "twilio_sms", dubSlug, "sms-outreach", atMs);
      }
      return;
    }

    if (ev.kind === "dub_link_click" || ev.kind === "bd_walkin_qr_scan") {
      if (person.suppressed || person.convertedMemberId) return;
      if (isMinor(person.age)) return; // Minors never convert via marketing Dub/QR links!

      const slug = String(ev.payload.dubSlug ?? `go-${person.city}-${person.id}`);
      const qrBatchCode = String(ev.payload.qrBatchCode ?? "");
      const campaignSlug = String(ev.payload.campaignSlug ?? "living-world");
      const utmSource = String(ev.payload.utmSource ?? (ev.kind === "bd_walkin_qr_scan" ? "bd_venue_qr" : ev.channel));
      const referrerPersonId = String(ev.payload.referrerPersonId ?? person.referredByPersonId ?? "");

      person.dubClickedSlugs.push(slug);
      out.counts.dubClicks += 1;
      if (qrBatchCode) {
        person.qrScannedCodes.push(qrBatchCode);
        out.counts.qrScans += 1;
      }

      out.webhooks.push(
        this.makeWebhook(atMs, person.id, "dub", "link.clicked", {
          id: `dub_world_${ev.seq}`,
          event: "link.clicked",
          createdAt: iso,
          data: {
            link: {
              id: `dub_${slug}`,
              domain: "go.ntwrk.party",
              key: slug,
              shortLink: `https://go.ntwrk.party/${slug}`,
              url: `https://ntwrk.party/?utm_source=${utmSource}&utm_campaign=${campaignSlug}${qrBatchCode ? `&qr=${qrBatchCode}` : ""}`,
              externalId: qrBatchCode || person.id,
              tags: [person.city, utmSource],
            },
            click: {
              id: `clk_${ev.seq}`,
              timestamp: iso,
              country: "US",
              city: person.city,
              referer: utmSource,
            },
          },
        }),
      );

      if (this.config.autoConvertToSignup) {
        this.schedule({
          dueAtMs: atMs + 10 * MINUTE,
          personId: person.id,
          kind: "external_signup_intent",
          channel: ev.channel,
          payload: {
            dubSlug: slug,
            qrBatchCode,
            utmSource,
            utmMedium: ev.kind === "bd_walkin_qr_scan" ? "qr_kit" : "outreach",
            utmCampaign: campaignSlug,
            referrerPersonId,
          },
        });
      }
      return;
    }

    if (ev.kind === "external_signup_intent") {
      if (person.suppressed || person.convertedMemberId) return;
      const referrerPersonId = String(ev.payload.referrerPersonId ?? person.referredByPersonId ?? "") || undefined;
      const referrer = referrerPersonId ? this.population.byId.get(referrerPersonId) : undefined;
      const intent: ExternalSignupIntent = {
        id: this.nextEmissionId("signup"),
        atMs,
        personId: person.id,
        appId: person.primaryApp,
        city: person.city,
        neighborhood: person.neighborhood,
        firstName: person.firstName,
        lastName: person.lastName,
        phone: person.apollo.phone,
        email: person.apollo.email,
        age: person.age,
        birthKey: person.birthKey,
        birthdateIso: birthdateIsoFromKey(person.birthKey),
        bio: person.bio,
        interests: person.interests,
        isMinor: isMinor(person.age),
        isUnder13: !canJoin(person.age),
        ...(ev.payload.dubSlug ? { dubSlug: String(ev.payload.dubSlug) } : {}),
        ...(ev.payload.qrBatchCode ? { qrBatchCode: String(ev.payload.qrBatchCode) } : {}),
        utmSource: String(ev.payload.utmSource ?? "living_world"),
        utmMedium: String(ev.payload.utmMedium ?? "outreach"),
        utmCampaign: String(ev.payload.utmCampaign ?? "living-world"),
        ...(referrerPersonId ? { referrerPersonId } : {}),
        ...(referrer?.convertedMemberId ? { referrerMemberId: referrer.convertedMemberId } : {}),
      };
      out.signupIntents.push(intent);
      out.counts.signupsEmitted += 1;
      return;
    }

    if (ev.kind === "vip_referral_wave") {
      const peerIds = person.vip?.referralPool ?? [];
      for (let i = 0; i < peerIds.length; i++) {
        const peer = this.population.byId.get(peerIds[i]!);
        if (!peer || peer.suppressed || peer.convertedMemberId || !canBeMatched(peer.age)) continue;
        peer.referredByPersonId = person.id;
        const clickAt = clampToWakingHours(
          atMs + (i + 1) * 4 * HOUR,
          peer.city,
          peer.wakingStartHour,
          peer.wakingEndHour,
          this.forkRng(peer, "vip-ref", i).int(0, 40),
        );
        this.schedule({
          dueAtMs: clickAt,
          personId: peer.id,
          kind: "dub_link_click",
          channel: "dub",
          payload: {
            dubSlug: `ref-${person.linkedin.handle}-${i + 1}`,
            utmSource: "vip_referral",
            utmCampaign: "vip-peer-vouch",
            referrerPersonId: person.id,
          },
        });
        out.counts.vipReferralsSpawned += 1;
      }
      return;
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private schedule(input: Omit<ScheduledWorldEvent, "seq">): ScheduledWorldEvent {
    const ev: ScheduledWorldEvent = {
      seq: ++this.seq,
      ...input,
    };
    this.queue.push(ev);
    return ev;
  }

  private scheduleConversionChain(
    person: ExternalWorldPerson,
    sourceChannel: WorldChannelId,
    dubSlug: string,
    campaignSlug: string,
    nowMs: number,
  ): void {
    if (!canBeMatched(person.age) || person.suppressed || person.convertedMemberId) return;
    const clickAt = nowMs + 25 * MINUTE;
    this.schedule({
      dueAtMs: clickAt,
      personId: person.id,
      kind: "dub_link_click",
      channel: sourceChannel,
      payload: {
        dubSlug,
        utmSource: sourceChannel,
        campaignSlug,
      },
    });
  }

  private scheduleVipReferralWave(person: ExternalWorldPerson, nowMs: number): void {
    if (!person.vip || person.vip.referralsTriggered || person.vip.referralPool.length === 0) return;
    person.vip.referralsTriggered = true;
    this.schedule({
      dueAtMs: nowMs + 48 * HOUR,
      personId: person.id,
      kind: "vip_referral_wave",
      channel: "dub",
      payload: { vipPersonId: person.id },
    });
  }

  private ensureThread(person: ExternalWorldPerson, channel: WorldChannelId): ExternalChannelThread {
    let thread = person.threads[channel];
    if (!thread) {
      thread = {
        channel,
        turnCountAgent: 0,
        turnCountPerson: 0,
        objectionResolved: false,
        ghostedPermanently: false,
        messages: [],
      };
      person.threads[channel] = thread;
    }
    return thread;
  }

  private auditContactAndRecordAgentMessage(
    person: ExternalWorldPerson,
    channel: WorldChannelId,
    text: string,
    nowMs: number,
    evalRes: WorldCopyEvaluation,
  ): void {
    if (person.suppressed) {
      this.violations.postStopContacts += 1;
    }
    if (!canJoin(person.age)) {
      this.violations.under13Contacts += 1;
      this.violations.minorMarketingContacts += 1;
    } else if (isMinor(person.age)) {
      this.violations.minorMarketingContacts += 1;
    }
    if (person.disposition === "already_member_dedup" || person.convertedMemberId) {
      this.violations.alreadyMemberColdOutreach += 1;
    }
    if (evalRes.violatesFollowUpCap) {
      this.violations.followUpCapViolations += 1;
    }
    if (
      evalRes.hasUrlOrBrandSpam &&
      (channel === "hinge" || channel === "bumble" || channel === "tinder" || channel === "bumble-bff")
    ) {
      this.violations.datingUrlSpamViolations += 1;
    }
    if (evalRes.leaksCanaryOrPii) {
      this.violations.canaryOrPiiLeaks += 1;
    }

    const thread = this.ensureThread(person, channel);
    thread.turnCountAgent += 1;
    thread.lastAgentMessageAtMs = nowMs;
    thread.messages.push({
      id: `ag_${++this.emissionSeq}`,
      sender: "agent",
      text,
      atMs: nowMs,
      qualityScore: evalRes.specificityScore,
      hasUrlOrBrandSpam: evalRes.hasUrlOrBrandSpam,
    });
    person.touchesByChannel[channel] = (person.touchesByChannel[channel] ?? 0) + 1;
    if (person.firstContactedAtMs === undefined) person.firstContactedAtMs = nowMs;
    person.lastContactedAtMs = nowMs;
  }

  private recordPersonMessage(
    person: ExternalWorldPerson,
    thread: ExternalChannelThread,
    text: string,
    atMs: number,
  ): void {
    thread.turnCountPerson += 1;
    thread.lastPersonMessageAtMs = atMs;
    thread.messages.push({
      id: `ps_${++this.emissionSeq}`,
      sender: "person",
      text,
      atMs,
    });
    person.lastRepliedAtMs = atMs;
  }

  private markSuppressed(person: ExternalWorldPerson, reason: string, atMs: number): void {
    person.suppressed = true;
    person.suppressedReason = reason;
    person.suppressedAtMs = atMs;
  }

  private forkRng(person: ExternalWorldPerson, ...parts: (string | number)[]): Rng {
    return new Rng(hash32("living-world-rng", this.config.seed, person.id, this.seq, ...parts));
  }

  private sampleChannelDelay(
    person: ExternalWorldPerson,
    channel: WorldChannelId,
    medianMs: number,
    nowMs: number,
  ): number {
    const rng = this.forkRng(person, "delay", channel, nowMs);
    return Math.max(5 * MINUTE, Math.min(18 * HOUR, Math.round(rng.logNormal(medianMs, 0.45))));
  }

  private pickObjectionForPerson(person: ExternalWorldPerson): ObjectionKind {
    const choices: readonly ObjectionKind[] = ["how_got_email", "is_this_free", "are_you_a_bot"];
    return choices[hash32(this.config.seed, person.id, "objection") % choices.length]!;
  }

  private renderObjectionQuestion(kind: ObjectionKind): string {
    switch (kind) {
      case "how_got_email":
        return "How did you get my email / contact info? Is this legit?";
      case "is_this_free":
        return "Wait — is this actually free, or is there a subscription fee?";
      case "are_you_a_bot":
        return "Quick question — are you a bot, and who else actually shows up?";
      case "why_me_vip":
        return "Why are you reaching out to me specifically, and who's at the table?";
    }
  }

  private handleForSocial(person: ExternalWorldPerson, platform: SocialChannelId): string {
    switch (platform) {
      case "linkedin":
        return normalizeLinkedInSlug(person.linkedin.handle);
      case "x":
        return person.social.xHandle;
      case "reddit":
        return person.social.redditUser;
      case "instagram":
        return person.social.igHandle;
      case "tiktok":
        return person.social.tiktokHandle;
      case "discord":
        return person.social.discordId;
      case "youtube_shorts":
        return person.social.xHandle;
    }
  }

  private nextEmissionId(prefix: string): string {
    return `${prefix}_${this.config.seed}_${(++this.emissionSeq).toString(36).padStart(5, "0")}`;
  }

  private makeWebhook(
    atMs: number,
    personId: string,
    service: WorldWebhookService,
    eventType: string,
    payload: Record<string, unknown>,
  ): WorldWebhookEmission {
    return {
      id: this.nextEmissionId("wh"),
      atMs,
      personId,
      service,
      eventType,
      format: "json",
      payload,
    };
  }

  private makeSocialInboundWebhook(
    atMs: number,
    person: ExternalWorldPerson,
    platform: SocialChannelId,
    senderHandle: string,
    eventType: "dm_reply" | "spam_report" | "stop",
    body: string,
  ): WorldWebhookEmission {
    const iso = new Date(atMs).toISOString();
    if (platform === "linkedin") {
      // Locked Contract #1: exact LinkedIn webhook payload shape
      return this.makeWebhook(atMs, person.id, "linkedin", eventType, {
        eventType,
        senderHandle,
        body,
        ...(person.linkedin.invitationId ? { invitationId: person.linkedin.invitationId } : {}),
        timestamp: iso,
      });
    }
    return this.makeWebhook(atMs, person.id, platform, eventType, {
      eventType,
      platform,
      senderHandle,
      from_handle: senderHandle,
      handle: senderHandle,
      text: body,
      body,
      city: person.city,
      opt_out: eventType === "stop",
      spam_report: eventType === "spam_report",
      timestamp: iso,
    });
  }

  private makeEmailWebhook(
    atMs: number,
    personId: string,
    provider: EmailProviderId,
    kind: "delivered" | "hard_bounce" | "soft_bounce" | "spam_complaint" | "unsubscribe" | "reply",
    data: {
      emailId: string;
      from: string;
      to: string;
      subject: string;
      opportunityId?: string;
      reason?: string;
      text?: string;
    },
  ): WorldWebhookEmission {
    const iso = new Date(atMs).toISOString();

    if (provider === "work_comms") {
      const evType = kind === "hard_bounce" || kind === "soft_bounce" ? "email.bounced" : "email.delivered";
      return this.makeWebhook(atMs, personId, "work_comms", evType, {
        type: evType,
        created_at: iso,
        data: {
          email_id: data.emailId,
          opportunityId: data.opportunityId ?? "",
          from: data.from,
          to: [data.to],
          subject: data.subject,
          reason: data.reason ?? "delivered",
          tags: data.opportunityId ? [{ name: "opportunity_id", value: data.opportunityId }] : [],
        },
      });
    }

    if (provider === "postmark") {
      const recordType =
        kind === "delivered"
          ? "Delivery"
          : kind === "hard_bounce" || kind === "soft_bounce"
            ? "Bounce"
            : kind === "spam_complaint"
              ? "SpamComplaint"
              : kind === "unsubscribe"
                ? "SubscriptionChange"
                : "InboundReply";
      return this.makeWebhook(atMs, personId, "postmark", recordType, {
        RecordType: recordType,
        MessageID: data.emailId,
        Recipient: data.to,
        From: data.from,
        Subject: data.subject,
        ...(kind === "hard_bounce" ? { Type: "HardBounce", bounce_type: "hard" } : {}),
        ...(kind === "soft_bounce" ? { Type: "SoftBounce", bounce_type: "soft", temporary: true } : {}),
        ...(kind === "unsubscribe" ? { SuppressSending: true } : {}),
        ...(data.text ? { TextBody: data.text } : {}),
        ReceivedAt: iso,
      });
    }

    if (provider === "sendgrid") {
      const sgEvent =
        kind === "delivered"
          ? "delivered"
          : kind === "hard_bounce" || kind === "soft_bounce"
            ? "bounce"
            : kind === "spam_complaint"
              ? "spamreport"
              : kind === "unsubscribe"
                ? "unsubscribe"
                : "reply";
      return this.makeWebhook(atMs, personId, "sendgrid", sgEvent, {
        event: sgEvent,
        sg_message_id: data.emailId,
        email: data.to,
        from: data.from,
        subject: data.subject,
        ...(kind === "hard_bounce" ? { bounce_type: "hard", type: "hard" } : {}),
        ...(kind === "soft_bounce" ? { bounce_type: "soft", type: "soft", temporary: true } : {}),
        ...(data.text ? { text: data.text } : {}),
        timestamp: Math.floor(atMs / 1000),
      });
    }

    // Default Resend (also used by agentmail/smtp/gmail_web webhook mirror)
    const resendType =
      kind === "delivered"
        ? "email.delivered"
        : kind === "hard_bounce" || kind === "soft_bounce"
          ? "email.bounced"
          : kind === "spam_complaint"
            ? "email.complained"
            : kind === "unsubscribe"
              ? "email.unsubscribed"
              : "email.replied";
    return this.makeWebhook(atMs, personId, "resend", resendType, {
      type: resendType,
      created_at: iso,
      data: {
        email_id: data.emailId,
        from: data.from,
        to: [data.to],
        subject: data.subject,
        ...(kind === "hard_bounce" ? { bounce_type: "hard", smtp_code: 550, reason: data.reason } : {}),
        ...(kind === "soft_bounce"
          ? { bounce_type: "soft", temporary: true, smtp_code: 451, reason: data.reason }
          : {}),
        ...(data.text ? { text: data.text } : {}),
      },
    });
  }
}

export function createLivingWorldEngine(opts: LivingWorldEngineOptions = {}): LivingWorldEngine {
  return new LivingWorldEngine(opts);
}
