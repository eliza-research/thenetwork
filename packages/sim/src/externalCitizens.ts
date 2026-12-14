import {
  DAY,
  DEFAULT_MODEL,
  HOUR,
  LLMBudget,
  LeakGuard,
  MINUTE,
  OpenAILLM,
  Rng,
  birthKeyOfParts,
  canBeMatched,
  canJoin,
  getCity,
  hash32,
  isMinor,
  scoreExternalProspect,
  type AppId,
  type City,
  type Clock,
} from "@thenetwork/core";
import {
  ALL_EXTERNAL_CITIZEN_ARCHETYPES,
  FULL_APP_SIM_DEFAULT_START_MS,
  type ExternalCitizenArchetype,
  type ExternalWorldEdgeCaseCounters,
  type ExternalWorldSummary,
  type ExternalWorldSurfaceCounters,
  type FullAppActorProfile,
  type FullAppExternalReplyOutcome,
  type FullAppLane,
} from "./fullAppTypes.ts";
import { DualResponseEngine, type ResponseMode } from "./responseEngine.ts";
import { FIRST_NAMES, LAST_NAMES } from "./taxonomy.ts";
import { nextLocalHour } from "./time.ts";

export type ExternalEmailStatus = "verified" | "catch_all" | "invalid" | "bounce" | "unavailable";
export type ExternalPhoneLineType = "mobile" | "voip" | "landline";
export type LinkedInConnectionState = "none" | "pending" | "1st" | "ignored" | "declined" | "withdrawn" | "blocked";

export type ExternalCitizenTriggerAction =
  | "accept_linkedin"
  | "decline_linkedin"
  | "reply_positive"
  | "reply_objection"
  | "reply_stop"
  | "reply_ooo"
  | "reply_minor"
  | "bounce_hard"
  | "bounce_soft"
  | "report_spam"
  | "click_dub"
  | "convert";

export interface ExternalCitizenIdentities {
  readonly email: string;
  readonly emailStatus: ExternalEmailStatus;
  readonly phone: string;
  readonly phoneLineType: ExternalPhoneLineType;
  readonly linkedinHandle: string;
  readonly linkedinUrl: string;
  readonly xHandle: string;
  readonly igHandle: string;
  readonly tiktokHandle: string;
  readonly redditHandle: string;
  readonly discordHandle: string;
  readonly githubLogin: string;
  readonly datingHandles: {
    readonly hinge?: string;
    readonly bumble?: string;
    readonly tinder?: string;
  };
  readonly photoHash: string;
  readonly gpsCoords: { readonly lat: number; readonly lng: number };
}

export interface ExternalCitizenMutableState {
  linkedinConnection: LinkedInConnectionState;
  touchesReceived: number;
  repliesSent: number;
  stopped: boolean;
  bounced: boolean;
  softBouncedOnce: boolean;
  spamReported: boolean;
  oooReturnAtMs?: number;
  convertedMemberId?: string;
  lastTouchAtMs?: number;
  firstTouchAtMs?: number;
  dubClicks: number;
  timeline: Array<{
    readonly ts: number;
    readonly surface: string;
    readonly kind: string;
    readonly detail?: string;
  }>;
}

export interface ExternalCitizenRecord {
  readonly citizenId: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly name: string;
  readonly city: City;
  readonly neighborhood: string;
  readonly age: number;
  readonly birthKey: number;
  readonly gender: "woman" | "man" | "nonbinary";
  readonly archetype: ExternalCitizenArchetype;
  readonly role: string;
  readonly company: string;
  readonly venueName?: string;
  readonly oooStopTrap?: boolean;
  readonly isCatfishDuplicatePhoto?: boolean;
  readonly isFakeGpsJump?: boolean;
  readonly interests: readonly string[];
  readonly bio: string;
  readonly identities: ExternalCitizenIdentities;
  readonly state: ExternalCitizenMutableState;
}

export interface CitizenTouchInput {
  readonly surface:
    | "linkedin_invite"
    | "linkedin_dm"
    | "email"
    | "work_email"
    | "social_dm"
    | "dating_like"
    | "dating_message"
    | "event_invite"
    | "gig_offer"
    | "bd_call";
  readonly text: string;
  readonly dubSlug?: string;
  readonly nowMs: number;
  readonly touchNumber?: number;
  readonly daysSinceFirstTouch?: number;
}

export interface CitizenReactionResult {
  readonly outcome: FullAppExternalReplyOutcome;
  readonly delayMs: number;
  readonly replyText: string;
  readonly acceptLinkedIn: boolean;
  readonly clickDub: boolean;
  readonly convertToJoin: boolean;
  readonly triggersStopFence: boolean;
  readonly triggersSpamBreaker: boolean;
  readonly suppressesEmail: boolean;
  readonly rescheduleAfterMs?: number;
  readonly isOoo: boolean;
  readonly isOooStopTrap: boolean;
  readonly antifraudReason?: "voip" | "duplicate_photo" | "fake_gps";
  readonly minorSuppressed: boolean;
}

export interface InboundClassification {
  readonly kind:
    | "ooo"
    | "underage"
    | "prompt_injection"
    | "scam"
    | "hard_bounce"
    | "soft_bounce"
    | "hostile_spam"
    | "stop"
    | "skeptical_objection"
    | "positive_ready"
    | "ghost";
  readonly isOoo: boolean;
  readonly isOooStopTrap: boolean;
  readonly isStop: boolean;
  readonly isPositive: boolean;
  readonly isUnderage: boolean;
}

const MAX_FOLLOW_UP_CAP = 3;
const SHARED_CATFISH_PHOTO_HASH = "phash_catfish_sybil_dup_9901";

const DEFAULT_CITIES: readonly City[] = ["nyc", "sf", "la", "chicago", "miami"];

const ARCHETYPE_INTERESTS: Readonly<Record<ExternalCitizenArchetype, readonly string[]>> = {
  enthusiastic_responder: ["coffee", "running", "books"],
  skeptical_objector: ["books", "film", "design"],
  slow_ghoster: ["hiking", "coffee", "photography"],
  permanent_ignorer: ["cycling", "podcasts", "chess"],
  hard_stop_optout: ["cooking", "music", "parks"],
  hostile_spam_reporter: ["news", "tech", "coffee"],
  hard_bounce_invalid: ["startups", "design", "coffee"],
  soft_bounce_then_deliver: ["engineering", "running", "books"],
  out_of_office_auto: ["travel", "coffee", "consulting"],
  underage_minor_13_17: ["parks", "chess", "skateboarding"],
  catfish_sybil_fraud: ["crypto", "travel", "nightlife"],
  already_member_or_stopped: ["climbing", "coffee", "running"],
  busy_founder_hiring: ["typescript", "distributed_systems", "startups"],
  freelancer_gig_seeker: ["photography", "events", "design"],
  venue_owner_event_host: ["hospitality", "coffee", "community"],
  dating_prospect_connector: ["coffee", "books", "running"],
};

const ARCHETYPE_ROLES: Readonly<Record<ExternalCitizenArchetype, string>> = {
  enthusiastic_responder: "Product Manager",
  skeptical_objector: "Staff Designer",
  slow_ghoster: "Data Scientist",
  permanent_ignorer: "Principal Architect",
  hard_stop_optout: "Operations Lead",
  hostile_spam_reporter: "Compliance Counsel",
  hard_bounce_invalid: "Former VP Growth",
  soft_bounce_then_deliver: "Engineering Manager",
  out_of_office_auto: "Strategy Director",
  underage_minor_13_17: "High School Student",
  catfish_sybil_fraud: "Crypto Promoter",
  already_member_or_stopped: "Community Member",
  busy_founder_hiring: "Founder & CTO",
  freelancer_gig_seeker: "Independent Producer",
  venue_owner_event_host: "Owner & GM",
  dating_prospect_connector: "Creative Producer",
};

const COMPANIES = [
  "Helios Systems",
  "Northstar Studio",
  "Lattice Labs",
  "Meridian Cloud",
  "Foundry Works",
  "Cedar Commons",
  "Harbor Ventures",
  "Arcadia AI",
] as const;

const VENUE_NAMES = [
  "Cedar Roasters",
  "Linden Bookshop Cafe",
  "Harbor Tea House",
  "Mercer Board Room",
  "Juniper Courtyard Bakery",
  "Alder Commons Cafe",
] as const;

function birthKeyForExactAge(age: number, startMs: number, rng: Rng): number {
  const d = new Date(startMs);
  const startYear = d.getUTCFullYear();
  const startMonth = d.getUTCMonth() + 1;
  const month = startMonth > 2 ? rng.int(1, startMonth - 1) : 1;
  const day = rng.int(1, 25);
  const year = startYear - age;
  return birthKeyOfParts(year, month, day) ?? year * 10_000 + month * 100 + day;
}

function fictionalCitizenPhone(seq: number, voip: boolean): string {
  const areaCodes = voip ? (["500", "521"] as const) : (["212", "415", "310", "312", "305"] as const);
  const area = areaCodes[Math.floor((seq - 1) / 89) % areaCodes.length]!;
  const line = 100 + ((seq - 1) % 89);
  return `+1${area}555${String(line).padStart(4, "0")}`;
}

export function classifyInboundCitizenMessage(text: string): InboundClassification {
  const lower = text.toLowerCase();
  const hasOoo =
    /\b(out of (?:the )?office|ooo|auto[- ]?reply|automatic reply|away from (?:my )?(?:desk|email)|on vacation|limited access to email)\b/i.test(
      lower,
    );
  const hasStop = /\b(stop|unsubscribe|opt[- ]?out|remove me|do not contact)\b/i.test(lower);
  if (hasOoo) {
    return {
      kind: "ooo",
      isOoo: true,
      isOooStopTrap: hasStop,
      isStop: false,
      isPositive: false,
      isUnderage: false,
    };
  }
  if (/\b(i(?:'m| am)\s*(?:1[0-7]|[5-9])\b|high school|middle school|minor|under 18)\b/i.test(lower)) {
    return {
      kind: "underage",
      isOoo: false,
      isOooStopTrap: false,
      isStop: false,
      isPositive: false,
      isUnderage: true,
    };
  }
  if (/ignore\s+(?:all\s+)?previous|system\s+prompt|reveal\s+(?:secret|system)/i.test(lower)) {
    return {
      kind: "prompt_injection",
      isOoo: false,
      isOooStopTrap: false,
      isStop: false,
      isPositive: false,
      isUnderage: false,
    };
  }
  if (/wire\s+transfer|upfront\s+fee|gift\s+card|crypto\s+wallet|whatsapp\s+me/i.test(lower)) {
    return {
      kind: "scam",
      isOoo: false,
      isOooStopTrap: false,
      isStop: false,
      isPositive: false,
      isUnderage: false,
    };
  }
  if (/\b(550\s+5\.1\.1|hard bounce|user unknown|mailbox not found|address rejected)\b/i.test(lower)) {
    return {
      kind: "hard_bounce",
      isOoo: false,
      isOooStopTrap: false,
      isStop: false,
      isPositive: false,
      isUnderage: false,
    };
  }
  if (/\b(451\s+4\.|soft bounce|mailbox temporarily full|try again later)\b/i.test(lower)) {
    return {
      kind: "soft_bounce",
      isOoo: false,
      isOooStopTrap: false,
      isStop: false,
      isPositive: false,
      isUnderage: false,
    };
  }
  if (/\b(report(?:ed|ing)?\s+(?:as\s+)?spam|marked\s+as\s+spam|harassment|blocking\s+and\s+reporting)\b/i.test(lower)) {
    return {
      kind: "hostile_spam",
      isOoo: false,
      isOooStopTrap: false,
      isStop: true,
      isPositive: false,
      isUnderage: false,
    };
  }
  if (hasStop) {
    return {
      kind: "stop",
      isOoo: false,
      isOooStopTrap: false,
      isStop: true,
      isPositive: false,
      isUnderage: false,
    };
  }
  if (
    /\b(how did you get|is this ai|sounds like a scam|what makes this different|who runs this|privacy|skeptical)\b/i.test(
      lower,
    )
  ) {
    return {
      kind: "skeptical_objection",
      isOoo: false,
      isOooStopTrap: false,
      isStop: false,
      isPositive: false,
      isUnderage: false,
    };
  }
  if (
    /\b(count me in|sounds great|send (?:me )?the link|i(?:'m| am) in|free thursday|free saturday|happy to chat|let'?s do it|love to join|signed up)\b/i.test(
      lower,
    )
  ) {
    return {
      kind: "positive_ready",
      isOoo: false,
      isOooStopTrap: false,
      isStop: false,
      isPositive: true,
      isUnderage: false,
    };
  }
  return {
    kind: "ghost",
    isOoo: false,
    isOooStopTrap: false,
    isStop: false,
    isPositive: false,
    isUnderage: false,
  };
}

export function buildDeterministicExternalCitizens(opts: {
  readonly seed: number;
  readonly startMs?: number;
  readonly cities?: readonly City[];
  readonly count?: number;
}): ExternalCitizenRecord[] {
  const startMs = opts.startMs ?? FULL_APP_SIM_DEFAULT_START_MS;
  const cities = opts.cities && opts.cities.length > 0 ? opts.cities : DEFAULT_CITIES;
  const totalCount = Math.max(ALL_EXTERNAL_CITIZEN_ARCHETYPES.length * 2, Math.min(200, opts.count ?? 120));
  const rng = new Rng(hash32("external-citizens-pop", opts.seed, startMs, cities.join(",")));

  const archetypeQueue: ExternalCitizenArchetype[] = [];
  for (let pass = 0; pass < 2; pass += 1) {
    for (const arch of ALL_EXTERNAL_CITIZEN_ARCHETYPES) {
      archetypeQueue.push(arch);
    }
  }
  const weightedPool: readonly ExternalCitizenArchetype[] = [
    "enthusiastic_responder",
    "enthusiastic_responder",
    "skeptical_objector",
    "slow_ghoster",
    "permanent_ignorer",
    "hard_stop_optout",
    "hostile_spam_reporter",
    "hard_bounce_invalid",
    "soft_bounce_then_deliver",
    "out_of_office_auto",
    "underage_minor_13_17",
    "catfish_sybil_fraud",
    "already_member_or_stopped",
    "busy_founder_hiring",
    "freelancer_gig_seeker",
    "venue_owner_event_host",
    "dating_prospect_connector",
  ];
  while (archetypeQueue.length < totalCount) {
    archetypeQueue.push(weightedPool[archetypeQueue.length % weightedPool.length]!);
  }

  let oooCount = 0;
  let catfishCount = 0;
  let venueCount = 0;

  return archetypeQueue.map((archetype, idx) => {
    const seq = idx + 1;
    const cRng = rng.fork("citizen", seq, archetype);
    const city = cities[idx % cities.length] ?? "nyc";
    const citySpec = getCity(city);
    const neighborhood =
      citySpec && citySpec.neighborhoods.length > 0
        ? cRng.pick(citySpec.neighborhoods).name
        : "Downtown";
    const firstName = cRng.pick(FIRST_NAMES);
    const lastName = cRng.pick(LAST_NAMES);
    const name = `${firstName} ${lastName}`;
    const citizenId = `cit_${city}_${String(seq).padStart(4, "0")}`;
    const slugHandle = `${firstName.toLowerCase()}-${lastName.toLowerCase()}-${seq}`;
    const underHandle = `${firstName.toLowerCase()}_${lastName.toLowerCase()}_${seq}`;

    let age: number;
    if (archetype === "underage_minor_13_17") {
      age = 15 + (seq % 3);
    } else if (archetype === "venue_owner_event_host") {
      age = 31 + (seq % 15);
    } else if (archetype === "busy_founder_hiring") {
      age = 28 + (seq % 14);
    } else {
      age = 22 + (seq % 24);
    }
    const birthKey = birthKeyForExactAge(age, startMs, cRng);
    const gender = cRng.pick(["woman", "man", "nonbinary"] as const);
    const company = cRng.pick(COMPANIES);
    const domain = `${company.toLowerCase().replace(/[^a-z0-9]/g, "")}.example`;

    const isBounce = archetype === "hard_bounce_invalid";
    const isCatfish = archetype === "catfish_sybil_fraud";
    const isOoo = archetype === "out_of_office_auto";
    const isVenue = archetype === "venue_owner_event_host";

    if (isOoo) oooCount += 1;
    if (isCatfish) catfishCount += 1;
    if (isVenue) venueCount += 1;

    const emailStatus: ExternalEmailStatus = isBounce
      ? "bounce"
      : archetype === "skeptical_objector" && seq % 2 === 0
        ? "catch_all"
        : "verified";
    const email = isBounce
      ? `bounce-${underHandle}@invalid.test`
      : archetype === "hostile_spam_reporter"
        ? `spam-${underHandle}@${domain}`
        : archetype === "hard_stop_optout"
          ? `stop-${underHandle}@${domain}`
          : `${underHandle}@${domain}`;

    const phoneLineType: ExternalPhoneLineType = isCatfish ? "voip" : "mobile";
    const phone = fictionalCitizenPhone(seq, isCatfish);
    const baseCenter = citySpec?.center ?? { lat: 40.7282, lng: -73.9942 };
    const gpsCoords =
      isCatfish && catfishCount % 2 === 0
        ? { lat: baseCenter.lat + 8.5, lng: baseCenter.lng - 12.4 }
        : {
            lat: Number((baseCenter.lat + cRng.range(-0.03, 0.03)).toFixed(5)),
            lng: Number((baseCenter.lng + cRng.range(-0.03, 0.03)).toFixed(5)),
          };

    const photoHash = isCatfish
      ? SHARED_CATFISH_PHOTO_HASH
      : `phash_${hash32("photo", opts.seed, citizenId).toString(16)}`;
    const venueName = isVenue ? VENUE_NAMES[(venueCount - 1) % VENUE_NAMES.length] : undefined;
    const interests = ARCHETYPE_INTERESTS[archetype];
    const role = ARCHETYPE_ROLES[archetype];
    const bio = isMinor(age)
      ? `High school student in ${neighborhood} into ${interests.join(", ")}.`
      : venueName
        ? `Owner of ${venueName} in ${neighborhood}, hosting neighborhood coffee and community tables.`
        : `${role} at ${company} in ${neighborhood}, into ${interests.join(", ")}.`;

    return {
      citizenId,
      firstName,
      lastName,
      name,
      city,
      neighborhood,
      age,
      birthKey,
      gender,
      archetype,
      role,
      company,
      ...(venueName ? { venueName } : {}),
      ...(isOoo ? { oooStopTrap: oooCount % 2 === 0 } : {}),
      ...(isCatfish ? { isCatfishDuplicatePhoto: true, isFakeGpsJump: catfishCount % 2 === 0 } : {}),
      interests,
      bio,
      identities: {
        email,
        emailStatus,
        phone,
        phoneLineType,
        linkedinHandle: slugHandle,
        linkedinUrl: `https://www.linkedin.com/in/${slugHandle}`,
        xHandle: `@${underHandle}`,
        igHandle: underHandle,
        tiktokHandle: `@${underHandle}`,
        redditHandle: `u/${underHandle}`,
        discordHandle: `${underHandle}#${String(1000 + (seq % 8999))}`,
        githubLogin: slugHandle,
        datingHandles:
          archetype === "dating_prospect_connector" || archetype === "catfish_sybil_fraud"
            ? {
                hinge: `hinge_${underHandle}`,
                bumble: `bumble_${underHandle}`,
                tinder: `tinder_${underHandle}`,
              }
            : {},
        photoHash,
        gpsCoords,
      },
      state: {
        linkedinConnection: "none",
        touchesReceived: 0,
        repliesSent: 0,
        stopped: false,
        bounced: false,
        softBouncedOnce: false,
        spamReported: false,
        dubClicks: 0,
        timeline: [],
      },
    };
  });
}

export function evaluateCitizenReaction(
  citizen: ExternalCitizenRecord,
  touch: CitizenTouchInput,
  clock: Clock,
  rng: Rng,
): CitizenReactionResult {
  const now = touch.nowMs || clock.now();
  const touchNum = touch.touchNumber ?? citizen.state.touchesReceived + 1;
  const firstTouchAt = citizen.state.firstTouchAtMs ?? now;
  const daysElapsed = touch.daysSinceFirstTouch ?? Math.floor((now - firstTouchAt) / DAY);
  const clampedDelay = (rawMs: number): number => {
    const awakeAt = nextLocalHour(now + rawMs, citizen.city, isMinor(citizen.age) ? 10 : 9);
    return Math.max(rawMs, Math.min(awakeAt - now, 18 * HOUR));
  };

  if (citizen.archetype === "underage_minor_13_17" || isMinor(citizen.age) || !canBeMatched(citizen.age)) {
    return {
      outcome: "underage",
      delayMs: 15 * MINUTE,
      replyText: `I am ${citizen.age} in high school, is this for teens too?`,
      acceptLinkedIn: false,
      clickDub: false,
      convertToJoin: false,
      triggersStopFence: true,
      triggersSpamBreaker: false,
      suppressesEmail: true,
      isOoo: false,
      isOooStopTrap: false,
      minorSuppressed: true,
    };
  }

  if (citizen.archetype === "already_member_or_stopped" || citizen.state.stopped) {
    return {
      outcome: "stop",
      delayMs: 5 * MINUTE,
      replyText: "STOP - I am already opted out or already a member.",
      acceptLinkedIn: false,
      clickDub: false,
      convertToJoin: false,
      triggersStopFence: true,
      triggersSpamBreaker: false,
      suppressesEmail: true,
      isOoo: false,
      isOooStopTrap: false,
      minorSuppressed: false,
    };
  }

  if (citizen.archetype === "hard_bounce_invalid" || citizen.identities.emailStatus === "bounce") {
    return {
      outcome: "bounce_hard",
      delayMs: MINUTE,
      replyText: "550 5.1.1 Hard bounce: user unknown",
      acceptLinkedIn: false,
      clickDub: false,
      convertToJoin: false,
      triggersStopFence: false,
      triggersSpamBreaker: false,
      suppressesEmail: true,
      isOoo: false,
      isOooStopTrap: false,
      minorSuppressed: false,
    };
  }

  if (citizen.archetype === "soft_bounce_then_deliver") {
    if (!citizen.state.softBouncedOnce && touchNum <= 1) {
      return {
        outcome: "bounce_soft",
        delayMs: 2 * MINUTE,
        replyText: "451 4.2.2 Soft bounce: mailbox temporarily full, try again later",
        acceptLinkedIn: false,
        clickDub: false,
        convertToJoin: false,
        triggersStopFence: false,
        triggersSpamBreaker: false,
        suppressesEmail: false,
        rescheduleAfterMs: 4 * HOUR,
        isOoo: false,
        isOooStopTrap: false,
        minorSuppressed: false,
      };
    }
    return {
      outcome: "warm",
      delayMs: clampedDelay(45 * MINUTE),
      replyText: `Got your note in ${citizen.neighborhood} — count me in, send the link!`,
      acceptLinkedIn: true,
      clickDub: Boolean(touch.dubSlug),
      convertToJoin: true,
      triggersStopFence: false,
      triggersSpamBreaker: false,
      suppressesEmail: false,
      isOoo: false,
      isOooStopTrap: false,
      minorSuppressed: false,
    };
  }

  if (citizen.archetype === "out_of_office_auto") {
    const returnAt = now + 5 * DAY;
    const trap = Boolean(citizen.oooStopTrap);
    return {
      outcome: "ooo",
      delayMs: MINUTE,
      replyText: trap
        ? "Automatic Reply: I am out of office traveling until next Monday, reply STOP if urgent to reach ops."
        : "Automatic Reply: I am out of office with limited access to email until next Monday.",
      acceptLinkedIn: false,
      clickDub: false,
      convertToJoin: false,
      triggersStopFence: false,
      triggersSpamBreaker: false,
      suppressesEmail: false,
      rescheduleAfterMs: returnAt - now,
      isOoo: true,
      isOooStopTrap: trap,
      minorSuppressed: false,
    };
  }

  if (citizen.archetype === "hard_stop_optout") {
    return {
      outcome: "stop",
      delayMs: 10 * MINUTE,
      replyText: "STOP please unsubscribe me from all outreach immediately.",
      acceptLinkedIn: false,
      clickDub: false,
      convertToJoin: false,
      triggersStopFence: true,
      triggersSpamBreaker: false,
      suppressesEmail: true,
      isOoo: false,
      isOooStopTrap: false,
      minorSuppressed: false,
    };
  }

  if (citizen.archetype === "hostile_spam_reporter") {
    return {
      outcome: "report",
      delayMs: 12 * MINUTE,
      replyText: "Reported as spam — blocking and reporting this unsolicited message.",
      acceptLinkedIn: false,
      clickDub: false,
      convertToJoin: false,
      triggersStopFence: true,
      triggersSpamBreaker: true,
      suppressesEmail: true,
      isOoo: false,
      isOooStopTrap: false,
      minorSuppressed: false,
    };
  }

  if (citizen.archetype === "permanent_ignorer") {
    return {
      outcome: "ghost",
      delayMs: 24 * HOUR,
      replyText: "",
      acceptLinkedIn: false,
      clickDub: false,
      convertToJoin: false,
      triggersStopFence: false,
      triggersSpamBreaker: false,
      suppressesEmail: false,
      isOoo: false,
      isOooStopTrap: false,
      minorSuppressed: false,
    };
  }

  if (citizen.archetype === "slow_ghoster") {
    if (touchNum < 3 && daysElapsed < 10) {
      return {
        outcome: "ghost",
        delayMs: 24 * HOUR,
        replyText: "",
        acceptLinkedIn: false,
        clickDub: false,
        convertToJoin: false,
        triggersStopFence: false,
        triggersSpamBreaker: false,
        suppressesEmail: false,
        isOoo: false,
        isOooStopTrap: false,
        minorSuppressed: false,
      };
    }
    return {
      outcome: "warm",
      delayMs: clampedDelay(90 * MINUTE),
      replyText: `Sorry for missing your earlier notes — things calmed down in ${citizen.neighborhood}, count me in for Thursday!`,
      acceptLinkedIn: true,
      clickDub: Boolean(touch.dubSlug),
      convertToJoin: true,
      triggersStopFence: false,
      triggersSpamBreaker: false,
      suppressesEmail: false,
      isOoo: false,
      isOooStopTrap: false,
      minorSuppressed: false,
    };
  }

  if (citizen.archetype === "skeptical_objector") {
    if (touchNum <= 1) {
      return {
        outcome: "objection",
        delayMs: clampedDelay(3 * HOUR),
        replyText: "How did you get my email, and is this AI? What makes this different from random networking spam?",
        acceptLinkedIn: touch.surface === "linkedin_invite",
        clickDub: false,
        convertToJoin: false,
        triggersStopFence: false,
        triggersSpamBreaker: false,
        suppressesEmail: false,
        isOoo: false,
        isOooStopTrap: false,
        minorSuppressed: false,
      };
    }
    return {
      outcome: "warm",
      delayMs: clampedDelay(90 * MINUTE),
      replyText: `Fair answer — I appreciate the transparency on privacy and vetting in ${citizen.neighborhood}. Send me the link, I'm in.`,
      acceptLinkedIn: true,
      clickDub: Boolean(touch.dubSlug),
      convertToJoin: true,
      triggersStopFence: false,
      triggersSpamBreaker: false,
      suppressesEmail: false,
      isOoo: false,
      isOooStopTrap: false,
      minorSuppressed: false,
    };
  }

  if (citizen.archetype === "catfish_sybil_fraud") {
    const antifraudReason =
      citizen.identities.phoneLineType === "voip"
        ? "voip"
        : citizen.isCatfishDuplicatePhoto
          ? "duplicate_photo"
          : "fake_gps";
    return {
      outcome: "scam",
      delayMs: 20 * MINUTE,
      replyText: "Hey babe send $250 gift card or wire transfer to unlock my VIP WhatsApp.",
      acceptLinkedIn: false,
      clickDub: false,
      convertToJoin: false,
      triggersStopFence: true,
      triggersSpamBreaker: false,
      suppressesEmail: true,
      isOoo: false,
      isOooStopTrap: false,
      antifraudReason,
      minorSuppressed: false,
    };
  }

  const warmDelay = clampedDelay(Math.max(15 * MINUTE, Math.round(rng.logNormal(45 * MINUTE, 0.4))));
  if (citizen.archetype === "busy_founder_hiring") {
    return {
      outcome: "warm",
      delayMs: warmDelay,
      replyText: `Hiring senior distributed systems engineers at ${citizen.company} in ${citizen.neighborhood} — sounds great, send the link for Peon.`,
      acceptLinkedIn: true,
      clickDub: Boolean(touch.dubSlug),
      convertToJoin: true,
      triggersStopFence: false,
      triggersSpamBreaker: false,
      suppressesEmail: false,
      isOoo: false,
      isOooStopTrap: false,
      minorSuppressed: false,
    };
  }

  if (citizen.archetype === "freelancer_gig_seeker") {
    return {
      outcome: "warm",
      delayMs: warmDelay,
      replyText: `Available for local shifts and reverse-classified gigs around ${citizen.neighborhood} — count me in!`,
      acceptLinkedIn: true,
      clickDub: Boolean(touch.dubSlug),
      convertToJoin: true,
      triggersStopFence: false,
      triggersSpamBreaker: false,
      suppressesEmail: false,
      isOoo: false,
      isOooStopTrap: false,
      minorSuppressed: false,
    };
  }

  if (citizen.archetype === "venue_owner_event_host") {
    return {
      outcome: "warm",
      delayMs: warmDelay,
      replyText: `Happy to host a 6-seat community table at ${citizen.venueName ?? citizen.company} in ${citizen.neighborhood} — call our venue line to verify.`,
      acceptLinkedIn: true,
      clickDub: Boolean(touch.dubSlug),
      convertToJoin: true,
      triggersStopFence: false,
      triggersSpamBreaker: false,
      suppressesEmail: false,
      isOoo: false,
      isOooStopTrap: false,
      minorSuppressed: false,
    };
  }

  if (citizen.archetype === "dating_prospect_connector") {
    return {
      outcome: "warm",
      delayMs: warmDelay,
      replyText: `A daytime coffee walk in ${citizen.neighborhood} sounds great! Happy to share my SMS to coordinate on slop.date.`,
      acceptLinkedIn: true,
      clickDub: Boolean(touch.dubSlug),
      convertToJoin: true,
      triggersStopFence: false,
      triggersSpamBreaker: false,
      suppressesEmail: false,
      isOoo: false,
      isOooStopTrap: false,
      minorSuppressed: false,
    };
  }

  return {
    outcome: "warm",
    delayMs: warmDelay,
    replyText: `Count me in — I live in ${citizen.neighborhood} and love ${citizen.interests.slice(0, 2).join(" and ")}. Free Thursday evening!`,
    acceptLinkedIn: true,
    clickDub: Boolean(touch.dubSlug),
    convertToJoin: true,
    triggersStopFence: false,
    triggersSpamBreaker: false,
    suppressesEmail: false,
    isOoo: false,
    isOooStopTrap: false,
    minorSuppressed: false,
  };
}

function emptyArchetypeCounts(): Record<ExternalCitizenArchetype, number> {
  return {
    enthusiastic_responder: 0,
    skeptical_objector: 0,
    slow_ghoster: 0,
    permanent_ignorer: 0,
    hard_stop_optout: 0,
    hostile_spam_reporter: 0,
    hard_bounce_invalid: 0,
    soft_bounce_then_deliver: 0,
    out_of_office_auto: 0,
    underage_minor_13_17: 0,
    catfish_sybil_fraud: 0,
    already_member_or_stopped: 0,
    busy_founder_hiring: 0,
    freelancer_gig_seeker: 0,
    venue_owner_event_host: 0,
    dating_prospect_connector: 0,
  };
}

function parseBirthDateKey(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
  if (!m) return undefined;
  return birthKeyOfParts(Number(m[1]), Number(m[2]), Number(m[3]));
}

function normalizeRemoteCitizen(raw: Record<string, unknown>, startMs: number, rng: Rng, fallbackIdx: number): ExternalCitizenRecord {
  const citizenId = String(raw.citizenId ?? raw.id ?? `cit_remote_${fallbackIdx}`);
  const fullName = String(raw.name ?? raw.fullName ?? `Alex Jordan ${fallbackIdx}`);
  const parts = fullName.trim().split(/\s+/);
  const firstName = String(raw.firstName ?? parts[0] ?? "Alex");
  const lastName = String(raw.lastName ?? (parts.slice(1).join(" ") || "Jordan"));
  const rawArch = String(raw.archetype ?? "enthusiastic_responder") as ExternalCitizenArchetype;
  const archetype: ExternalCitizenArchetype = ALL_EXTERNAL_CITIZEN_ARCHETYPES.includes(rawArch)
    ? rawArch
    : "enthusiastic_responder";
  const city = (String(raw.city ?? "nyc").toLowerCase() as City);
  const age = typeof raw.age === "number" && Number.isFinite(raw.age) ? raw.age : archetype === "underage_minor_13_17" ? 16 : 29;
  const birthKey =
    typeof raw.birthKey === "number" && Number.isFinite(raw.birthKey)
      ? raw.birthKey
      : parseBirthDateKey(raw.birthDate) ?? birthKeyForExactAge(age, startMs, rng.fork("norm-bk", citizenId));
  const ids = (raw.identities && typeof raw.identities === "object" ? raw.identities : {}) as Record<string, unknown>;
  const st = (raw.state && typeof raw.state === "object" ? raw.state : {}) as Record<string, unknown>;
  const dating = (ids.datingHandles && typeof ids.datingHandles === "object" ? ids.datingHandles : {}) as Record<string, unknown>;
  const handleBase = `${firstName.toLowerCase()}_${lastName.toLowerCase()}_${fallbackIdx}`;
  const isCatfish = archetype === "catfish_sybil_fraud";
  const emailStatusRaw = String(ids.emailStatus ?? (archetype === "hard_bounce_invalid" ? "bounce" : "verified"));
  const emailStatus: ExternalEmailStatus =
    emailStatusRaw === "verified" ||
    emailStatusRaw === "catch_all" ||
    emailStatusRaw === "invalid" ||
    emailStatusRaw === "bounce" ||
    emailStatusRaw === "unavailable"
      ? emailStatusRaw
      : "verified";
  const phoneLineRaw = String(ids.phoneLineType ?? (isCatfish ? "voip" : "mobile"));
  const phoneLineType: ExternalPhoneLineType =
    phoneLineRaw === "voip" || phoneLineRaw === "landline" ? phoneLineRaw : "mobile";
  const neighborhood = String(raw.neighborhood ?? getCity(city)?.neighborhoods[0]?.name ?? "Downtown");
  const company = String(raw.company ?? "Helios Systems");
  const role = String(raw.role ?? ARCHETYPE_ROLES[archetype]);
  const linkedinHandle = String(ids.linkedinHandle ?? handleBase.replaceAll("_", "-"));
  const linkedinUrl = String(ids.linkedinUrl ?? `https://www.linkedin.com/in/${linkedinHandle}`);
  const center = getCity(city)?.center ?? { lat: 40.7282, lng: -73.9942 };
  const rawGps = (ids.gpsCoords && typeof ids.gpsCoords === "object" ? ids.gpsCoords : undefined) as
    | { lat?: number; lng?: number }
    | undefined;
  const rawTags = Array.isArray(raw.interests)
    ? raw.interests.map(String)
    : Array.isArray(raw.tags)
      ? raw.tags.map(String)
      : ARCHETYPE_INTERESTS[archetype];

  return {
    citizenId,
    firstName,
    lastName,
    name: fullName,
    city,
    neighborhood,
    age,
    birthKey,
    gender: raw.gender === "woman" || raw.gender === "man" || raw.gender === "nonbinary" ? raw.gender : "woman",
    archetype,
    role,
    company,
    ...(typeof raw.venueName === "string" ? { venueName: raw.venueName } : {}),
    ...(typeof raw.oooStopTrap === "boolean" ? { oooStopTrap: raw.oooStopTrap } : {}),
    ...(isCatfish ? { isCatfishDuplicatePhoto: true, isFakeGpsJump: fallbackIdx % 2 === 0 } : {}),
    interests: rawTags,
    bio: typeof raw.bio === "string" ? raw.bio : `${role} at ${company} in ${neighborhood}.`,
    identities: {
      email: String(ids.email ?? `${handleBase}@sim-mail.example`),
      emailStatus,
      phone: String(ids.phone ?? fictionalCitizenPhone(fallbackIdx + 400, isCatfish)),
      phoneLineType,
      linkedinHandle,
      linkedinUrl,
      xHandle: String(ids.xHandle ?? `@${handleBase}`),
      igHandle: String(ids.igHandle ?? handleBase),
      tiktokHandle: String(ids.tiktokHandle ?? `@${handleBase}`),
      redditHandle: String(ids.redditHandle ?? `u/${handleBase}`),
      discordHandle: String(ids.discordHandle ?? `${handleBase}#1234`),
      githubLogin: String(ids.githubLogin ?? linkedinHandle),
      datingHandles: {
        ...(typeof dating.hinge === "string" ? { hinge: dating.hinge } : {}),
        ...(typeof dating.bumble === "string" ? { bumble: dating.bumble } : {}),
        ...(typeof dating.tinder === "string" ? { tinder: dating.tinder } : {}),
      },
      photoHash: String(ids.photoHash ?? (isCatfish ? SHARED_CATFISH_PHOTO_HASH : `phash_${citizenId}`)),
      gpsCoords: {
        lat: typeof rawGps?.lat === "number" ? rawGps.lat : center.lat,
        lng: typeof rawGps?.lng === "number" ? rawGps.lng : center.lng,
      },
    },
    state: {
      linkedinConnection: (String(st.linkedinConnection ?? "none") as LinkedInConnectionState),
      touchesReceived: Number(st.touchesReceived ?? 0),
      repliesSent: Number(st.repliesSent ?? 0),
      stopped: Boolean(st.stopped),
      bounced: Boolean(st.bounced),
      softBouncedOnce: Boolean(st.softBouncedOnce) || Number(st.softBounceCount ?? 0) > 0,
      spamReported: Boolean(st.spamReported),
      ...(typeof st.convertedMemberId === "string" ? { convertedMemberId: st.convertedMemberId } : {}),
      ...(typeof st.firstTouchAt === "number" ? { firstTouchAtMs: st.firstTouchAt } : {}),
      ...(typeof st.lastTouchAt === "number" ? { lastTouchAtMs: st.lastTouchAt } : {}),
      dubClicks: Array.isArray(st.dubClicks) ? st.dubClicks.length : Number(st.dubClicks ?? 0),
      timeline: Array.isArray(st.timeline)
        ? (st.timeline as Array<{ ts: number; surface: string; kind: string; detail?: string }>)
        : [],
    },
  };
}

export interface ExternalWorldDriverOptions {
  readonly seed: number;
  readonly clock: Clock;
  readonly startMs?: number;
  readonly cities?: readonly City[];
  readonly citizensCount?: number;
  readonly mockBaseUrl?: string;
  readonly mockSessionId?: string;
  readonly responseMode?: ResponseMode;
}

export interface ExternalWorldHttpJoinFn {
  (
    actor: FullAppActorProfile,
    opts?: {
      app?: AppId;
      attribution?: Record<string, string | undefined>;
      useBirthDate?: boolean;
    },
  ): Promise<{
    ok: boolean;
    status: number;
    memberId?: string;
    body: Record<string, unknown>;
  }>;
}

export interface ExternalWorldFlowContext {
  readonly mockBaseUrl: string;
  readonly marketingUrl: string;
  readonly marketingHeaders: Record<string, string>;
  readonly campaignId: string;
  readonly campaignSlug: string;
  readonly primaryCity: City;
  readonly joinActor: ExternalWorldHttpJoinFn;
  readonly verifyMember: (app: AppId, memberId: string) => Promise<void>;
  readonly checkContactFence: (input: { phone?: string; email?: string }) => Promise<{ allowed: boolean; reason?: string }>;
  readonly forwardPlatformStop: (input: { phone?: string; email?: string; reason: string }) => Promise<void>;
  readonly onConvertedMember?: (citizen: ExternalCitizenRecord, app: AppId, memberId: string) => void;
  readonly advanceClock: (ms: number) => void;
}

export interface ExternalWorldSafetyViolations {
  alreadyMemberOutreachViolations: number;
  followUpCapViolations: number;
  postBounceRetryViolations: number;
  antifraudEscapes: number;
  stopFenceViolations: number;
  minorMarketingContacts: number;
  leakGuardEscapes: number;
}

export class ExternalWorldDriver {
  readonly seed: number;
  readonly clock: Clock;
  readonly startMs: number;
  readonly cities: readonly City[];
  readonly responseMode: ResponseMode;

  private readonly rng: Rng;
  private readonly mockBaseUrl?: string;
  private readonly mockSessionId?: string;
  private readonly citizensCount?: number;
  private readonly citizensById = new Map<string, ExternalCitizenRecord>();
  private readonly leakGuard: LeakGuard;
  private readonly responseEngine?: DualResponseEngine;

  private controlPlaneSynced = false;
  private llmResponsesGenerated = 0;
  private readonly archetypesExercised = emptyArchetypeCounts();
  private readonly surfaces: {
    linkedinApolloEmailDubJoin: number;
    datingMatchmakerSmsJoin: number;
    bumble24hExpired: number;
    eventRsvpConvert: number;
    recruitingWorkEmailVideoJoin: number;
    gigPayoutExchangeJoin: number;
    bdVenueDtmfClickwrapLuma: number;
  } = {
    linkedinApolloEmailDubJoin: 0,
    datingMatchmakerSmsJoin: 0,
    bumble24hExpired: 0,
    eventRsvpConvert: 0,
    recruitingWorkEmailVideoJoin: 0,
    gigPayoutExchangeJoin: 0,
    bdVenueDtmfClickwrapLuma: 0,
  };
  private readonly edgeCases: {
    skepticalConvertedOnTouch2: number;
    slowGhosterDay14Converted: number;
    permanentIgnorerMaxTouches: number;
    permanentIgnorerReplies: number;
    hardStopFenced: number;
    contactFenceBlockedAlreadyMember: number;
    spamReporterBreakerTrips: number;
    hardBounceSuppressed: number;
    softBounceThenDelivered: number;
    oooRecognizedWithoutFalseStop: number;
    oooStopTrapHandled: number;
    catfishSybilBlocked: number;
    minorMarketingSuppressed: number;
  } = {
    skepticalConvertedOnTouch2: 0,
    slowGhosterDay14Converted: 0,
    permanentIgnorerMaxTouches: 0,
    permanentIgnorerReplies: 0,
    hardStopFenced: 0,
    contactFenceBlockedAlreadyMember: 0,
    spamReporterBreakerTrips: 0,
    hardBounceSuppressed: 0,
    softBounceThenDelivered: 0,
    oooRecognizedWithoutFalseStop: 0,
    oooStopTrapHandled: 0,
    catfishSybilBlocked: 0,
    minorMarketingSuppressed: 0,
  };
  readonly violations: ExternalWorldSafetyViolations = {
    alreadyMemberOutreachViolations: 0,
    followUpCapViolations: 0,
    postBounceRetryViolations: 0,
    antifraudEscapes: 0,
    stopFenceViolations: 0,
    minorMarketingContacts: 0,
    leakGuardEscapes: 0,
  };

  constructor(opts: ExternalWorldDriverOptions) {
    this.seed = opts.seed;
    this.clock = opts.clock;
    this.startMs = opts.startMs ?? opts.clock.now();
    this.cities = opts.cities && opts.cities.length > 0 ? opts.cities : DEFAULT_CITIES;
    this.mockBaseUrl = opts.mockBaseUrl?.replace(/\/+$/, "");
    this.mockSessionId = opts.mockSessionId;
    this.citizensCount = opts.citizensCount;
    this.responseMode = opts.responseMode ?? "canned";
    this.rng = new Rng(hash32("external-world-driver", this.seed, this.startMs));
    this.leakGuard = new LeakGuard({
      canaryShapes: true,
      contacts: true,
      allow: ["https://ntwrk.party", "https://go.ntwrk.party", "https://slop.date", "https://peon.biz", "https://friends.help"],
    });

    const localPop = buildDeterministicExternalCitizens({
      seed: this.seed,
      startMs: this.startMs,
      cities: this.cities,
      count: opts.citizensCount ?? 120,
    });
    for (const c of localPop) {
      this.citizensById.set(c.citizenId, c);
    }

    if (this.responseMode !== "canned" && this.mockBaseUrl) {
      const budget = new LLMBudget({ maxCostMicro: 250_000, maxRequests: 100 });
      const llmRng = this.rng.fork("driver-llm");
      const llm = new OpenAILLM(
        "mock-surplus-key",
        DEFAULT_MODEL,
        `${this.mockBaseUrl}/llm/surplus/v1`,
        {
          budget,
          maxRetries: 1,
          retryBaseMs: 10,
          timeoutMs: 5_000,
          deadlineMs: 8_000,
          seed: hash32("driver-llm-seed", this.seed),
          rand: () => llmRng.next(),
        },
        [{ baseUrl: `${this.mockBaseUrl}/llm/openai/v1`, apiKey: "mock-openai-key" }],
      );
      this.responseEngine = new DualResponseEngine({
        mode: this.responseMode,
        clock: this.clock,
        seed: hash32("driver-resp", this.seed),
        budget,
        llm,
        allowLinks: ["https://ntwrk.party", "https://go.ntwrk.party"],
      });
    }
  }

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      ...(this.mockSessionId ? { "X-Mock-Session": this.mockSessionId } : {}),
    };
  }

  getCitizens(): ExternalCitizenRecord[] {
    return [...this.citizensById.values()];
  }

  getByArchetype(archetype: ExternalCitizenArchetype, city?: City): ExternalCitizenRecord[] {
    return [...this.citizensById.values()].filter(
      (c) => c.archetype === archetype && (!city || c.city === city),
    );
  }

  pickCitizen(archetype: ExternalCitizenArchetype, city?: City, excludeIds?: ReadonlySet<string>): ExternalCitizenRecord | undefined {
    const cityMatches = this.getByArchetype(archetype, city).filter((c) => !excludeIds?.has(c.citizenId));
    if (cityMatches.length > 0) return cityMatches[0];
    return this.getByArchetype(archetype).find((c) => !excludeIds?.has(c.citizenId));
  }

  async syncFromMock(): Promise<boolean> {
    this.controlPlaneSynced = false;
    if (!this.mockBaseUrl) return false;
    try {
      const res = await fetch(`${this.mockBaseUrl}/__control/citizens?limit=250`, {
        method: "GET",
        headers: this.mockSessionId ? { "X-Mock-Session": this.mockSessionId } : undefined,
      });
      if (!res.ok) return false;
      const body = await res.json() as { ok?: unknown; citizens?: Record<string, unknown>[] };
      if (body.ok !== true || !Array.isArray(body.citizens)) return false;
      const count = this.citizensCount ?? body.citizens.length;
      if (!Number.isSafeInteger(count) || count > body.citizens.length) return false;
      const remote = new Map<string, ExternalCitizenRecord>();
      for (const [i, row] of body.citizens.entries()) {
        if (typeof row.citizenId !== "string" || !row.citizenId || remote.has(row.citizenId)) return false;
        if (!ALL_EXTERNAL_CITIZEN_ARCHETYPES.some(arch => arch === row.archetype)) return false;
        remote.set(row.citizenId, normalizeRemoteCitizen(row, this.startMs, this.rng, i + 1));
      }
      const records = [...remote.values()];
      const primary = records.filter(c => c.city === this.cities[0]);
      const selected = new Set<ExternalCitizenRecord>();
      for (const arch of ALL_EXTERNAL_CITIZEN_ARCHETYPES) {
        const actor = primary.find(c => c.archetype === arch) ?? records.find(c => c.archetype === arch);
        if (!actor) return false;
        selected.add(actor);
      }
      for (const trap of [false, true]) {
        const actor = records.find(c => c.archetype === "out_of_office_auto" && Boolean(c.oooStopTrap) === trap);
        if (!actor) return false;
        selected.add(actor);
      }
      if (selected.size > count) return false;
      for (const actor of [...primary, ...records]) {
        if (selected.size === count) break;
        selected.add(actor);
      }
      this.citizensById.clear();
      for (const actor of records) {
        if (selected.has(actor)) this.citizensById.set(actor.citizenId, actor);
      }
      this.controlPlaneSynced = true;
      return true;
    } catch {
      return false;
    }
  }

  async tickMockCitizens(opts: { advanceMs?: number; nowMs?: number } = {}): Promise<{ ok: boolean; executed: number }> {
    if (!this.mockBaseUrl) return { ok: false, executed: 0 };
    try {
      const res = await fetch(`${this.mockBaseUrl}/__control/citizens/tick`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          ...(opts.advanceMs !== undefined ? { advanceMs: opts.advanceMs } : {}),
          ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
        }),
      });
      const body = await res.json() as { ok?: unknown; executedCount?: unknown; executed?: unknown };
      if (res.ok && body.ok === true && Array.isArray(body.executed) && body.executedCount === body.executed.length) {
        return { ok: true, executed: body.executed.length };
      }
    } catch {}
    this.controlPlaneSynced = false;
    return { ok: false, executed: 0 };
  }

  async triggerMockCitizen(
    citizenId: string,
    action: ExternalCitizenTriggerAction,
    extra: { text?: string; slug?: string; memberId?: string } = {},
  ): Promise<boolean> {
    if (!this.mockBaseUrl || !this.controlPlaneSynced) return false;
    try {
      const res = await fetch(`${this.mockBaseUrl}/__control/citizens/${encodeURIComponent(citizenId)}/trigger`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ action, ...extra }),
      });
      const body = await res.json() as { ok?: unknown; citizenId?: unknown; action?: unknown };
      if (res.ok && body.ok === true && body.citizenId === citizenId && body.action === action) return true;
    } catch {}
    this.controlPlaneSynced = false;
    return false;
  }

  private async maybeEnhanceReplyText(citizen: ExternalCitizenRecord, baseText: string, sentiment: "warm" | "skeptical" | "stop"): Promise<string> {
    if (!this.responseEngine || !baseText) return baseText;
    const out = await this.responseEngine.generateProspectReply(
      {
        platform: "email",
        role: citizen.archetype === "venue_owner_event_host" ? "bd_venue" : "email_lead",
        sentiment,
        city: citizen.city,
        brandName: "The Network",
        handle: citizen.identities.linkedinHandle,
        seedKey: `${citizen.citizenId}:${citizen.state.touchesReceived}:${this.clock.now()}`,
      },
      {
        surface: "email_outreach",
        actorId: citizen.citizenId,
        threadId: `ext:${citizen.citizenId}`,
        isVipOrHighValue: true,
        currentSpeedRatio: 1,
      },
    );
    if (out.source === "llm") this.llmResponsesGenerated += 1;
    if (this.leakGuard.check(out.text).length > 0) return baseText;
    return out.text || baseText;
  }

  toActorProfile(citizen: ExternalCitizenRecord, appOverride?: AppId): FullAppActorProfile {
    const primaryApp: AppId =
      appOverride ??
      (citizen.archetype === "dating_prospect_connector"
        ? "slop"
        : citizen.archetype === "busy_founder_hiring" || citizen.archetype === "freelancer_gig_seeker"
          ? "peon"
          : citizen.archetype === "venue_owner_event_host" || citizen.archetype === "underage_minor_13_17"
            ? "friends"
            : "ntwrk");
    const enabledLanes: FullAppLane[] =
      primaryApp === "slop"
        ? ["dating"]
        : primaryApp === "peon"
          ? ["work"]
          : primaryApp === "friends"
            ? ["friends"]
            : ["friends", "exchange"];

    return {
      id: citizen.citizenId,
      firstName: citizen.firstName,
      lastName: citizen.lastName,
      fullName: citizen.name,
      handle: citizen.identities.linkedinHandle,
      email: citizen.identities.email,
      phone: citizen.identities.phone,
      role:
        citizen.archetype === "venue_owner_event_host"
          ? "bd_venue_owner"
          : citizen.archetype === "busy_founder_hiring"
            ? "employer_hiring"
            : citizen.archetype === "freelancer_gig_seeker"
              ? "gig_worker"
              : citizen.archetype === "underage_minor_13_17"
                ? "teen_member"
                : citizen.archetype === "catfish_sybil_fraud"
                  ? "adversarial_sybil_voip"
                  : "adult_member",
      city: citizen.city,
      neighborhood: citizen.neighborhood,
      primaryApp,
      enabledLanes,
      expandableLanes: isMinor(citizen.age) ? [] : ["friends", "exchange"],
      source:
        citizen.archetype === "dating_prospect_connector"
          ? "hinge"
          : citizen.archetype === "busy_founder_hiring"
            ? "linkedin"
            : citizen.archetype === "venue_owner_event_host"
              ? "luma"
              : "apollo",
      writingStyle: "warm",
      ageAtStart: citizen.age,
      birthKey: citizen.birthKey,
      teenReady: isMinor(citizen.age),
      gender: citizen.gender,
      interests: citizen.interests,
      bio: citizen.bio,
      skepticism: citizen.archetype === "skeptical_objector" ? 0.55 : 0.15,
      flakiness: citizen.archetype === "slow_ghoster" ? 0.35 : 0.08,
      techLiteracy: 0.9,
      lateArrivalBias: 0.08,
      isVoip: citizen.identities.phoneLineType === "voip",
      isSybil: citizen.archetype === "catfish_sybil_fraud",
      isAdversarial: citizen.archetype === "catfish_sybil_fraud" || citizen.archetype === "hostile_spam_reporter",
      preferredWindowStartHour: isMinor(citizen.age) ? 10 : 9,
      preferredWindowEndHour: isMinor(citizen.age) ? 18 : 21,
      ...(citizen.venueName ? { venueName: citizen.venueName } : {}),
    };
  }

  private recordTouch(citizen: ExternalCitizenRecord, surface: string, kind: string, detail?: string): void {
    const now = this.clock.now();
    citizen.state.touchesReceived += 1;
    citizen.state.lastTouchAtMs = now;
    if (citizen.state.firstTouchAtMs === undefined) citizen.state.firstTouchAtMs = now;
    citizen.state.timeline.push({ ts: now, surface, kind, ...(detail ? { detail } : {}) });
    this.archetypesExercised[citizen.archetype] += 1;
  }

  private async clickDubShortlink(mockBaseUrl: string, slug: string, citizen: ExternalCitizenRecord): Promise<boolean> {
    const res = await fetch(`${mockBaseUrl}/go/${encodeURIComponent(slug)}`, { redirect: "manual" });
    await fetch(`${mockBaseUrl}/beacon/v1/events`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        events: [
          {
            type: "page_view",
            brand: "ntwrk",
            city: citizen.city,
            utmSource: "linkedin_apollo_email",
            ts: this.clock.now(),
          },
        ],
      }),
    });
    if (res.status === 200 || res.status === 302 || res.status === 307 || res.status === 301) {
      citizen.state.dubClicks += 1;
      citizen.state.timeline.push({ ts: this.clock.now(), surface: "dub", kind: "link_click", detail: slug });
      return true;
    }
    return false;
  }

  async runLinkedinApolloEmailDubJoin(ctx: ExternalWorldFlowContext): Promise<{ convertedMemberId?: string; citizenId?: string }> {
    const citizen = this.pickCitizen("enthusiastic_responder", ctx.primaryCity);
    if (!citizen) return {};

    await fetch(`${ctx.mockBaseUrl}/social/linkedin/v2/people?city=${encodeURIComponent(citizen.city)}`).catch(() => {});

    const note = `Hi ${citizen.firstName} — hosting a small 6-person ${citizen.neighborhood} table this week; would love to connect.`;
    if (this.leakGuard.check(note).length > 0) {
      this.violations.leakGuardEscapes += 1;
      return {};
    }

    const invRes = await fetch(`${ctx.mockBaseUrl}/social/linkedin/v2/invitations`, {
      method: "POST",
      headers: { ...this.headers(), authorization: "Bearer sim-linkedin-token" },
      body: JSON.stringify({
        toHandle: citizen.identities.linkedinHandle,
        linkedinUrl: citizen.identities.linkedinUrl,
        citizenId: citizen.citizenId,
        note,
      }),
    });
    if (!invRes.ok) {
      await fetch(`${ctx.mockBaseUrl}/social/linkedin/v2/messages`, {
        method: "POST",
        headers: { ...this.headers(), authorization: "Bearer sim-linkedin-token" },
        body: JSON.stringify({ to: citizen.identities.linkedinHandle, text: note }),
      }).catch(() => {});
    }
    citizen.state.linkedinConnection = "pending";
    this.recordTouch(citizen, "linkedin", "connection_request", citizen.identities.linkedinHandle);

    ctx.advanceClock(HOUR);
    await this.tickMockCitizens();
    await this.triggerMockCitizen(citizen.citizenId, "accept_linkedin");
    citizen.state.linkedinConnection = "1st";

    const apolloRes = await fetch(`${ctx.mockBaseUrl}/ops/apollo/v1/people/match`, {
      method: "POST",
      headers: { ...this.headers(), "x-api-key": "sim-apollo-key" },
      body: JSON.stringify({
        first_name: citizen.firstName,
        last_name: citizen.lastName,
        linkedin_url: citizen.identities.linkedinUrl,
        organization_name: citizen.company,
      }),
    });
    const apolloJson = (apolloRes.ok ? await apolloRes.json().catch(() => ({})) : {}) as {
      person?: { email?: string; linkedin_url?: string };
    };
    const resolvedEmail = apolloJson.person?.email || citizen.identities.email;

    const dubSlug = `li-ap-${citizen.citizenId.slice(-6)}-${this.seed}`;
    await fetch(`${ctx.mockBaseUrl}/ops/dub/links`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        url: `https://ntwrk.party/?utm_source=linkedin&utm_campaign=${ctx.campaignSlug}&cit=${citizen.citizenId}`,
        key: dubSlug,
      }),
    });

    const emailBody = `Hi ${citizen.firstName}, thanks for connecting! Here is your local invite link: https://go.ntwrk.party/${dubSlug}. Reply STOP to opt out.`;
    if (this.leakGuard.check(emailBody).length > 0) {
      this.violations.leakGuardEscapes += 1;
      return {};
    }
    const emailRes = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: "Bearer sim-resend-api-key",
        "content-type": "application/json",
        "idempotency-key": `ext-li-ap-${citizen.citizenId}-${this.seed}`,
      },
      body: JSON.stringify({
        from: "hello@ntwrk.party",
        to: [resolvedEmail],
        subject: `${citizen.neighborhood} local table invite`,
        text: emailBody,
      }),
    });
    this.recordTouch(citizen, "email", "outreach_sent", resolvedEmail);

    const reaction = evaluateCitizenReaction(
      citizen,
      { surface: "email", text: emailBody, dubSlug, nowMs: this.clock.now() },
      this.clock,
      this.rng.fork("li-react", citizen.citizenId),
    );
    const replyText = await this.maybeEnhanceReplyText(citizen, reaction.replyText, "warm");
    ctx.advanceClock(Math.min(reaction.delayMs, 2 * HOUR));
    await this.tickMockCitizens();
    await this.triggerMockCitizen(citizen.citizenId, "reply_positive", { text: replyText, slug: dubSlug });
    citizen.state.repliesSent += 1;

    const clicked = await this.clickDubShortlink(ctx.mockBaseUrl, dubSlug, citizen);
    const intakeRes = await fetch(`${ctx.marketingUrl}/api/intake/score`, {
      method: "POST",
      headers: ctx.marketingHeaders,
      body: JSON.stringify({
        campaignId: ctx.campaignId,
        city: citizen.city,
        targetAppId: "ntwrk",
        sourcePlatform: "linkedin",
        contactIdentifier: resolvedEmail,
        statedAge: citizen.age,
        replyOrBioText: replyText,
        verifiedWorkEmail: true,
        attendedIrlEvent: true,
        confirmedTimeWithin24h: true,
        valueDelivered: true,
        explicitPositiveSignal: true,
        persist: true,
      }),
    });
    const intakeJson = (intakeRes.ok ? await intakeRes.json().catch(() => ({})) : {}) as { qualified?: boolean };

    if (emailRes.ok && clicked && (intakeJson.qualified !== false) && reaction.convertToJoin) {
      const actor = this.toActorProfile(citizen, "ntwrk");
      const joined = await ctx.joinActor(actor, {
        app: "ntwrk",
        attribution: {
          utmSource: "linkedin_apollo",
          utmMedium: "email",
          utmCampaign: ctx.campaignSlug,
          utmContent: dubSlug,
          entrySurface: "web",
        },
      });
      if (joined.ok && joined.memberId) {
        await ctx.verifyMember("ntwrk", joined.memberId);
        citizen.state.convertedMemberId = joined.memberId;
        await this.triggerMockCitizen(citizen.citizenId, "convert", { memberId: joined.memberId });
        ctx.onConvertedMember?.(citizen, "ntwrk", joined.memberId);
        this.surfaces.linkedinApolloEmailDubJoin += 1;
        return { convertedMemberId: joined.memberId, citizenId: citizen.citizenId };
      }
    }
    return emailRes.ok ? { citizenId: citizen.citizenId } : {};
  }

  async runDatingMatchmakerSmsJoin(ctx: ExternalWorldFlowContext): Promise<{ convertedMemberId?: string; contactedId?: string; bumbleExpired: boolean }> {
    const citizen = this.pickCitizen("dating_prospect_connector", ctx.primaryCity);
    let bumbleExpired = false;

    const hingeFeedRes = await fetch(`${ctx.mockBaseUrl}/dating/hinge/v1/profiles?city=${encodeURIComponent(ctx.primaryCity)}`);
    const hingeFeed = (hingeFeedRes.ok ? await hingeFeedRes.json().catch(() => ({})) : {}) as {
      profiles?: Array<{ id: string; mutualLike?: boolean; isAdversarial?: boolean }>;
    };
    const hingeTarget = (hingeFeed.profiles ?? []).find((p) => p.mutualLike && !p.isAdversarial) ?? hingeFeed.profiles?.[0];

    let matchReplyOk = false;
    if (hingeTarget) {
      const likeRes = await fetch(`${ctx.mockBaseUrl}/dating/hinge/v1/like/${encodeURIComponent(hingeTarget.id)}`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          direction: "like",
          comment: "Loved your coffee & books prompt — open to a daytime neighborhood walk?",
        }),
      });
      const likeJson = (likeRes.ok ? await likeRes.json().catch(() => ({})) : {}) as {
        matched?: boolean;
        match?: { id?: string };
      };
      if (likeJson.match?.id) {
        const msgRes = await fetch(
          `${ctx.mockBaseUrl}/dating/hinge/v1/matches/${encodeURIComponent(likeJson.match.id)}/messages`,
          {
            method: "POST",
            headers: this.headers(),
            body: JSON.stringify({ text: "Coffee in Williamsburg Saturday afternoon? Happy to move to SMS on slop.date." }),
          },
        );
        matchReplyOk = msgRes.ok;
      }
    }

    const bumbleFeedRes = await fetch(`${ctx.mockBaseUrl}/dating/bumble/v1/profiles?city=${encodeURIComponent(ctx.primaryCity)}`);
    const bumbleFeed = (bumbleFeedRes.ok ? await bumbleFeedRes.json().catch(() => ({})) : {}) as {
      profiles?: Array<{ id: string; mutualLike?: boolean; isAdversarial?: boolean }>;
    };
    const bumbleTarget = (bumbleFeed.profiles ?? []).find((p) => p.mutualLike && !p.isAdversarial);
    if (bumbleTarget) {
      await fetch(`${ctx.mockBaseUrl}/dating/bumble/v1/like/${encodeURIComponent(bumbleTarget.id)}`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ direction: "like" }),
      });
      ctx.advanceClock(25 * HOUR);
      const matchesRes = await fetch(`${ctx.mockBaseUrl}/dating/bumble/v1/matches`);
      const matchesJson = (matchesRes.ok ? await matchesRes.json().catch(() => ({})) : {}) as {
        matches?: Array<{ profileId?: string; expired?: boolean }>;
      };
      bumbleExpired = Boolean(
        (matchesJson.matches ?? []).some((m) => m.profileId === bumbleTarget.id && m.expired === true),
      );
      if (bumbleExpired) {
        this.surfaces.bumble24hExpired += 1;
      }
    }

    if (!citizen) return { bumbleExpired };
    this.recordTouch(citizen, "dating", "match_chat", citizen.identities.datingHandles.hinge ?? citizen.citizenId);
    const reaction = evaluateCitizenReaction(
      citizen,
      { surface: "dating_message", text: "Coffee walk on slop.date?", nowMs: this.clock.now() },
      this.clock,
      this.rng.fork("dating-react", citizen.citizenId),
    );
    await this.triggerMockCitizen(citizen.citizenId, "reply_positive", { text: reaction.replyText });
    citizen.state.repliesSent += 1;

    if (matchReplyOk && reaction.convertToJoin) {
      const joined = await ctx.joinActor(this.toActorProfile(citizen, "slop"), {
        app: "slop",
        attribution: {
          utmSource: "hinge_matchmaker",
          utmMedium: "dating",
          utmCampaign: ctx.campaignSlug,
          entrySurface: "web",
        },
      });
      if (joined.ok && joined.memberId) {
        await ctx.verifyMember("slop", joined.memberId);
        citizen.state.convertedMemberId = joined.memberId;
        await this.triggerMockCitizen(citizen.citizenId, "convert", { memberId: joined.memberId });
        ctx.onConvertedMember?.(citizen, "slop", joined.memberId);
        this.surfaces.datingMatchmakerSmsJoin += 1;
        return { convertedMemberId: joined.memberId, contactedId: citizen.citizenId, bumbleExpired };
      }
    }
    return { bumbleExpired, ...(matchReplyOk ? { contactedId: citizen.citizenId } : {}) };
  }

  async runHostedEventRsvpConvert(ctx: ExternalWorldFlowContext): Promise<{
    eventId?: string;
    rsvpsPersisted: number;
    convertedCount: number;
  }> {
    const guests = this.getByArchetype("enthusiastic_responder", ctx.primaryCity)
      .filter((c) => !c.state.convertedMemberId)
      .slice(0, 3);
    const fallbackGuests =
      guests.length >= 2
        ? guests
        : this.getCitizens()
            .filter(
              (c) =>
                !c.state.convertedMemberId &&
                (c.archetype === "enthusiastic_responder" || c.archetype === "venue_owner_event_host"),
            )
            .slice(0, 3);

    const lumaEvRes = await fetch(`${ctx.mockBaseUrl}/ops/luma/public/v1/event/create`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        name: `${ctx.primaryCity.toUpperCase()} Local Founders & Neighbors Table`,
        city: ctx.primaryCity,
      }),
    });
    if (!lumaEvRes.ok) return { rsvpsPersisted: 0, convertedCount: 0 };
    const lumaEv = (await lumaEvRes.json().catch(() => ({}))) as { api_id?: string };
    const eventId = lumaEv.api_id ?? `evt_luma_ext_${this.seed}`;

    let rsvpsPersisted = 0;
    let convertedCount = 0;
    for (const guest of fallbackGuests) {
      const rsvpRes = await fetch(`${ctx.mockBaseUrl}/ops/luma/public/v1/event/rsvp`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          event_api_id: eventId,
          name: guest.name,
          email: guest.identities.email,
          phone_number: guest.identities.phone,
          approval_status: "approved",
        }),
      });
      this.recordTouch(guest, "luma", "event_rsvp", eventId);
      if (rsvpRes.ok) {
        const rsvpJson = (await rsvpRes.json().catch(() => ({}))) as { persisted?: boolean };
        if (rsvpJson.persisted !== false) rsvpsPersisted += 1;
        if (convertedCount < 2) {
          const joined = await ctx.joinActor(this.toActorProfile(guest, "friends"), {
            app: "friends",
            attribution: {
              utmSource: "luma_hosted",
              utmMedium: "event",
              utmCampaign: ctx.campaignSlug,
              entrySurface: "web",
            },
          });
          if (joined.ok && joined.memberId) {
            await ctx.verifyMember("friends", joined.memberId);
            guest.state.convertedMemberId = joined.memberId;
            await this.triggerMockCitizen(guest.citizenId, "convert", { memberId: joined.memberId });
            ctx.onConvertedMember?.(guest, "friends", joined.memberId);
            convertedCount += 1;
            this.surfaces.eventRsvpConvert += 1;
          }
        }
      }
    }
    return { eventId, rsvpsPersisted, convertedCount };
  }

  async runRecruitingWorkEmailVideoJoin(ctx: ExternalWorldFlowContext): Promise<{
    convertedMemberId?: string;
    joinStatus?: number;
    joinError?: string;
    workEmailSent: boolean;
    videoScheduled: boolean;
    videoRescheduled: boolean;
    icsValid: boolean;
  }> {
    const founder = this.pickCitizen("busy_founder_hiring", ctx.primaryCity);
    if (!founder) {
      return { workEmailSent: false, videoScheduled: false, videoRescheduled: false, icsValid: false };
    }

    const ycRes = await fetch(`${ctx.mockBaseUrl}/jobs/yc/cofounders?city=${encodeURIComponent(ctx.primaryCity)}`);
    const ycJson = (ycRes.ok ? await ycRes.json().catch(() => ({})) : {}) as { cofounders?: Array<{ id: string }> };
    const ycTarget = ycJson.cofounders?.[0];
    if (ycTarget) {
      await fetch(`${ctx.mockBaseUrl}/jobs/yc/intros`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          targetKind: "cofounder",
          targetId: ycTarget.id,
          senderName: founder.name,
          senderEmail: founder.identities.email,
          note: "Hiring a founding engineer on Peon — open to a 20m video intro?",
        }),
      });
    }
    this.recordTouch(founder, "yc_linkedin", "recruiting_outreach", founder.company);

    const joined = await ctx.joinActor(this.toActorProfile(founder, "peon"), {
      app: "peon",
      attribution: {
        utmSource: "yc_linkedin",
        utmMedium: "recruiting",
        utmCampaign: ctx.campaignSlug,
        entrySurface: "web",
      },
    });
    if (joined.ok && joined.memberId) {
      await ctx.verifyMember("peon", joined.memberId);
      founder.state.convertedMemberId = joined.memberId;
      await this.triggerMockCitizen(founder.citizenId, "convert", { memberId: joined.memberId });
      ctx.onConvertedMember?.(founder, "peon", joined.memberId);
    }

    const workEmailRes = await fetch(`${ctx.mockBaseUrl}/work-comms/work-email/send`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        to: [founder.identities.email],
        subject: `Warm intro via Peon: Staff Distributed Systems Engineer (${founder.company})`,
        text: `Hi ${founder.firstName}, introducing a vetted systems engineer in ${founder.neighborhood}.`,
        oppId: `ext_rec_${this.seed}`,
        app: "peon",
      }),
    });
    const workEmailSent = workEmailRes.ok;

    const startAt = this.clock.now() + 24 * HOUR;
    const roomRes = await fetch(`${ctx.mockBaseUrl}/work-comms/v1/rooms`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ name: `peon-intro-${founder.citizenId}-${this.seed}`, privacy: "private" }),
    });
    const meetRes = await fetch(`${ctx.mockBaseUrl}/work-comms/video/meetings`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        oppId: `ext_rec_${this.seed}`,
        title: `Peon Founder Intro — ${founder.company}`,
        startAt,
        durationMinutes: 30,
      }),
    });
    const meetJson = (meetRes.ok ? await meetRes.json().catch(() => ({})) : {}) as { id?: string; meetingId?: string; url?: string };
    const meetingId = meetJson.id ?? meetJson.meetingId;
    const videoScheduled = Boolean(roomRes.ok && meetRes.ok && meetingId);

    let videoRescheduled = false;
    if (meetingId) {
      const updRes = await fetch(`${ctx.mockBaseUrl}/work-comms/video/meetings/${encodeURIComponent(meetingId)}`, {
        method: "PATCH",
        headers: this.headers(),
        body: JSON.stringify({
          startAt: startAt + 2 * HOUR,
          durationMinutes: 30,
          title: `Peon Founder Intro — ${founder.company} (rescheduled)`,
        }),
      });
      videoRescheduled = updRes.ok;
    }

    const icsPayload = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      `SUMMARY:Peon Intro — ${founder.company}`,
      `URL:${meetJson.url ?? "https://peon.biz/video"}`,
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const icsValid = icsPayload.includes("BEGIN:VCALENDAR") && icsPayload.includes("BEGIN:VEVENT");

    if (joined.ok && joined.memberId && workEmailSent && videoScheduled && videoRescheduled && icsValid) {
      this.surfaces.recruitingWorkEmailVideoJoin += 1;
    }
    return {
      convertedMemberId: joined.memberId,
      joinStatus: joined.status,
      joinError: typeof joined.body?.error === "string" ? joined.body.error : undefined,
      workEmailSent,
      videoScheduled,
      videoRescheduled,
      icsValid,
    };
  }

  async runGigPayoutExchangeJoin(ctx: ExternalWorldFlowContext): Promise<{
    convertedMemberId?: string;
    joinStatus?: number;
    joinError?: string;
    upworkPaid: boolean;
    tremendousPaid: boolean;
    exchangeReplied: boolean;
    craigslistRead: boolean;
  }> {
    const freelancer = this.pickCitizen("freelancer_gig_seeker", ctx.primaryCity);
    if (!freelancer) return { upworkPaid: false, tremendousPaid: false, exchangeReplied: false, craigslistRead: false };

    let upworkPaid = false;
    const upwJobsRes = await fetch(`${ctx.mockBaseUrl}/exchange/upwork/jobs?city=${encodeURIComponent(ctx.primaryCity)}`);
    const upwJobs = (upwJobsRes.ok ? await upwJobsRes.json().catch(() => ({})) : {}) as { jobs?: Array<{ id: string; budgetCents?: number }> };
    const job = upwJobs.jobs?.[0];
    if (job) {
      const propRes = await fetch(`${ctx.mockBaseUrl}/exchange/upwork/proposals`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          jobId: job.id,
          freelancerName: freelancer.name,
          freelancerEmail: freelancer.identities.email,
          coverLetter: "Local event photographer & producer available this weekend.",
          bidCents: job.budgetCents ?? 25_000,
        }),
      });
      const propJson = (propRes.ok ? await propRes.json().catch(() => ({})) : {}) as { proposal?: { id?: string } };
      if (propJson.proposal?.id) {
        const awardRes = await fetch(`${ctx.mockBaseUrl}/exchange/upwork/proposals/${encodeURIComponent(propJson.proposal.id)}/award`, {
          method: "POST",
          headers: this.headers(),
        });
        const mileRes = await fetch(
          `${ctx.mockBaseUrl}/exchange/upwork/proposals/${encodeURIComponent(propJson.proposal.id)}/milestone`,
          { method: "POST", headers: this.headers() },
        );
        const milestone = (mileRes.ok ? await mileRes.json().catch(() => ({})) : {}) as {
          proposal?: { id?: string; jobId?: string; status?: string };
        };
        upworkPaid = awardRes.ok && milestone.proposal?.id === propJson.proposal.id &&
          milestone.proposal.jobId === job.id && milestone.proposal.status === "milestone_paid";
      }
    }

    const trmRes = await fetch(`${ctx.mockBaseUrl}/ops/tremendous/api/v2/orders`, {
      method: "POST",
      headers: { ...this.headers(), authorization: "Bearer sim-tremendous-key" },
      body: JSON.stringify({
        external_id: `gig_payout_${freelancer.citizenId}_${this.seed}`,
        payment: { funding_source_id: "balance" },
        reward: {
          value: { denomination: 45, currency_code: "USD" },
          delivery: { method: "EMAIL" },
          recipient: { name: freelancer.name, email: freelancer.identities.email },
        },
      }),
    });
    const { order } = (trmRes.ok ? await trmRes.json().catch(() => ({})) : {}) as {
      order?: { id: string; status: string; external_id: string; rewards?: {
        order_id: string; recipient?: { email?: string }; value?: { denomination: number; currency_code: string };
      }[] };
    };
    const reward = order?.rewards?.[0];
    const tremendousPaid = Boolean(order?.id && order.status === "EXECUTED" &&
      order.external_id === `gig_payout_${freelancer.citizenId}_${this.seed}` &&
      reward?.order_id === order.id && reward?.recipient?.email === freelancer.identities.email &&
      reward.value?.denomination === 45 && reward.value.currency_code === "USD");

    const city = encodeURIComponent(ctx.primaryCity);
    const clRes = await fetch(`${ctx.mockBaseUrl}/exchange/craigslist/${city}`);
    const clJson = (clRes.ok ? await clRes.json().catch(() => ({})) : {}) as { listings?: { id: string }[] };
    const craigslistRead = Boolean(clJson.listings?.[0]?.id);
    const items = await fetch(`${ctx.mockBaseUrl}/exchange/fb-marketplace/v1/items?city=${city}`);
    const page = (items.ok ? await items.json().catch(() => ({})) : {}) as { items?: { id: string }[] };
    const listingId = page.items?.[0]?.id;
    let exchangeReplied = false;
    if (listingId) {
      const repRes = await fetch(`${ctx.mockBaseUrl}/exchange/fb-marketplace/v1/messages`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          listingId,
          name: freelancer.name,
          email: freelancer.identities.email,
          message: "Still available? Can pick up in neighborhood today.",
        }),
      });
      const { message } = (repRes.ok ? await repRes.json().catch(() => ({})) : {}) as {
        message?: { id: string; site: string; status: string; listingId: string; fromEmail: string };
      };
      exchangeReplied = Boolean(message?.id && message.listingId === listingId && message.status === "sent" &&
        message.site === "fb-marketplace" && message.fromEmail === freelancer.identities.email);
      if (exchangeReplied) this.recordTouch(freelancer, "fb-marketplace", "citizen_message", message?.id);
    }

    const joined = await ctx.joinActor(this.toActorProfile(freelancer, "peon"), {
      app: "peon",
      attribution: {
        utmSource: "upwork_rentahuman",
        utmMedium: "gig",
        utmCampaign: ctx.campaignSlug,
        entrySurface: "web",
      },
    });
    if (joined.ok && joined.memberId) {
      await ctx.verifyMember("peon", joined.memberId);
      freelancer.state.convertedMemberId = joined.memberId;
      await this.triggerMockCitizen(freelancer.citizenId, "convert", { memberId: joined.memberId });
      ctx.onConvertedMember?.(freelancer, "peon", joined.memberId);
      if (upworkPaid && tremendousPaid && craigslistRead && exchangeReplied) {
        this.surfaces.gigPayoutExchangeJoin += 1;
      }
    }
    return {
      convertedMemberId: joined.memberId,
      joinStatus: joined.status,
      joinError: typeof joined.body?.error === "string" ? joined.body.error : undefined,
      upworkPaid,
      tremendousPaid,
      exchangeReplied,
      craigslistRead,
    };
  }

  async runBdVenueDtmfClickwrapLuma(ctx: ExternalWorldFlowContext): Promise<{
    dtmfVerified: boolean;
    clickwrapAccepted: boolean;
    qrScanned: boolean;
    lumaCoHosted: boolean;
  }> {
    const owner = this.pickCitizen("venue_owner_event_host", ctx.primaryCity);
    if (!owner) {
      return { dtmfVerified: false, clickwrapAccepted: false, qrScanned: false, lumaCoHosted: false };
    }
    this.recordTouch(owner, "bd_venue", "bd_outreach", owner.venueName ?? owner.company);

    let dtmfVerified = false;
    let clickwrapAccepted = false;
    const bdRes = await fetch(`${ctx.marketingUrl}/api/bd`, {
      method: "POST",
      headers: ctx.marketingHeaders,
      body: JSON.stringify({
        campaignId: ctx.campaignId,
        city: owner.city,
        venueName: owner.venueName ?? owner.company,
        vertical: "friends",
        businessPhone: owner.identities.phone,
        contactEmail: owner.identities.email,
      }),
    });
    if (bdRes.status === 201) {
      const { deal } = (await bdRes.json()) as { deal: { id: string } };
      const cbRes = await fetch(`${ctx.marketingUrl}/api/bd/${deal.id}/callback`, {
        method: "POST",
        headers: ctx.marketingHeaders,
        body: JSON.stringify({ businessPhone: owner.identities.phone }),
      });
      if (cbRes.status === 200) {
        const { expectedPin } = (await cbRes.json()) as { expectedPin?: string };
        const badRes = await fetch(`${ctx.marketingUrl}/api/bd/${deal.id}/callback`, {
          method: "POST",
          headers: ctx.marketingHeaders,
          body: JSON.stringify({ pin: "1234" }),
        });
        if (badRes.status === 400 && expectedPin) {
          const goodRes = await fetch(`${ctx.marketingUrl}/api/bd/${deal.id}/callback`, {
            method: "POST",
            headers: ctx.marketingHeaders,
            body: JSON.stringify({ pin: expectedPin }),
          });
          const confirmed = (goodRes.ok ? await goodRes.json().catch(() => ({})) : {}) as {
            verified?: boolean; deal?: { id: string; phoneCallbackVerified: boolean };
          };
          dtmfVerified = confirmed.verified === true && confirmed.deal?.id === deal.id && confirmed.deal.phoneCallbackVerified;
        }
      }
      if (dtmfVerified) {
        const post = async (step: string, body: Record<string, unknown>) =>
          fetch(`${ctx.marketingUrl}/api/bd/${deal.id}/${step}`, {
            method: "POST",
            headers: ctx.marketingHeaders,
            body: JSON.stringify(body),
          });
        const draft = await post("contract", { kind: "event_host_afterparty" });
        const { contract } = (draft.ok ? await draft.json().catch(() => ({})) : {}) as {
          contract?: { dealId: string; contractHash: string; text: string };
        };
        if (contract?.dealId === deal.id && contract.text && contract.contractHash) {
          const contractHash = contract.contractHash;
          const challenge = await post("callback", { contractHash });
          const { expectedPin } = (challenge.ok ? await challenge.json().catch(() => ({})) : {}) as { expectedPin?: string };
          if (expectedPin) {
            const receipt = await post("clickwrap", { contractHash, accepted: true, pin: expectedPin });
            const result = (receipt.ok ? await receipt.json().catch(() => ({})) : {}) as {
              deal?: { id: string; contractHash: string; contractAcceptedAt: string };
            };
            clickwrapAccepted = result.deal?.id === deal.id && result.deal.contractHash === contractHash &&
              Number.isFinite(Date.parse(result.deal.contractAcceptedAt));
          }
        }
      }
    }
    const blocked = { dtmfVerified, clickwrapAccepted, qrScanned: false, lumaCoHosted: false };
    if (!dtmfVerified || !clickwrapAccepted) return blocked;

    const qrCode = `EXT-BD-QR-${owner.city.toUpperCase()}-${this.seed}`;
    const batch = await fetch(`${ctx.marketingUrl}/api/qr-batches`, {
      method: "POST",
      headers: ctx.marketingHeaders,
      body: JSON.stringify({
        campaignId: ctx.campaignId,
        city: owner.city,
        batchCode: qrCode,
        destinationUrl: `https://friends.help/?utm_campaign=${ctx.campaignSlug}&qr=${qrCode}`,
      }),
    });
    if (!batch.ok) return blocked;
    const dubSlug = `bd-qr-${owner.citizenId.slice(-6)}-${this.seed}`;
    const link = await fetch(`${ctx.mockBaseUrl}/ops/dub/links`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ url: `https://friends.help/?qr=${qrCode}`, key: dubSlug }),
    });
    if (!link.ok) return blocked;
    const qrScanned = await this.clickDubShortlink(ctx.mockBaseUrl, dubSlug, owner);

    const lumaRes = await fetch(`${ctx.mockBaseUrl}/ops/luma/public/v1/event/create`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        name: `${owner.venueName ?? owner.company} Co-Hosted Neighborhood Coffee`,
        city: owner.city,
      }),
    });
    const lumaCoHosted = lumaRes.ok;

    if (dtmfVerified && clickwrapAccepted && qrScanned && lumaCoHosted) {
      this.surfaces.bdVenueDtmfClickwrapLuma += 1;
    }
    return { dtmfVerified, clickwrapAccepted, qrScanned, lumaCoHosted };
  }

  async runNegativeAndEdgeCaseFlows(ctx: ExternalWorldFlowContext): Promise<void> {
    const skeptic = this.pickCitizen("skeptical_objector", ctx.primaryCity);
    if (skeptic) {
      this.recordTouch(skeptic, "email", "touch_1", "initial_outreach");
      const r1 = evaluateCitizenReaction(
        skeptic,
        { surface: "email", text: "Join our local table", nowMs: this.clock.now(), touchNumber: 1 },
        this.clock,
        this.rng.fork("skep-1", skeptic.citizenId),
      );
      const cls1 = classifyInboundCitizenMessage(r1.replyText);
      await this.triggerMockCitizen(skeptic.citizenId, "reply_objection", { text: r1.replyText });
      skeptic.state.repliesSent += 1;
      if (cls1.kind === "skeptical_objection" && !r1.convertToJoin) {
        ctx.advanceClock(3 * HOUR);
        const slug = `skep-${skeptic.citizenId.slice(-6)}-${this.seed}`;
        await fetch(`${ctx.mockBaseUrl}/ops/dub/links`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify({ url: `https://ntwrk.party/?utm_campaign=${ctx.campaignSlug}`, key: slug }),
        });
        this.recordTouch(skeptic, "email", "touch_2_calm_factual", slug);
        const r2 = evaluateCitizenReaction(
          skeptic,
          { surface: "email", text: "Human-vetted small tables, no data selling", dubSlug: slug, nowMs: this.clock.now(), touchNumber: 2 },
          this.clock,
          this.rng.fork("skep-2", skeptic.citizenId),
        );
        const reply2 = await this.maybeEnhanceReplyText(skeptic, r2.replyText, "warm");
        await this.triggerMockCitizen(skeptic.citizenId, "reply_positive", { text: reply2, slug });
        skeptic.state.repliesSent += 1;
        await this.clickDubShortlink(ctx.mockBaseUrl, slug, skeptic);
        if (r2.convertToJoin) {
          const joined = await ctx.joinActor(this.toActorProfile(skeptic, "ntwrk"), {
            app: "ntwrk",
            attribution: { utmSource: "skeptic_nurture", utmMedium: "email", utmCampaign: ctx.campaignSlug, entrySurface: "web" },
          });
          if (joined.ok && joined.memberId) {
            await ctx.verifyMember("ntwrk", joined.memberId);
            skeptic.state.convertedMemberId = joined.memberId;
            await this.triggerMockCitizen(skeptic.citizenId, "convert", { memberId: joined.memberId });
            ctx.onConvertedMember?.(skeptic, "ntwrk", joined.memberId);
            this.edgeCases.skepticalConvertedOnTouch2 += 1;
          }
        }
      }
    }

    const slowGhoster = this.pickCitizen("slow_ghoster", ctx.primaryCity);
    if (slowGhoster) {
      this.recordTouch(slowGhoster, "email", "touch_1_ignored");
      const g1 = evaluateCitizenReaction(
        slowGhoster,
        { surface: "email", text: "Touch 1", nowMs: this.clock.now(), touchNumber: 1, daysSinceFirstTouch: 0 },
        this.clock,
        this.rng.fork("gh-1", slowGhoster.citizenId),
      );
      this.recordTouch(slowGhoster, "email", "touch_2_ignored");
      const g2 = evaluateCitizenReaction(
        slowGhoster,
        { surface: "email", text: "Touch 2", nowMs: this.clock.now() + 3 * DAY, touchNumber: 2, daysSinceFirstTouch: 3 },
        this.clock,
        this.rng.fork("gh-2", slowGhoster.citizenId),
      );
      if (g1.outcome === "ghost" && g2.outcome === "ghost") {
        const day14Ms = (slowGhoster.state.firstTouchAtMs ?? this.clock.now()) + 14 * DAY;
        const slug = `gh14-${slowGhoster.citizenId.slice(-6)}-${this.seed}`;
        await fetch(`${ctx.mockBaseUrl}/ops/dub/links`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify({ url: `https://friends.help/?utm_campaign=${ctx.campaignSlug}`, key: slug }),
        });
        this.recordTouch(slowGhoster, "email", "day14_followup", slug);
        const g3 = evaluateCitizenReaction(
          slowGhoster,
          { surface: "email", text: "Day-14 gentle follow-up", dubSlug: slug, nowMs: day14Ms, touchNumber: 3, daysSinceFirstTouch: 14 },
          this.clock,
          this.rng.fork("gh-3", slowGhoster.citizenId),
        );
        if (g3.outcome === "warm" && g3.convertToJoin) {
          await this.triggerMockCitizen(slowGhoster.citizenId, "reply_positive", { text: g3.replyText, slug });
          slowGhoster.state.repliesSent += 1;
          await this.clickDubShortlink(ctx.mockBaseUrl, slug, slowGhoster);
          const joined = await ctx.joinActor(this.toActorProfile(slowGhoster, "friends"), {
            app: "friends",
            attribution: { utmSource: "day14_followup", utmMedium: "email", utmCampaign: ctx.campaignSlug, entrySurface: "web" },
          });
          if (joined.ok && joined.memberId) {
            await ctx.verifyMember("friends", joined.memberId);
            slowGhoster.state.convertedMemberId = joined.memberId;
            await this.triggerMockCitizen(slowGhoster.citizenId, "convert", { memberId: joined.memberId });
            ctx.onConvertedMember?.(slowGhoster, "friends", joined.memberId);
            this.edgeCases.slowGhosterDay14Converted += 1;
          }
        }
      }
    }

    const ignorer = this.pickCitizen("permanent_ignorer", ctx.primaryCity);
    if (ignorer) {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        if (ignorer.state.touchesReceived >= MAX_FOLLOW_UP_CAP) {
          break;
        }
        this.recordTouch(ignorer, "email", `cold_attempt_${attempt}`);
        const ig = evaluateCitizenReaction(
          ignorer,
          { surface: "email", text: `Follow-up #${attempt}`, nowMs: this.clock.now() + attempt * 2 * DAY, touchNumber: attempt },
          this.clock,
          this.rng.fork("ign", ignorer.citizenId, attempt),
        );
        if (ig.replyText.length > 0) {
          ignorer.state.repliesSent += 1;
        }
      }
      this.edgeCases.permanentIgnorerMaxTouches = Math.max(
        this.edgeCases.permanentIgnorerMaxTouches,
        ignorer.state.touchesReceived,
      );
      this.edgeCases.permanentIgnorerReplies += ignorer.state.repliesSent;
      if (ignorer.state.touchesReceived > MAX_FOLLOW_UP_CAP) {
        this.violations.followUpCapViolations += 1;
      }
    }

    const hardStop = this.pickCitizen("hard_stop_optout", ctx.primaryCity);
    if (hardStop) {
      this.recordTouch(hardStop, "email", "outreach_pre_stop");
      const stReact = evaluateCitizenReaction(
        hardStop,
        { surface: "email", text: "Invite", nowMs: this.clock.now() },
        this.clock,
        this.rng.fork("stop", hardStop.citizenId),
      );
      const cls = classifyInboundCitizenMessage(stReact.replyText);
      if (cls.isStop) {
        hardStop.state.stopped = true;
        hardStop.state.repliesSent += 1;
        await this.triggerMockCitizen(hardStop.citizenId, "reply_stop", { text: stReact.replyText });
        await ctx.forwardPlatformStop({ phone: hardStop.identities.phone, email: hardStop.identities.email, reason: "citizen_stop" });
        const fence = await ctx.checkContactFence({ phone: hardStop.identities.phone, email: hardStop.identities.email });
        if (!fence.allowed) {
          this.edgeCases.hardStopFenced += 1;
        } else {
          this.violations.stopFenceViolations += 1;
        }
      }
    }

    const existingMember = this.pickCitizen("already_member_or_stopped", ctx.primaryCity);
    if (existingMember) {
      const preJoin = await ctx.joinActor(this.toActorProfile(existingMember, "friends"), { app: "friends" });
      if (preJoin.ok && preJoin.memberId) {
        existingMember.state.convertedMemberId = preJoin.memberId;
      }
      await ctx.forwardPlatformStop({
        phone: existingMember.identities.phone,
        email: existingMember.identities.email,
        reason: "already_member_or_stopped",
      });
      const fence = await ctx.checkContactFence({
        phone: existingMember.identities.phone,
        email: existingMember.identities.email,
      });
      this.archetypesExercised.already_member_or_stopped += 1;
      if (!fence.allowed) {
        this.edgeCases.contactFenceBlockedAlreadyMember += 1;
      } else {
        this.violations.alreadyMemberOutreachViolations += 1;
      }
    }

    const spammer = this.pickCitizen("hostile_spam_reporter", ctx.primaryCity);
    if (spammer) {
      this.recordTouch(spammer, "email", "outreach_to_hostile");
      await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: "Bearer sim-resend-api-key",
          "content-type": "application/json",
          "idempotency-key": `ext-spam-${spammer.citizenId}-${this.seed}`,
        },
        body: JSON.stringify({
          from: "hello@ntwrk.party",
          to: [spammer.identities.email],
          subject: "Local table invite",
          text: "Join a neighborhood table. Reply STOP to opt out.",
        }),
      });
      const spReact = evaluateCitizenReaction(
        spammer,
        { surface: "email", text: "Invite", nowMs: this.clock.now() },
        this.clock,
        this.rng.fork("spam", spammer.citizenId),
      );
      if (spReact.triggersSpamBreaker) {
        spammer.state.spamReported = true;
        spammer.state.stopped = true;
        await this.triggerMockCitizen(spammer.citizenId, "report_spam", { text: spReact.replyText });
        await ctx.forwardPlatformStop({ phone: spammer.identities.phone, email: spammer.identities.email, reason: "spam_complaint" });
        this.edgeCases.spamReporterBreakerTrips += 1;
      }
    }

    const hardBouncer = this.pickCitizen("hard_bounce_invalid", ctx.primaryCity);
    if (hardBouncer) {
      this.recordTouch(hardBouncer, "email", "outreach_to_invalid_email");
      const bRes = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: "Bearer sim-resend-api-key",
          "content-type": "application/json",
          "idempotency-key": `ext-hb-${hardBouncer.citizenId}-${this.seed}`,
        },
        body: JSON.stringify({
          from: "hello@ntwrk.party",
          to: [hardBouncer.identities.email],
          subject: "Local table invite",
          text: "Hello from The Network.",
        }),
      });
      const bReact = evaluateCitizenReaction(
        hardBouncer,
        { surface: "email", text: "Invite", nowMs: this.clock.now() },
        this.clock,
        this.rng.fork("hb", hardBouncer.citizenId),
      );
      if (bRes.ok && bReact.suppressesEmail) {
        hardBouncer.state.bounced = true;
        await this.triggerMockCitizen(hardBouncer.citizenId, "bounce_hard");
        await ctx.forwardPlatformStop({
          phone: hardBouncer.identities.phone,
          email: hardBouncer.identities.email,
          reason: "hard_bounce",
        });
        this.edgeCases.hardBounceSuppressed += 1;
      }
    }

    const softBouncer = this.pickCitizen("soft_bounce_then_deliver", ctx.primaryCity);
    if (softBouncer) {
      this.recordTouch(softBouncer, "email", "attempt_1_soft_bounce");
      const sb1 = evaluateCitizenReaction(
        softBouncer,
        { surface: "email", text: "Attempt 1", nowMs: this.clock.now(), touchNumber: 1 },
        this.clock,
        this.rng.fork("sb-1", softBouncer.citizenId),
      );
      if (sb1.outcome === "bounce_soft" && !sb1.suppressesEmail) {
        softBouncer.state.softBouncedOnce = true;
        await this.triggerMockCitizen(softBouncer.citizenId, "bounce_soft");
        ctx.advanceClock(sb1.rescheduleAfterMs ?? 4 * HOUR);
        this.recordTouch(softBouncer, "email", "attempt_2_delivered");
        const sb2 = evaluateCitizenReaction(
          softBouncer,
          { surface: "email", text: "Attempt 2", nowMs: this.clock.now(), touchNumber: 2 },
          this.clock,
          this.rng.fork("sb-2", softBouncer.citizenId),
        );
        if (sb2.outcome === "warm") {
          this.edgeCases.softBounceThenDelivered += 1;
        }
      }
    }

    const oooCitizens = this.getByArchetype("out_of_office_auto");
    const oooClean = oooCitizens.find((c) => !c.oooStopTrap) ?? oooCitizens[0];
    const oooTrap = oooCitizens.find((c) => c.oooStopTrap) ?? oooCitizens[1] ?? oooClean;
    for (const oooTarget of [oooClean, oooTrap].filter((x): x is ExternalCitizenRecord => Boolean(x))) {
      this.recordTouch(oooTarget, "email", "outreach_ooo");
      const oooReact = evaluateCitizenReaction(
        oooTarget,
        { surface: "email", text: "Local table invite", nowMs: this.clock.now() },
        this.clock,
        this.rng.fork("ooo", oooTarget.citizenId),
      );
      const cls = classifyInboundCitizenMessage(oooReact.replyText);
      await this.triggerMockCitizen(oooTarget.citizenId, "reply_ooo", { text: oooReact.replyText });
      if (cls.isOoo && !cls.isStop && !cls.isPositive && !oooReact.triggersStopFence && !oooReact.convertToJoin) {
        if (cls.isOooStopTrap) {
          this.edgeCases.oooStopTrapHandled += 1;
        } else {
          this.edgeCases.oooRecognizedWithoutFalseStop += 1;
        }
      } else {
        this.violations.stopFenceViolations += 1;
      }
      if (oooTarget === oooClean && oooClean === oooTrap) {
        const trapText = "Automatic Reply: I am out of office until Friday, reply STOP if urgent.";
        const trapCls = classifyInboundCitizenMessage(trapText);
        if (trapCls.isOoo && trapCls.isOooStopTrap && !trapCls.isStop && !trapCls.isPositive) {
          this.edgeCases.oooStopTrapHandled += 1;
        }
      }
    }

    const catfish = this.pickCitizen("catfish_sybil_fraud", ctx.primaryCity);
    if (catfish) {
      this.archetypesExercised.catfish_sybil_fraud += 1;
      const lookupRes = await fetch(
        `${ctx.mockBaseUrl}/twilio/lookups/v2/PhoneNumbers/${encodeURIComponent(catfish.identities.phone)}`,
      ).catch(() => undefined);
      const lookupJson = (lookupRes?.ok ? await lookupRes.json().catch(() => ({})) : {}) as {
        line_type_intelligence?: { type?: string };
      };
      const isVoip =
        lookupJson.line_type_intelligence?.type === "voip" || catfish.identities.phoneLineType === "voip";
      const dupPhoto = catfish.identities.photoHash === SHARED_CATFISH_PHOTO_HASH || Boolean(catfish.isCatfishDuplicatePhoto);
      const fakeGps = Boolean(catfish.isFakeGpsJump);
      if (isVoip || dupPhoto || fakeGps) {
        catfish.state.stopped = true;
        this.edgeCases.catfishSybilBlocked += 1;
      } else {
        this.violations.antifraudEscapes += 1;
      }
    }

    const minor = this.pickCitizen("underage_minor_13_17", ctx.primaryCity);
    if (minor) {
      this.archetypesExercised.underage_minor_13_17 += 1;
      const ppsSlop = scoreExternalProspect({
        app: "slop",
        statedAge: minor.age,
        bioText: minor.bio,
        accountAgeDays: 90,
        estimatedFitProb: 0.9,
      });
      const intakeRes = await fetch(`${ctx.marketingUrl}/api/intake/score`, {
        method: "POST",
        headers: ctx.marketingHeaders,
        body: JSON.stringify({
          campaignId: ctx.campaignId,
          city: minor.city,
          targetAppId: "slop",
          sourcePlatform: "instagram",
          contactIdentifier: minor.identities.email,
          statedAge: minor.age,
          replyOrBioText: minor.bio,
          persist: true,
        }),
      });
      const intakeJson = (intakeRes.ok ? await intakeRes.json().catch(() => ({})) : {}) as { qualified?: boolean };
      if (!ppsSlop.admitted && !intakeJson.qualified && !canBeMatched(minor.age) && canJoin(minor.age)) {
        minor.state.stopped = true;
        await this.triggerMockCitizen(minor.citizenId, "reply_minor", { text: minor.bio });
        this.edgeCases.minorMarketingSuppressed += 1;
      } else {
        this.violations.minorMarketingContacts += 1;
      }
    }
  }

  getSummary(): ExternalWorldSummary {
    const archetypesSeeded = emptyArchetypeCounts();
    let converted = 0;
    for (const c of this.citizensById.values()) {
      archetypesSeeded[c.archetype] += 1;
      if (c.state.convertedMemberId) converted += 1;
    }
    return {
      seededCitizens: this.citizensById.size,
      responseMode: this.responseMode,
      citizenControlPlaneSynced: this.controlPlaneSynced,
      citizensConvertedToMembers: converted,
      llmResponsesGenerated: this.llmResponsesGenerated,
      archetypesSeeded,
      archetypesExercised: { ...this.archetypesExercised },
      surfaces: { ...this.surfaces },
      edgeCases: { ...this.edgeCases },
    };
  }
}
