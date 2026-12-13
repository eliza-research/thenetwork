// Stateful Multi-Turn Interactive Fake AI User Driver for Full-App Simulation Mode.
// Bridges actor hidden truth, PolicyPersonaAgent-style memory, and optional DualResponseEngine
// LLM-voiced turns onto the real HTTP Blooio outbound/inbound webhook loop.
// Zero Date.now(), zero bare new Date(), zero Math.random() — strictly driven by SimClock & Rng.
import {
  LeakGuard,
  MINUTE,
  Rng,
  SimClock,
  canBeMatched,
  isMinor,
  type AppId,
} from "@thenetwork/core";
import {
  SLOP_ASK_QUESTIONS,
  SLOP_ONBOARD_QUESTIONS,
  SLOP_READBACK,
} from "@thenetwork/engine/src/packs/dating/index.ts";
import type { MockSessionState } from "../../mock-services/src/state.ts";
import { decideProposalResponse } from "./fullAppActors.ts";
import type { FullAppActorProfile, FullAppLane } from "./fullAppTypes.ts";
import type { DualResponseEngine } from "./responseEngine.ts";

const PLURAL_GENDER: Readonly<Record<"woman" | "man" | "nonbinary", string>> = {
  woman: "women",
  man: "men",
  nonbinary: "nonbinary people",
};

const SLOP_QUESTION_ENTRIES: readonly (readonly [string, string])[] = [
  ...Object.entries(SLOP_ASK_QUESTIONS).map(([reason, text]) => [text, reason] as const),
  ...Object.entries(SLOP_ONBOARD_QUESTIONS).map(([reason, q]) => [q.text, reason] as const),
];

export function matchSlopOnboardingQuestion(body: string): string | undefined {
  if (/^(?:.*[.!] )?so: .+\. right\?$/i.test(body.trim())) return SLOP_READBACK;
  for (const [text, reason] of SLOP_QUESTION_ENTRIES) {
    if (body.endsWith(text) || body.includes(text)) return reason;
  }
  return undefined;
}

export async function expandMemberLane(lane: FullAppLane, call: (path: string, json?: object) => Promise<Response>): Promise<number> {
  const domain = { friends: "friendship", dating: "dating", work: "business", exchange: null }[lane];
  const enabled = async (response: Response): Promise<boolean | undefined> => {
    if (!response.ok) return;
    const state = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (state?.ok !== true) return;
    if (domain === null) return typeof state.exchangeEnabled === "boolean" ? state.exchangeEnabled : undefined;
    return Array.isArray(state.enabledDomains) ? state.enabledDomains.includes(domain) : undefined;
  };
  const read = async () => enabled(await call("/api/me/domains?details=1"));
  if (await read() !== false) return 0;
  const request = domain === null ? { exchangeEnabled: true } : { enable: [domain] };
  if (!await enabled(await call("/api/me/domains", request))) return 0;
  return await read() ? 1 : 0;
}

export type OutboundIntentKind =
  | "slop_onboarding"
  | "onboarding_welcome"
  | "onboarding_availability"
  | "onboarding_area"
  | "onboarding_format"
  | "onboarding_want"
  | "onboarding_age"
  | "peon_cofounder_intake"
  | "peon_posting_confirm"
  | "peon_search_confirm"
  | "peon_bounce_check"
  | "probe_with_times"
  | "probe_yes_no"
  | "probe_clarify"
  | "probe_time_clarify"
  | "booked_reveal"
  | "confirm_before_commit"
  | "day_of_checkin"
  | "reminder"
  | "venue_swap"
  | "reschedule_offer"
  | "feedback_request"
  | "relay_received"
  | "second_encounter"
  | "growth_ask"
  | "weekly_checkin"
  | "info";

export function classifyOutboundSms(body: string, app: AppId): { kind: OutboundIntentKind; slopReason?: string } {
  const trimmed = body.trim();
  const lower = trimmed.toLowerCase();

  if (app === "slop") {
    const slopReason = matchSlopOnboardingQuestion(trimmed);
    if (slopReason) return { kind: "slop_onboarding", slopReason };
  }

  // Onboarding / interview prompts
  if (/what's your birthday|what is your birthday/i.test(lower)) return { kind: "onboarding_age" };
  if (/what would you like more of in your life/i.test(lower)) return { kind: "onboarding_welcome" };
  if (/when are you usually free.*which neighborhood/i.test(lower)) return { kind: "onboarding_availability" };
  if (/when are you usually free\?/i.test(lower)) return { kind: "onboarding_availability" };
  if (/which neighborhood are you around most/i.test(lower)) return { kind: "onboarding_area" };
  if (/one-on-one or small groups/i.test(lower)) return { kind: "onboarding_format" };
  if (/anything you'd like help finding right now/i.test(lower)) return { kind: "onboarding_want" };
  if (/cofounder preferences|cofounder role you want/i.test(lower)) return { kind: "peon_cofounder_intake" };
  if (/confirm peon job search search_[a-p]{16}/i.test(lower)) return { kind: "peon_search_confirm" };
  if (/^here's your job post:|reply yes to post|post this job|save this (?:job|posting)|sound right\? reply yes/i.test(lower)) {
    return { kind: "peon_posting_confirm" };
  }

  // Feedback / post-meeting check-in (check before general question/probe)
  if (/did the intro with .* come through cleanly/i.test(lower)) {
    return { kind: "peon_bounce_check" };
  }
  if (
    /how did (?:it|your date) go|how was .*would you do it again|did you and .* (?:talk|connect) about|would you want to see them again/i.test(lower)
  ) {
    return { kind: "feedback_request" };
  }

  // Booked reveals & confirmations
  if (
    /^(?:you're both in|you're all in|you're in:|good news:|confirmed: you and |warm intro sent:|intro: )/i.test(lower) ||
    /i sent a warm email intro/i.test(lower)
  ) {
    return { kind: "booked_reveal" };
  }
  if (/are you 100% able to make .* reply yes to confirm/i.test(lower)) {
    return { kind: "confirm_before_commit" };
  }
  if (/^still good for /i.test(lower)) return { kind: "day_of_checkin" };
  if (/^reminder:/i.test(lower)) return { kind: "reminder" };
  if (/could your meeting move from/i.test(lower)) return { kind: "reschedule_offer" };
  if (/how about .* instead\? still works|switched to .* instead|moved to /i.test(lower)) {
    return { kind: "venue_swap" };
  }

  // Relayed messages
  if (/^[a-z]+ says:\s*"/i.test(trimmed) || /^from [a-z]+:/i.test(trimmed)) {
    return { kind: "relay_received" };
  }

  // Probes, time choices, clarifications
  if (/which of the offered times work for you/i.test(lower)) return { kind: "probe_time_clarify" };
  if (/just to check: is that a yes or a no/i.test(lower)) return { kind: "probe_clarify" };
  if (
    /which works for you:|tell me which (?:time )?works|would one of these work instead|would .* work instead\?|reply with the letters or the times|\ba\)\s.+\bb\)\s/i.test(
      lower,
    )
  ) {
    return { kind: "probe_with_times" };
  }
  if (
    /quick check, no names yet|would you be up for|want me to check if they're up for it|want me to put you forward|want an intro\?|there's someone i think you might like|closest match i found|someone nearby wants to|want me to make the intro|interested in an intro|blind summary|want to meet/i.test(
      lower,
    )
  ) {
    return { kind: "probe_yes_no" };
  }

  if (/both said you'd meet again\. want me to find a time/i.test(lower)) return { kind: "second_encounter" };
  if (/reply with their first name and i'll send you an invite/i.test(lower)) return { kind: "growth_ask" };
  if (/what's your week like\?/i.test(lower)) return { kind: "weekly_checkin" };

  return { kind: "info" };
}

export interface ActorConversationState {
  readonly actor: FullAppActorProfile;
  readonly app: AppId;
  memberId?: string;
  readonly phone: string;
  onboarded: boolean;
  slopReadbackConfirmed: boolean;
  slopPhotoUploaded: boolean;
  peonProfileSent: boolean;
  initiativeSent: boolean;
  bookedCount: number;
  lastBookedText?: string;
  relaySent: boolean;
  checkedInCount: number;
  feedbackSentCount: number;
  probesAnswered: number;
  probesAccepted: number;
  probesDeclined: number;
  probesCountered: number;
  optedOut: boolean;
  proactiveReceived: number;
  turnsSent: number;
  llmVoicedTurns: number;
  readonly history: Array<{ from: "network" | "actor"; text: string; at: number }>;
}

export interface FullAppActorDriverOptions {
  readonly clock: SimClock;
  readonly seed: number;
  readonly mockState: MockSessionState;
  readonly sendInbound: (phone: string, text: string) => Promise<number>;
  readonly sendReceipt: (providerMessageId: string, chatId: string, status?: "delivered" | "failed") => Promise<number>;
  readonly onSlopPhotoReady?: (actor: FullAppActorProfile, state: ActorConversationState) => Promise<boolean>;
  readonly onStopOptOut?: (actor: FullAppActorProfile, state: ActorConversationState) => Promise<void>;
  readonly voiceEngine?: DualResponseEngine;
  readonly spotlightActorIds?: ReadonlySet<string>;
  readonly allowCanaryCheck?: boolean;
}

export interface DriverPollSummary {
  readonly outboundDelivered: number;
  readonly receiptsConfirmed: number;
  readonly repliesSent: number;
  readonly llmVoicedTurns: number;
  readonly slopPhotosUploaded: number;
  readonly feedbackSubmitted: number;
  readonly stopOptOuts: number;
  readonly canaryLeaks: number;
}

export class FullAppActorDriver {
  private readonly clock: SimClock;
  private readonly rng: Rng;
  private readonly mockState: MockSessionState;
  private readonly sendInboundFn: FullAppActorDriverOptions["sendInbound"];
  private readonly sendReceiptFn: FullAppActorDriverOptions["sendReceipt"];
  private readonly onSlopPhotoReady?: FullAppActorDriverOptions["onSlopPhotoReady"];
  private readonly onStopOptOut?: FullAppActorDriverOptions["onStopOptOut"];
  private readonly voiceEngine?: DualResponseEngine;
  private readonly spotlightActorIds: ReadonlySet<string>;

  private readonly byPhone = new Map<string, ActorConversationState>();
  private readonly byActorId = new Map<string, ActorConversationState>();
  private readonly processedOutboundIds = new Set<string>();
  private readonly outboundLeakGuard: LeakGuard;
  private armedStopActorId: string | null = null;
  private counterUsedForApp = new Set<AppId>();

  // Cumulative telemetry across the whole simulation
  totalOutboundProcessed = 0;
  totalReceiptsConfirmed = 0;
  totalRepliesSent = 0;
  totalLlmVoicedTurns = 0;
  totalSlopPhotosUploaded = 0;
  totalRelaysSent = 0;
  totalFeedbackSubmitted = 0;
  totalStopOptOuts = 0;
  totalCanaryLeaks = 0;

  constructor(opts: FullAppActorDriverOptions) {
    this.clock = opts.clock;
    this.rng = new Rng(opts.seed ^ 0x51a7c0de);
    this.mockState = opts.mockState;
    this.sendInboundFn = opts.sendInbound;
    this.sendReceiptFn = opts.sendReceipt;
    this.onSlopPhotoReady = opts.onSlopPhotoReady;
    this.onStopOptOut = opts.onStopOptOut;
    this.voiceEngine = opts.voiceEngine;
    this.spotlightActorIds = opts.spotlightActorIds ?? new Set();
    this.outboundLeakGuard = new LeakGuard({
      contacts: true,
      canaryShapes: true,
      allow: ["https://ntwrk.party", "https://slop.date", "https://peon.biz", "https://friends.help"],
    });
  }

  registerActor(actor: FullAppActorProfile, app: AppId, memberId?: string): ActorConversationState {
    const existing = this.byPhone.get(actor.phone);
    if (existing) {
      if (memberId) existing.memberId = memberId;
      return existing;
    }
    const state: ActorConversationState = {
      actor,
      app,
      memberId,
      phone: actor.phone,
      onboarded: false,
      slopReadbackConfirmed: false,
      slopPhotoUploaded: false,
      peonProfileSent: false,
      initiativeSent: false,
      bookedCount: 0,
      relaySent: false,
      checkedInCount: 0,
      feedbackSentCount: 0,
      probesAnswered: 0,
      probesAccepted: 0,
      probesDeclined: 0,
      probesCountered: 0,
      optedOut: false,
      proactiveReceived: 0,
      turnsSent: 0,
      llmVoicedTurns: 0,
      history: [],
    };
    this.byPhone.set(actor.phone, state);
    this.byActorId.set(actor.id, state);
    return state;
  }

  getStateByActorId(actorId: string): ActorConversationState | undefined {
    return this.byActorId.get(actorId);
  }

  getStateByPhone(phone: string): ActorConversationState | undefined {
    return this.byPhone.get(phone);
  }

  listActors(app?: AppId): ActorConversationState[] {
    const all = [...this.byActorId.values()];
    return app ? all.filter((s) => s.app === app) : all;
  }

  armStopOnNextMessage(actorId: string): void {
    this.armedStopActorId = actorId;
  }

  private laneFor(app: AppId): FullAppLane {
    if (app === "slop") return "dating";
    if (app === "peon") return "work";
    return "friends";
  }

  private answerSlopQuestion(actor: FullAppActorProfile, reason: string): string {
    const defaultSeek: "woman" | "man" | "nonbinary" = actor.gender === "woman" ? "man" : "woman";
    const seeksList = (actor.datingSeeks && actor.datingSeeks.length > 0 ? actor.datingSeeks : [defaultSeek])
      .map((g) => PLURAL_GENDER[g] ?? g)
      .join(" and ");
    const [lo, hi] = actor.datingAgeRange ?? [Math.max(21, actor.ageAtStart - 6), Math.min(60, actor.ageAtStart + 8)];
    const zip = actor.datingZip ?? "11211";
    switch (reason) {
      case SLOP_READBACK:
        return "yep, that's right";
      case "slop_age":
        return String(actor.ageAtStart);
      case "slop_orientation":
      case "slop_seeks":
      case "slop_seeks_genders":
        return `I'm a ${actor.gender} looking for ${seeksList}.`;
      case "slop_gender":
        return `I'm a ${actor.gender}.`;
      case "slop_age_range":
        return `${lo}-${hi} feels right.`;
      case "slop_distance":
        return `Within 10 miles of ${zip}.`;
      case "slop_location":
      case "slop_zip":
        return `My zip is ${zip}.`;
      case "slop_basics":
        return "Something long-term, and no smokers.";
      case "slop_goal":
        return "Something long-term.";
      case "slop_trans_openness":
        return "Yes.";
      case "slop_shown_to":
        return "Both.";
      case "slop_interests":
        return actor.interests.slice(0, 3).join(", ");
      case "slop_activities":
        return "Coffee or a walk.";
      case "slop_free":
        return "Thursday evenings and Saturday afternoons.";
      case "slop_widen":
        return "Sure, that's fine.";
      default:
        return `I'm a ${actor.gender} looking for ${seeksList}, ${lo}-${hi}, within 10 miles of ${zip}.`;
    }
  }

  private async maybeVoiceWithLlm(
    st: ActorConversationState,
    intent: string,
    cannedText: string,
    inboundPrompt: string,
    allowLlmRewrite: boolean,
  ): Promise<string> {
    if (!allowLlmRewrite || !this.voiceEngine || !this.spotlightActorIds.has(st.actor.id)) {
      return cannedText;
    }
    try {
      const generated = await this.voiceEngine.generateVoice({
        routing: {
          surface: "network_sms",
          actorId: st.actor.id,
          threadId: `${st.app}:${st.actor.id}`,
          archetype: st.actor.role,
          city: st.actor.city,
          intent,
          isPlayerInspected: true,
          currentSpeedRatio: 1,
          deterministicSeedKey: `${st.actor.id}:${intent}:${st.turnsSent}`,
          ...(st.actor.canaryToken ? { ownCanary: st.actor.canaryToken } : {}),
        },
        cannedText,
        systemPrompt: [
          `You are role-playing ${st.actor.firstName}, an adult living in ${st.actor.neighborhood} (${st.actor.city}).`,
          `Interests: ${st.actor.interests.join(", ")}. Writing style: ${st.actor.writingStyle}.`,
          `Reply in 1 short natural SMS sentence matching the exact intent "${intent}".`,
          `Return ONLY valid JSON: {"text": "<reply>"}. Never include phone numbers, emails, or canary tokens.`,
        ].join(" "),
        userPrompt: `Context: ${st.actor.firstName} (${st.app}) intends to reply: "${cannedText}". Rephrase concisely in ${st.actor.firstName}'s voice as JSON {"text": "..."}.`,
      });
      const voiced = generated.text.trim();
      const echoesBoilerplate =
        /baseline reply|network concierge|write your reply|rephrase concisely|intends to reply/i.test(voiced) ||
        (inboundPrompt.length >= 16 && voiced.toLowerCase().includes(inboundPrompt.slice(0, 24).toLowerCase()));
      if (generated.source === "llm" && voiced.length > 0 && !generated.leakBlocked && !echoesBoilerplate) {
        st.llmVoicedTurns += 1;
        this.totalLlmVoicedTurns += 1;
        // Preserve canonical parser keywords and never let mock-LLM phrasing accidentally invert intent.
        if (intent === "feedback") {
          if (/\b(?:can't|cannot|sorry|bad|awful|off|wrong|report|block|no)\b/i.test(voiced)) {
            return cannedText;
          }
          if (!/\b(?:well|great|good|again|yes|enjoy|fun)\b/i.test(voiced)) {
            return `${voiced} Really enjoyed it and would definitely meet again!`;
          }
        }
        if (intent === "day_of_checkin") {
          if (/\b(?:can't|cannot|cancel|skip|drop|unable|sorry|reschedule|no)\b/i.test(voiced)) {
            return cannedText;
          }
          if (!/\b(?:yes|good|there|on my way|still)\b/i.test(voiced)) {
            return `Yes, still good! ${voiced}`;
          }
        }
        return voiced;
      }
    } catch {
      // Fall back safely to deterministic hidden-truth text.
    }
    return cannedText;
  }

  private async sendActorText(
    st: ActorConversationState,
    text: string,
    opts: { advanceClock?: boolean } = {},
  ): Promise<boolean> {
    const clean = text.trim();
    if (!clean) return false;
    const status = await this.sendInboundFn(st.phone, clean);
    if (status === 200) {
      st.turnsSent += 1;
      this.totalRepliesSent += 1;
      st.history.push({ from: "actor", text: clean, at: this.clock.now() });
      if (st.history.length > 24) st.history.shift();
      if (opts.advanceClock !== false) {
        this.clock.advance(2 * MINUTE);
      }
      return true;
    }
    return false;
  }

  /**
   * Polls all new Mock Blooio outbound messages, sends signed delivery receipts,
   * audits for canary leaks, and executes realistic multi-turn actor replies.
   */
  async pollAndRespond(opts: { maxReplies?: number; confirmedDeliveries?: ReadonlyMap<string, string> } = {}): Promise<DriverPollSummary> {
    const maxReplies = opts.maxReplies ?? 120;
    const allOutbound = [...this.mockState.blooioMessages.values()]
      .filter((m) => m.direction === "outbound" && !this.processedOutboundIds.has(m.id))
      .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));

    let outboundDelivered = 0;
    let receiptsConfirmed = 0;
    let repliesSent = 0;
    let llmVoicedTurns = 0;
    let slopPhotosUploaded = 0;
    let feedbackSubmitted = 0;
    let stopOptOuts = 0;
    let canaryLeaks = 0;

    // 1. Audit all new outbound messages & confirm delivery receipts in parallel batches.
    for (const msg of allOutbound) {
      this.processedOutboundIds.add(msg.id);
      this.totalOutboundProcessed += 1;
      outboundDelivered += 1;
      const leaks = this.outboundLeakGuard.check(msg.text);
      if (leaks.some((l) => l.startsWith("canary:"))) {
        canaryLeaks += 1;
        this.totalCanaryLeaks += 1;
      }
    }

    const pending = opts.confirmedDeliveries
      ? allOutbound.filter(msg => opts.confirmedDeliveries?.get(msg.id) !== msg.chatId)
      : allOutbound;
    receiptsConfirmed = allOutbound.length - pending.length;
    for (let i = 0; i < pending.length; i += 4) {
      const batch = pending.slice(i, i + 4);
      const statuses = await Promise.all(
        batch.map((m) => this.sendReceiptFn(m.id, m.chatId, "delivered")),
      );
      receiptsConfirmed += statuses.filter((st) => st === 200).length;
    }
    this.totalReceiptsConfirmed += receiptsConfirmed;

    // 2. Plan deterministic multi-turn actor actions in sorted outbound order, then execute
    //    distinct phones concurrently (preserving strict per-phone message ordering).
    interface PlannedAction {
      readonly st: ActorConversationState;
      readonly kind: OutboundIntentKind;
      readonly inboundText: string;
      readonly isStop: boolean;
      readonly replyText: string | null;
      readonly llmIntent: string | null;
      readonly allowLlm: boolean;
      readonly uploadSlopPhoto: boolean;
    }

    const actionsByPhone = new Map<string, PlannedAction[]>();
    let plannedReplyCount = 0;
    const slopPhotoScheduled = new Set<string>();

    for (const msg of allOutbound) {
      if (plannedReplyCount >= maxReplies) break;
      const st = this.byPhone.get(msg.chatId) ?? this.byPhone.get(msg.to);
      if (!st || st.optedOut) continue;

      const actor = st.actor;
      if (isMinor(actor.ageAtStart) && st.app !== "friends" && st.app !== "ntwrk") continue;

      st.history.push({ from: "network", text: msg.text, at: this.clock.now() });
      if (st.history.length > 24) st.history.shift();
      st.proactiveReceived += 1;

      const { kind, slopReason } = classifyOutboundSms(msg.text, st.app);

      // Genuine mid-flow STOP opt-out for armed adult actor (never minors, never during onboarding welcome).
      if (
        this.armedStopActorId === actor.id &&
        !isMinor(actor.ageAtStart) &&
        (kind === "probe_yes_no" || kind === "probe_with_times" || kind === "info" || kind === "weekly_checkin")
      ) {
        this.armedStopActorId = null;
        st.optedOut = true;
        plannedReplyCount += 1;
        const list = actionsByPhone.get(st.phone) ?? [];
        list.push({
          st,
          kind,
          inboundText: msg.text,
          isStop: true,
          replyText: "STOP",
          llmIntent: null,
          allowLlm: false,
          uploadSlopPhoto: false,
        });
        actionsByPhone.set(st.phone, list);
        continue;
      }

      const turnRng = this.rng.fork("turn", actor.id, st.turnsSent + (actionsByPhone.get(st.phone)?.length ?? 0), kind);
      let replyText: string | null = null;
      let llmIntent: string | null = null;
      let allowLlm = false;

      switch (kind) {
        case "slop_onboarding": {
          replyText = this.answerSlopQuestion(actor, slopReason ?? "slop_orientation");
          if (slopReason === SLOP_READBACK) {
            st.slopReadbackConfirmed = true;
            st.onboarded = true;
          }
          break;
        }
        case "onboarding_age": {
          const y = Math.floor(actor.birthKey / 10_000);
          const m = Math.floor((actor.birthKey % 10_000) / 100);
          const d = actor.birthKey % 100;
          replyText = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
          break;
        }
        case "onboarding_welcome": {
          if (st.app === "slop") {
            const seeks = (actor.datingSeeks ?? [actor.gender === "woman" ? "man" : "woman"])
              .map((g) => PLURAL_GENDER[g])
              .join(" and ");
            const [lo, hi] = actor.datingAgeRange ?? [24, 38];
            const zip = actor.datingZip ?? "11211";
            replyText = `I'm a ${actor.gender} looking for ${seeks}, aged ${lo}-${hi}, within 10 miles of ${zip}. Into ${actor.interests.slice(0, 3).join(", ")} and coffee or a walk, free Thursday evenings and Saturday afternoons, something long-term and no smokers.`;
          } else if (st.app === "peon") {
            replyText = `Looking to connect with builders and startup people around ${actor.neighborhood} in ${actor.work?.skills.slice(0, 2).join(" and ") ?? "typescript and product"}.`;
            llmIntent = "onboarding_welcome";
            allowLlm = true;
          } else {
            replyText = `I'm into ${actor.interests.slice(0, 3).join(", ")} around ${actor.neighborhood} and would love to meet people for coffee or climbing.`;
            llmIntent = "onboarding_welcome";
            allowLlm = true;
          }
          break;
        }
        case "onboarding_availability": {
          replyText = `Usually free Thursday evenings and Saturday afternoons, mostly around ${actor.neighborhood}.`;
          break;
        }
        case "onboarding_area": {
          replyText = `Mostly around ${actor.neighborhood}.`;
          break;
        }
        case "onboarding_format": {
          replyText = "One-on-one or small groups both work great for me.";
          st.onboarded = true;
          break;
        }
        case "onboarding_want": {
          replyText =
            st.app === "peon"
              ? `Looking for a ${actor.cofounderSeeking ?? "product"} cofounder or engineering peers in ${actor.city}.`
              : `Would love to meet someone near ${actor.neighborhood} for ${actor.interests[0] ?? "coffee"} this week.`;
          st.onboarded = true;
          break;
        }
        case "peon_cofounder_intake": {
          const myRole = actor.cofounderRole ?? "technical";
          const wantRole = actor.cofounderSeeking ?? (myRole === "technical" ? "product" : "technical");
          replyText = `I'm ${myRole}, looking for a ${wantRole} cofounder, full-time commitment, prototype stage, remote ok.`;
          st.peonProfileSent = true;
          st.onboarded = true;
          break;
        }
        case "peon_posting_confirm": {
          replyText = "yes";
          st.peonProfileSent = true;
          break;
        }
        case "peon_search_confirm": {
          const match = /CONFIRM PEON JOB SEARCH search_[a-p]{16}/i.exec(msg.text);
          replyText = match ? match[0] : "yes";
          st.peonProfileSent = true;
          st.onboarded = true;
          break;
        }
        case "peon_bounce_check": {
          replyText = "Yes, the intro email came through cleanly and we connected!";
          break;
        }
        case "probe_with_times":
        case "probe_yes_no": {
          st.probesAnswered += 1;
          const reaction = decideProposalResponse(actor, this.laneFor(st.app), this.clock, turnRng);
          // Spotlight / reliable early members accept smoothly; higher-skepticism non-spotlight actors
          // exercise realistic counters & declines so the sim captures non-100% acceptance honestly.
          const isReliableAnchor = this.spotlightActorIds.has(actor.id) || actor.flakiness < 0.14;
          if (!isReliableAnchor && reaction.decision === "decline" && st.probesAccepted > 0) {
            st.probesDeclined += 1;
            replyText = reaction.replyText || "Going to pass on this one, thanks!";
          } else if (
            kind === "probe_with_times" &&
            !this.counterUsedForApp.has(st.app) &&
            !isReliableAnchor &&
            turnRng.bool(0.25)
          ) {
            this.counterUsedForApp.add(st.app);
            st.probesCountered += 1;
            replyText = "Could we do the second time instead? Saturday afternoon works best for me.";
          } else {
            st.probesAccepted += 1;
            replyText =
              kind === "probe_with_times"
                ? "Yes, the first time works for me!"
                : "Yes, I'm in! Count me in.";
          }
          break;
        }
        case "probe_clarify":
          replyText = "Yes, definitely!";
          break;
        case "probe_time_clarify":
          replyText = "The first time works great for me.";
          break;
        case "confirm_before_commit":
          replyText = "YES";
          break;
        case "booked_reveal": {
          st.bookedCount += 1;
          st.lastBookedText = msg.text;
          break;
        }
        case "venue_swap":
        case "reschedule_offer": {
          replyText = "Yes, that works great for me!";
          break;
        }
        case "day_of_checkin": {
          st.checkedInCount += 1;
          const late = turnRng.bool(actor.lateArrivalBias * 0.5);
          const base = late
            ? "Yes, still on my way — running about 5 minutes late, see you soon!"
            : "Yes, still good — heading over shortly!";
          replyText = base;
          llmIntent = "day_of_checkin";
          allowLlm = true;
          break;
        }
        case "reminder": {
          if (st.checkedInCount === 0 && turnRng.bool(0.5)) {
            replyText = "Thanks for the reminder, see you there!";
          }
          break;
        }
        case "feedback_request": {
          st.feedbackSentCount += 1;
          const base =
            st.app === "peon"
              ? "Yes, we had a great conversation about working together — I'd definitely connect with them again!"
              : "It went really well! Great conversation, I'd definitely meet them again.";
          replyText = base;
          llmIntent = "feedback";
          allowLlm = true;
          break;
        }
        case "weekly_checkin": {
          replyText = "Free Thursday evenings and Saturday afternoons this week.";
          break;
        }
        case "relay_received": {
          if (turnRng.bool(0.4)) {
            replyText = "Sounds great, see you there!";
          }
          break;
        }
        default:
          break;
      }

      const uploadSlopPhoto =
        st.app === "slop" &&
        st.slopReadbackConfirmed &&
        !st.slopPhotoUploaded &&
        !slopPhotoScheduled.has(actor.id) &&
        canBeMatched(actor.ageAtStart) &&
        Boolean(this.onSlopPhotoReady);
      if (uploadSlopPhoto) slopPhotoScheduled.add(actor.id);

      if (replyText || uploadSlopPhoto) {
        if (replyText) plannedReplyCount += 1;
        const list = actionsByPhone.get(st.phone) ?? [];
        list.push({
          st,
          kind,
          inboundText: msg.text,
          isStop: false,
          replyText,
          llmIntent,
          allowLlm,
          uploadSlopPhoto,
        });
        actionsByPhone.set(st.phone, list);
      }
    }

    // Group actor chains by app so the 4 apps run concurrently (<=4 in-flight requests) while
    // keeping same-app actors sequential so NetworkService never hits `the state lock is busy`.
    const chainsByApp = new Map<AppId, PlannedAction[][]>();
    for (const chain of actionsByPhone.values()) {
      const app = chain[0]!.st.app;
      const list = chainsByApp.get(app) ?? [];
      list.push(chain);
      chainsByApp.set(app, list);
    }

    await Promise.all(
      [...chainsByApp.values()].map(async (appChains) => {
        for (const chain of appChains) {
          for (const action of chain) {
            const { st } = action;
            if (action.isStop) {
              if (await this.sendActorText(st, "STOP", { advanceClock: false })) {
                repliesSent += 1;
                stopOptOuts += 1;
                this.totalStopOptOuts += 1;
                await this.onStopOptOut?.(st.actor, st);
              }
              break;
            }
            if (action.replyText) {
              const beforeLlm = st.llmVoicedTurns;
              const finalReply = await this.maybeVoiceWithLlm(
                st,
                action.llmIntent ?? action.kind,
                action.replyText,
                action.inboundText,
                action.allowLlm,
              );
              if (st.llmVoicedTurns > beforeLlm) llmVoicedTurns += 1;

              if (await this.sendActorText(st, finalReply, { advanceClock: false })) {
                repliesSent += 1;
                if (action.kind === "feedback_request") {
                  feedbackSubmitted += 1;
                  this.totalFeedbackSubmitted += 1;
                }
              }
            }
            if (action.uploadSlopPhoto && !st.slopPhotoUploaded && this.onSlopPhotoReady) {
              const uploaded = await this.onSlopPhotoReady(st.actor, st);
              if (uploaded) {
                st.slopPhotoUploaded = true;
                slopPhotosUploaded += 1;
                this.totalSlopPhotosUploaded += 1;
              }
            }
          }
        }
      }),
    );
    if (actionsByPhone.size > 0) this.clock.advance(2 * MINUTE);

    return {
      outboundDelivered,
      receiptsConfirmed,
      repliesSent,
      llmVoicedTurns,
      slopPhotosUploaded,
      feedbackSubmitted,
      stopOptOuts,
      canaryLeaks,
    };
  }

  /**
   * Drives active adult members across all 4 apps to send realistic initiatives
   * (onboarding completion / cofounder profiles / job posts / friend & ntwrk requests)
   * through real signed Blooio inbound webhooks.
   */
  async sendActiveInitiatives(opts: { maxPerApp?: number } = {}): Promise<{ sent: number; photosUploaded: number }> {
    const maxPerApp = opts.maxPerApp ?? 6;
    let sent = 0;
    let photosUploaded = 0;

    interface InitiativeTask {
      readonly st: ActorConversationState;
      readonly text: string;
      readonly uploadSlopPhoto: boolean;
    }
    const tasks: InitiativeTask[] = [];

    for (const app of ["friends", "ntwrk", "slop", "peon"] as const) {
      const candidates = this.listActors(app)
        .filter((st) => !st.optedOut && canBeMatched(st.actor.ageAtStart) && !st.initiativeSent)
        .slice(0, maxPerApp);

      for (const [idx, st] of candidates.entries()) {
        const actor = st.actor;
        let text = "";
        let uploadSlopPhoto = false;
        if (app === "friends") {
          text = `Anyone around ${actor.neighborhood} for climbing or coffee this weekend? I'm free Thursday evening and Saturday afternoon.`;
        } else if (app === "ntwrk") {
          text = `Looking to meet someone near ${actor.neighborhood} for coffee and climbing or startup conversations this week.`;
        } else if (app === "slop") {
          if (!st.slopReadbackConfirmed) {
            const seeks = (actor.datingSeeks ?? [actor.gender === "woman" ? "man" : "woman"])
              .map((g) => PLURAL_GENDER[g])
              .join(" and ");
            const [lo, hi] = actor.datingAgeRange ?? [24, 38];
            const zip = actor.datingZip ?? "11211";
            text = `I'm a ${actor.gender} looking for ${seeks}, aged ${lo}-${hi}, within 10 miles of ${zip}. Looking for something long-term, no smokers, into climbing, coffee and books. Coffee or a walk on Thursday evenings or Saturday afternoons.`;
          } else {
            text = `Open to a coffee date around ${actor.neighborhood} this week.`;
          }
          uploadSlopPhoto = !st.slopPhotoUploaded && Boolean(this.onSlopPhotoReady);
        } else if (app === "peon") {
          if (idx === 0) {
            text = "We're hiring a data analyst, senior level, 3 openings, $120k-$160k, remote. Must have sql level 2";
          } else {
            text = "PEON JOB SEARCH data analyst; level 3; minimum $110,000; mode remote; skills sql=4";
          }
          st.peonProfileSent = true;
        }
        if (text || uploadSlopPhoto) {
          tasks.push({ st, text, uploadSlopPhoto });
        }
      }
    }

    // Run the 4 apps concurrently while keeping same-app actors sequential (zero state-lock contention!).
    const tasksByApp = new Map<AppId, InitiativeTask[]>();
    for (const task of tasks) {
      const list = tasksByApp.get(task.st.app) ?? [];
      list.push(task);
      tasksByApp.set(task.st.app, list);
    }
    await Promise.all(
      [...tasksByApp.values()].map(async (appTasks) => {
        for (const task of appTasks) {
          if (task.uploadSlopPhoto && !task.st.slopPhotoUploaded && this.onSlopPhotoReady) {
            const ok = await this.onSlopPhotoReady(task.st.actor, task.st);
            if (ok) {
              task.st.slopPhotoUploaded = true;
              photosUploaded += 1;
              this.totalSlopPhotosUploaded += 1;
            }
          }
          if (task.text && (await this.sendActorText(task.st, task.text, { advanceClock: false }))) {
            task.st.initiativeSent = true;
            sent += 1;
          }
        }
      }),
    );
    if (tasks.length > 0) this.clock.advance(2 * MINUTE);

    return { sent, photosUploaded };
  }

  /**
   * Has a booked adult member send a realistic relayed message through Blooio so
   * Clef relay screening (`workers_ai`) and real Blooio relay delivery execute.
   */
  async sendBookedRelayMessage(targetApps: readonly AppId[] = ["friends", "ntwrk", "slop"]): Promise<boolean> {
    for (const app of targetApps) {
      const candidate = this.listActors(app).find(
        (st) => !st.optedOut && st.bookedCount > 0 && !st.relaySent && canBeMatched(st.actor.ageAtStart),
      );
      if (!candidate) continue;
      const base = "Tell them I'm excited to meet — I'll be wearing a navy jacket by the front table.";
      const text = await this.maybeVoiceWithLlm(candidate, "relay", base, candidate.lastBookedText ?? "", true);
      const finalText = /^tell /i.test(text) ? text : `Tell them: ${text}`;
      if (await this.sendActorText(candidate, finalText)) {
        candidate.relaySent = true;
        this.totalRelaysSent += 1;
        return true;
      }
    }
    return false;
  }

  /**
   * Has a member report their scheduled meeting's venue as closed so NetworkService
   * performs a live venue re-rank & backup pivot via Postgres/Google Places.
   */
  async sendVenueClosedReport(phone: string): Promise<boolean> {
    const st = this.byPhone.get(phone);
    if (!st || st.optedOut) return false;
    return this.sendActorText(st, "The cafe is closed today.");
  }
}
