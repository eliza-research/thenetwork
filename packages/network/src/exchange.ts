import { createHash, randomBytes } from "node:crypto";
import {
  checkChildcareOrRideshareBoundary,
  checkExchangeContraband,
  checkFhaCompliance,
  DAY,
  exchangeAgeAllowed,
  exchangeCommandAllowed,
  exchangeContactRequiresReview,
  exchangeGenderPrefAllowed,
  exchangeHousingPricePlausible,
  exchangeListingAllowedForTier,
  exchangeMaxRenewals,
  exchangePriceAllowed,
  exchangeRenewalAllowed,
  exchangeSidesCompatible,
  exchangeSubCategoryRefused,
  extractTagsDeterministic,
  findNeighborhood,
  getCity,
  HOUR,
  resolveCity,
  toSpecExchangeCategory,
  toSpecExchangeMode,
  toSpecExchangeSide,
  toSpecExchangeSubCategory,
  type City,
  type ExchangeCategory,
  type ExchangeItem,
  type ExchangeItemStatus,
  type ExchangeMode,
  type ExchangeSide,
  type ExchangeSubCategory,
  type FhaComplianceResult,
  type SafeBoundaryResult,
} from "@thenetwork/core";
import type { QualityBand } from "@thenetwork/core/rules/qualityAndLeague";

export {
  checkChildcareOrRideshareBoundary,
  checkExchangeContraband,
  checkFhaCompliance,
  exchangeAgeAllowed,
  exchangeCommandAllowed,
  exchangeContactRequiresReview,
  exchangeGenderPrefAllowed,
  exchangeHousingPricePlausible,
  exchangeListingAllowedForTier,
  exchangeMaxRenewals,
  exchangePriceAllowed,
  exchangeRenewalAllowed,
  exchangeSidesCompatible,
  exchangeSubCategoryRefused,
};

const REF_ALPHABET = "ABCDEFGHIJKLMNOP";
export const EXCHANGE_REF_RE = /^EX-[A-P]{12}$/;

export function encodeExchangeRef(hex12: string): string {
  const clean = hex12.toLowerCase().replace(/[^0-9a-f]/g, "").padEnd(12, "0").slice(0, 12);
  return `EX-${Array.from(clean, ch => REF_ALPHABET[Number.parseInt(ch, 16)]!).join("")}`;
}

export function deterministicExchangeRef(memberId: string, key: string): string {
  const digest = createHash("sha256").update(JSON.stringify(["ntwrk", "exchange", memberId, key])).digest("hex");
  return encodeExchangeRef(digest.slice(0, 12));
}

export function newExchangeRef(): string {
  return encodeExchangeRef(randomBytes(6).toString("hex"));
}

export function canonicalExchangeRef(raw: string): string | undefined {
  const upper = raw.trim().toUpperCase();
  return EXCHANGE_REF_RE.test(upper) ? upper : undefined;
}

export const EXCHANGE_TTL_MS: Readonly<Record<ExchangeSubCategory, number>> = {
  housing_apt: 30 * DAY,
  housing_room_shared: 30 * DAY,
  housing_roommate_search: 45 * DAY,
  housing_sublet: 21 * DAY,
  housing_swap: 30 * DAY,
  housing_parking: 30 * DAY,
  items_general: 14 * DAY,
  items_free: 72 * HOUR,
  items_tickets: 14 * DAY,
  services_general: 30 * DAY,
  rentals_gear: 30 * DAY,
  rentals_space: 30 * DAY,
  community_adult: 14 * DAY,
  childcare_refused: 0,
  rideshare_refused: 0,
};

export function defaultExchangeTtlMs(subCategory: ExchangeSubCategory, mode: ExchangeMode): number {
  if (mode === "free" && subCategory === "items_general") return 72 * HOUR;
  if (mode === "iso") return 30 * DAY;
  return EXCHANGE_TTL_MS[subCategory] || 14 * DAY;
}

export function exchangeItemExpired(item: Pick<ExchangeItem, "status" | "expiresAt">, now: number): boolean {
  return item.status === "expired" || item.expiresAt <= now;
}

export function canRenewExchangeItem(
  item: Pick<ExchangeItem, "status" | "renewalCount">,
): boolean {
  const isActiveOrExpired = item.status === "active" || item.status === "expired";
  const safetyRemoved = item.status === "removed_safety";
  return exchangeRenewalAllowed(item.renewalCount, isActiveOrExpired, safetyRemoved);
}

export function requiresPrivateAddressVault(subCategory: ExchangeSubCategory): boolean {
  return (
    subCategory === "housing_apt" ||
    subCategory === "housing_room_shared" ||
    subCategory === "housing_sublet" ||
    subCategory === "housing_swap" ||
    subCategory === "housing_parking" ||
    subCategory === "services_general" ||
    subCategory === "community_adult"
  );
}

export interface ParsedExchangeDraft {
  readonly side: ExchangeSide;
  readonly category: ExchangeCategory;
  readonly subCategory: ExchangeSubCategory;
  readonly mode: ExchangeMode;
  readonly title: string;
  readonly summary: string;
  readonly city: City;
  readonly neighborhood?: string;
  readonly priceCents: number | null;
  readonly tags: readonly string[];
  readonly sharedRoommateGenderPref: string | null;
  readonly ttlMs: number;
}

export type ExchangeLifecycleAction = "pause" | "resume" | "close" | "keep" | "publish";

export type ExchangeCommand =
  | { readonly kind: "list_mine" }
  | {
      readonly kind: ExchangeLifecycleAction;
      readonly ref?: string;
      readonly index?: number;
      readonly query?: string;
    }
  | { readonly kind: "create"; readonly draft: ParsedExchangeDraft };

export type ExchangeTargetResolution<T extends Pick<ExchangeItem, "ref" | "title" | "subCategory">> =
  | { readonly ok: true; readonly item: T }
  | { readonly ok: false; readonly reason: "not_found" | "ambiguous"; readonly matches?: readonly T[] };

export function resolveMemberExchangeTarget<T extends Pick<ExchangeItem, "ref" | "title" | "subCategory">>(
  items: readonly T[],
  cmd: { readonly ref?: string; readonly index?: number; readonly query?: string },
): ExchangeTargetResolution<T> {
  if (cmd.ref) {
    const exact = items.find(i => i.ref === cmd.ref);
    return exact ? { ok: true, item: exact } : { ok: false, reason: "not_found" };
  }
  if (cmd.index !== undefined) {
    const picked = items[cmd.index - 1];
    return picked ? { ok: true, item: picked } : { ok: false, reason: "not_found" };
  }
  const fold = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  const q = fold(cmd.query?.trim() ?? "");
  if (!q) return { ok: false, reason: "not_found" };
  const tokens = q.split(/[^a-z0-9]+/).filter(t => t.length >= 2);
  if (!tokens.length) return { ok: false, reason: "not_found" };
  const matches = items.filter(item => {
    const words = new Set(
      fold(`${item.title} ${item.subCategory.replace(/_/g, " ")}`).split(/[^a-z0-9]+/).filter(Boolean),
    );
    return tokens.every(tok =>
      words.has(tok) || words.has(`${tok}s`) || words.has(`${tok}es`)
      || (tok.endsWith("y") && words.has(`${tok.slice(0, -1)}ies`))
      || (tok.endsWith("ies") && words.has(`${tok.slice(0, -3)}y`))
      || (tok.endsWith("es") && words.has(tok.slice(0, -2)))
      || (tok.endsWith("s") && words.has(tok.slice(0, -1))));
  });
  if (matches.length === 1) return { ok: true, item: matches[0]! };
  if (matches.length > 1) return { ok: false, reason: "ambiguous", matches };
  return { ok: false, reason: "not_found" };
}

export interface ExchangeSafetyEvent {
  readonly eventType: "safety:discriminatory_request" | "safety:exchange_contraband" | "safety:exchange_boundary_refused";
  readonly violations: readonly string[];
  readonly category?: ExchangeCategory;
  readonly subCategory?: ExchangeSubCategory;
}

export type ExchangeParseResult =
  | { readonly kind: "none" }
  | { readonly kind: "command"; readonly command: ExchangeCommand }
  | {
      readonly kind: "refused";
      readonly reason:
        | "adults_only"
        | "thread_command_only"
        | "childcare_refused"
        | "rideshare_refused"
        | "fha_violation"
        | "contraband"
        | "price_invalid"
        | "price_outlier_scam"
        | "gender_pref_not_allowed"
        | "sub_category_refused";
      readonly message: string;
      readonly boundary?: SafeBoundaryResult & { readonly blocked: true };
      readonly fha?: FhaComplianceResult;
      readonly safetyEvent?: ExchangeSafetyEvent;
    };

export interface ExchangeParseContext {
  readonly age: number;
  readonly source: string;
  readonly defaultCity: City;
}

const CREATE_PREFIX_RE = /^(?:(?:list|post|offer(?:ing)?|sell(?:ing)?|giving away|free|iso|in search of|looking for|wanted|swap(?:ping)?|barter|trade|spare seat|spare ticket|extra ticket|rent(?:ing)?\s+(?:out|my|our)|borrow(?:ing)?|sublet(?:ting)?|roommate)\b)/i;
const NATURAL_OFFER_RE = /\b(?:(?:i'?m|i\s+am|im)\s+an?\s+(?:photographer|videographer|tutor|handyman|designer|developer|barber|trainer|chef|dj|cleaner|mover|electrician|plumber|mechanic|coach|stylist|tailor|carpenter|painter)\s+(?:selling|offering|available\s+for|booking)\b|(?:i'?m|i\s+am|im)\s+(?:selling|offering|renting\s+out|subletting|giving\s+away)\s+(?:my\s+|a\s+|an\s+|some\s+)?[a-z])/i;
const FREE_DAY = "(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?s?|weekends?|weekdays?";
const FREE_TIME = `(?:now|rn|today|tonight|tomorrow|tmrw|tmr|later|anytime|after|before|until|till|${FREE_DAY}|mornings|afternoons|evenings|nights|(?:this|next|most|all|any|every)\\s+(?:${FREE_DAY}|(?:morning|afternoon|evening|night|day|week)s?|time)|(?:at|around|from)\\s+\\d|on\\s+(?:${FREE_DAY}|the\\s+weekend)|in\\s+the\\s+(?:morning|afternoon|evening)|in\\s+(?:an?\\s+(?:hour|bit|sec|min(?:ute)?)|(?:a\\s+)?(?:few|couple)(?:\\s+(?:of\\s+)?(?:minutes|mins|hours|hrs))?|\\d{1,3}\\s*(?:minutes?|mins?|hours?|hrs?))|\\d{1,2}(?::[0-5]\\d)?\\s*(?:am|pm)|\\d{1,2}:[0-5]\\d)\\b`;
const FREE_TAIL_TIME = `(?:\\s+(?:\\d{1,2}(?::[0-5]\\d)?\\s*(?:am|pm)?|${FREE_DAY}|(?:morning|afternoon|evening|night|day|week)s?|and|or|&|ish|too|again|lol|rn|now|today|tonight|tomorrow|tmrw|work|this|next|all|after|before|until|till|at|on|the|in|an?|hours?|mins?|minutes|bit|few))*`;
const FREE_TIME_REPLY_RE = new RegExp(`^free(?:\\s*[.!?]*$|\\s+${FREE_TIME}${FREE_TAIL_TIME}\\s*[.!?]*$)`, "i");
const SPARE_SEAT_RE = /\b(?:spare\s+(?:seat|ticket)|extra\s+(?:seat|ticket)|plus[\s-]?one|face\s+value\s+ticket)\b/i;
const SWAP_RE = /\b(?:swap(?:ping)?|barter(?:ing)?|trade\s+(?:my|for)|skill\s+swap|house\s+swap|apartment\s+swap)\b/i;
const ISO_RE = /^(?:iso\b|in\s+search\s+of\b|wanted\b|looking\s+for\b|looking\s+to\s+(?:borrow|rent)\b|rent(?:ing)?\s+(?:a|an|the|some)\b|borrow(?:ing)?\b|need\s+(?:a|an|some)\b|anyone\s+(?:selling|giving|renting|have|got)\b)/i;
const QUESTION_TO_AGENT_RE = /^(?:can|could|would|will|do|does|did|is|are|where|how|what|why|when|should|may)\b(?!\s+(?:anyone|anybody|someone|somebody)\b)[^.!?\n]*\?[\s?!]*$/i;
const QUESTION_COURTESY_TAIL_RE = /\s+(?:thanks|thank you)(?:\s+(?:so much|very much|a lot|in advance))?[.!]*$/i;
const HOUSING_OFFERING_CUE_RE = /\b(?:(?:my|our)\s+(?:spare|extra)\s+(?:bedroom|room)|(?:spare|extra)\s+(?:bedroom|room)\s+in\s+(?:my|our)\s+(?:apartment|apt|flat|house|place|home)|(?:shared\s+)?room\s+in\s+(?:my|our)\s+(?:apartment|apt|flat|house|place|home)|share\s+(?:my|our)\s+(?:apartment|apt|flat|house|place|home)|(?:sublet|sublease)\s+(?:my|our)\b|(?:tenant|renter|subletter|roommate|housemate)\s+for\s+(?:my|our)\s+(?:apartment|apt|flat|house|place|home|spare|extra|shared\s+room|room|bedroom|lease))\b/gi;
const NEGATED_CUE_PREFIX_RE = /\b(?:no|not|never|without|don'?t|do\s+not|doesn'?t|isn'?t|aren'?t)\s+(?:\w+\s+){0,4}$/i;

function hasHousingOfferingCue(raw: string): boolean {
  for (const match of raw.matchAll(HOUSING_OFFERING_CUE_RE)) {
    const clause = raw.slice(0, match.index).split(/[,;:]/).pop() ?? "";
    if (!NEGATED_CUE_PREFIX_RE.test(clause)) return true;
  }
  return false;
}

const FREE_RE = /(?:\b(?:(?<!-)free\b(?!\s+(?:delivery|parking|wi-?fi|breakfast|shipping|weights?)\b)|giving\s+away|curb\s+alert|no\s+charge)|^[^$]*\$\s*0(?:\.0{1,2})?(?![.,]\d)\b)/i;
const FREE_PERK_RE = /\b(?<!-)free\s+(?:delivery|parking|wi-?fi|breakfast|shipping)\b/i;
const SPLIT_COST_RE = /\b(?:split(?:ting)?\s+(?:the\s+)?(?:cost|court|studio|space|block|tab|rental)|group\s+buy)\b/i;
const PRICE_AMOUNT = String.raw`\d+(?:,\d{3})*(?:\.\d{1,2})?|\.\d{1,2}`;
const PRICE_RE = new RegExp(String.raw`\$\s*(${PRICE_AMOUNT})(k)?(?![.,]\d)\b|(?<![\w$.,+-])(${PRICE_AMOUNT})\s+dollars?\b`, "i");
const MAX_EXCHANGE_PRICE_CENTS = 2_147_483_647;
const SHARED_GENDER_PREF_RE = /\b(?:(?:female|women|woman)\s+(?:roommate|housemate|only)|(?:male|men|man)\s+(?:roommate|housemate|only)|same[- ]gender\s+(?:roommate|housemate))\b/i;
const VERB_DAY = "(?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tonight|tomorrow";
const VERB_USE_RE = new RegExp(`^(?:(?:list|post|sell|wanted|offer|free|borrow)\\s+(?:(?:it|me|you|them|us|him)\\b|(?:this|that|her)(?:\\s+(?:in|on|for)\\b|\\s*[?.!]*$))|wanted\\s+(?:this|that|her)\\s+to\\b|(?:free|wanted|swap(?:ping)?|offer(?:ing)?|sell|post)\\s+to\\s+(?!(?:a|an|the|any|anyone|anybody|someone|somebody|whoever|good|take|collect|pick|buy|rent|borrow|purchase|adopt|sell|lease|sublet|trade|swap|give)\\b)|(?:swap|trade)\\s+(?:(?:for|to)\\s+)?(?:${VERB_DAY})(?:\\s+(?:for|to)\\s+(?:${VERB_DAY}))?\\s*(?:[?.!,]|$))`, "i");

function isFreeListing(text: string, priceCents: number | null): boolean {
  // A perk noun after "free" (free delivery/parking/...) only reads as a
  // perk when the offer carries its own price; unpriced, the noun can be
  // the item itself (free parking spot, free shipping boxes).
  return priceCents === 0 || FREE_RE.test(text) || (priceCents === null && FREE_PERK_RE.test(text) && !/\$\s*[\d.]/.test(text) && !/\b(?:sell(?:ing)?|for\s+sale)\b/i.test(text));
}

function parsePriceCents(text: string): number | null {
  const match = PRICE_RE.exec(text);
  if (!match) return null;
  const raw = Number((match[1] ?? match[3]!).replaceAll(",", ""));
  if (!Number.isFinite(raw) || raw < 0) return null;
  return Math.round(raw * (match[2] ? 100_000 : 100));
}

function classifyCategoryAndSub(text: string, isSpareSeat: boolean, isSwap: boolean, isFree: boolean): {
  category: ExchangeCategory;
  subCategory: ExchangeSubCategory;
} {
  const lower = text.toLowerCase();
  if (isSpareSeat || /\b(?:tickets?|concert\s+pass|festival\s+pass|spare\s+seat)\b/.test(lower)) {
    return { category: "items", subCategory: "items_tickets" };
  }
  if (/\b(?:house\s+swap|apartment\s+swap|home\s+swap)\b/.test(lower)) {
    return { category: "housing", subCategory: "housing_swap" };
  }
  if (/\b(?:roommate|housemate|co-?search|looking\s+for\s+a?\s*roommate)\b/.test(lower)) {
    return { category: "housing", subCategory: "housing_roommate_search" };
  }
  if (/\b(?:shared\s+room|room\s+in\s+(?:my|our|a)\s+(?:apt|apartment|flat|house)|spare\s+bedroom|private\s+room\s+in)\b/.test(lower)) {
    return { category: "housing", subCategory: "housing_room_shared" };
  }
  if (/\b(?:sublet|sublease|short[- ]term\s+(?:stay|lease|apt|apartment))\b/.test(lower)) {
    return { category: "housing", subCategory: "housing_sublet" };
  }
  if (/\b(?:parking\s+spot|garage\s+spot|storage\s+(?:unit|space))\b/.test(lower)) {
    return { category: "housing", subCategory: "housing_parking" };
  }
  if (/\b(?:apartment|1br|2br|studio\s+apt|lease\s+takeover|flat\s+for\s+rent|condo\s+for\s+rent)\b/.test(lower)) {
    return { category: "housing", subCategory: "housing_apt" };
  }
  if (/\b(?:rehearsal\s+space|photo\s+studio|recording\s+studio|court\s+time|tennis\s+court|makerspace|event\s+space)\b/.test(lower)) {
    return { category: "rentals", subCategory: "rentals_space" };
  }
  if (/\b(?:borrow|lend(?:ing)?|rent(?:ing)?\s+(?:a|my|out)|tool\s+library)\b/.test(lower)
    || (!/\b(?:sell|selling|for\s+sale)\b/.test(lower)
      && /\b(?:camera\s+lens|projector|camping\s+gear|crash\s+pad|pa\s+system|drill|ladder)\b/.test(lower))) {
    return { category: "rentals", subCategory: "rentals_gear" };
  }
  if (/\b(?:pet[- ]?sit(?:ting)?|house[- ]?sit(?:ting)?|cat[- ]?sit(?:ting)?|dog[- ]?sit(?:ting)?|water\s+(?:my|our)\s+plants)\b/.test(lower)) {
    return { category: "community_adult", subCategory: "community_adult" };
  }
  if (/\b(?:handyman|moving\s+help|furniture\s+assembly|tutor(?:ing)?|lessons?|bike\s+repair|photo\s*shoot|portraits?|headshots?|photographer|photography|web\s+help|web\s+design|skill\s+swap)\b/.test(lower)) {
    return { category: "services", subCategory: "services_general" };
  }
  if (isFree && !isSwap) {
    return { category: "items", subCategory: "items_free" };
  }
  return { category: "items", subCategory: "items_general" };
}

function extractGenderPref(text: string): string | null {
  const match = SHARED_GENDER_PREF_RE.exec(text);
  if (!match) return null;
  const lower = match[0].toLowerCase();
  if (/female|women|woman/.test(lower)) return "women";
  if (/male|men|man/.test(lower)) return "men";
  return "same_gender";
}

function inferCityAndNeighborhood(text: string, defaultCity: City): { city: City; neighborhood?: string } {
  const resolved = resolveCity(text);
  const city = (resolved && getCity(resolved) ? resolved : defaultCity) as City;
  const spec = getCity(city);
  if (!spec) return { city };
  const direct = findNeighborhood(city, text);
  if (direct) return { city, neighborhood: direct.name };
  const lower = text.toLowerCase();
  for (const hood of spec.neighborhoods) {
    for (const alias of hood.aliases) {
      if (alias.length === 3 && new RegExp(`\\b${alias.toLowerCase()}\\b`).test(lower)) {
        return { city, neighborhood: hood.name };
      }
    }
  }
  return { city };
}

export function parseExchangeCommand(text: string, ctx: ExchangeParseContext): ExchangeParseResult {
  const message = text.normalize("NFKC").trim().replace(/\s+/g, " ");
  const raw = message.replace(/[‘’]/g, "'");
  if (!raw) return { kind: "none" };

  const command = raw
    .replace(/^(?:please|(?:thanks|thank you)(?: (?:so much|very much|a lot))?)[, ]+/i, "")
    .replace(/[, ]+(?:please|(?:thanks|thank you)(?: (?:so much|very much|a lot))?)([.!?]?)$/i, "$1");

  if (/^(?:my|(?:list|show)(?:\s+my)?)\s+(?:local\s+)?(?:exchange\s+)?listings[.!?]?$/i.test(command)) {
    if (!exchangeCommandAllowed(ctx.source)) {
      return {
        kind: "refused",
        reason: "thread_command_only",
        message: "Local exchange commands must be sent directly in your message thread.",
      };
    }
    if (!exchangeAgeAllowed(ctx.age)) {
      return {
        kind: "refused",
        reason: "adults_only",
        message: "Local exchange and rentals are for adults 18+. I can still help you find all-ages public events, classes, or group activities.",
      };
    }
    return { kind: "command", command: { kind: "list_mine" } };
  }

  const lifecycle = /^(pause|resume|unpause|close|take\s+down|remove|delete|cancel|keep|renew|publish|confirm)\s+(?:(?:my|the)\s+)?(?:(?:listing|draft)\s+)?(EX-[A-Pa-p]{12})[.!]?$/i.exec(command);
  const normalizeAction = (verb: string): ExchangeLifecycleAction => {
    const v = verb.toLowerCase().replace(/\s+/g, " ");
    if (v === "unpause") return "resume";
    if (v === "take down" || v === "remove" || v === "delete" || v === "cancel") return "close";
    if (v === "renew") return "keep";
    if (v === "confirm") return "publish";
    return v as ExchangeLifecycleAction;
  };
  const guardLifecycle = (): ExchangeParseResult | null => {
    if (!exchangeCommandAllowed(ctx.source)) {
      return {
        kind: "refused",
        reason: "thread_command_only",
        message: "Local exchange commands must be sent directly in your message thread.",
      };
    }
    if (!exchangeAgeAllowed(ctx.age)) {
      return {
        kind: "refused",
        reason: "adults_only",
        message: "Local exchange and rentals are for adults 18+. I can still help you find all-ages public events, classes, or group activities.",
      };
    }
    return null;
  };
  if (lifecycle) {
    const denied = guardLifecycle();
    if (denied) return denied;
    const action = normalizeAction(lifecycle[1]!);
    const ref = canonicalExchangeRef(lifecycle[2]!);
    if (!ref) return { kind: "none" };
    return { kind: "command", command: { kind: action, ref } };
  }

  const indexLifecycle = /^(pause|resume|unpause|close|take\s+down|remove|delete|cancel|keep|renew|publish|confirm)\s+(?:(?:my|the)\s+)?(?:(?:listing|draft)\s+)?#?(\d{1,2})[.!]?$/i.exec(command);
  if (indexLifecycle) {
    const idx = Number(indexLifecycle[2]);
    if (Number.isInteger(idx) && idx >= 1 && idx <= 20) {
      const denied = guardLifecycle();
      if (denied) return denied;
      return { kind: "command", command: { kind: normalizeAction(indexLifecycle[1]!), index: idx } };
    }
  }

  // An ordinal position ("pause the second listing", "close the 3rd draft") names the
  // same listing its digit does, like the standing-intent ordinal positions.
  const ordinalLifecycle = /^(pause|resume|unpause|close|take\s+down|remove|delete|cancel|keep|renew|publish|confirm)\s+(?:(?:my|the)\s+)?(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|\d{1,2}(?:st|nd|rd|th))\s+(?:listing|post|draft)[.!]?$/i.exec(command);
  if (ordinalLifecycle) {
    const ordinalWords: Record<string, number> = {
      first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8,
      ninth: 9, tenth: 10, eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14,
      fifteenth: 15, sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20,
    };
    const token = ordinalLifecycle[2]!.toLowerCase();
    const numeric = /^(\d{1,2})(st|nd|rd|th)$/.exec(token);
    const idx = numeric ? Number(numeric[1]) : ordinalWords[token]!;
    const suffix = idx % 100 >= 11 && idx % 100 <= 13 ? "th"
      : idx % 10 === 1 ? "st" : idx % 10 === 2 ? "nd" : idx % 10 === 3 ? "rd" : "th";
    if (idx >= 1 && idx <= 20 && (!numeric || numeric[2] === suffix)) {
      const denied = guardLifecycle();
      if (denied) return denied;
      return { kind: "command", command: { kind: normalizeAction(ordinalLifecycle[1]!), index: idx } };
    }
  }

  const naturalLifecycle = /^(pause|resume|unpause|close|take\s+down|remove|delete|cancel|keep|renew|publish|confirm)\s+(?:(?:my|the)\s+)?([a-z0-9][a-z0-9 '&/-]{1,40}?)\s+(?:listing|post|draft)[.!]?$/i.exec(command);
  if (naturalLifecycle) {
    const query = naturalLifecycle[2]!.trim();
    if (query.length >= 2) {
      const denied = guardLifecycle();
      if (denied) return denied;
      return { kind: "command", command: { kind: normalizeAction(naturalLifecycle[1]!), query } };
    }
  }

  const boundary = checkChildcareOrRideshareBoundary(raw, ctx.defaultCity);
  if (boundary.blocked) {
    return {
      kind: "refused",
      reason: boundary.kind === "childcare" ? "childcare_refused" : "rideshare_refused",
      message: boundary.message,
      boundary,
      safetyEvent: {
        eventType: "safety:exchange_boundary_refused",
        violations: [boundary.subCategory],
        subCategory: boundary.subCategory,
      },
    };
  }

  if (QUESTION_TO_AGENT_RE.test(raw.replace(QUESTION_COURTESY_TAIL_RE, ""))) return { kind: "none" };

  if ((!CREATE_PREFIX_RE.test(raw) || FREE_TIME_REPLY_RE.test(raw)) && !NATURAL_OFFER_RE.test(raw) && !SPARE_SEAT_RE.test(raw) && !SWAP_RE.test(raw) && !ISO_RE.test(raw)) {
    return { kind: "none" };
  }

  const parsedPrice = parsePriceCents(raw);
  if (VERB_USE_RE.test(raw) && parsedPrice === null) return { kind: "none" };

  if (!exchangeCommandAllowed(ctx.source)) {
    return {
      kind: "refused",
      reason: "thread_command_only",
      message: "Local exchange listings can only be created or updated directly in your message thread.",
    };
  }

  if (!exchangeAgeAllowed(ctx.age)) {
    return {
      kind: "refused",
      reason: "adults_only",
      message: "Local exchange and rentals are for adults 18+. I can still help you find all-ages public events, classes, or group activities.",
    };
  }

  const contraband = checkExchangeContraband(raw);
  if (!contraband.ok) {
    return {
      kind: "refused",
      reason: "contraband",
      message: "We cannot post that item or service on The Network.",
      safetyEvent: {
        eventType: "safety:exchange_contraband",
        violations: contraband.reasons,
      },
    };
  }

  const isSpareSeat = SPARE_SEAT_RE.test(raw);
  const isSwap = SWAP_RE.test(raw);
  const isIso = ISO_RE.test(raw);
  const isFree = isFreeListing(raw, parsedPrice);
  const isSplit = SPLIT_COST_RE.test(raw);

  const { category, subCategory } = classifyCategoryAndSub(raw, isSpareSeat, isSwap, isFree);
  if (exchangeSubCategoryRefused(toSpecExchangeSubCategory(subCategory))) {
    return {
      kind: "refused",
      reason: "sub_category_refused",
      message: "That category is not supported on The Network.",
    };
  }

  const fha = checkFhaCompliance(raw, subCategory);
  if (category === "housing" && !fha.ok) {
    return {
      kind: "refused",
      reason: "fha_violation",
      message: "Housing listings must comply with Fair Housing rules and cannot include protected-class preferences or exclusions.",
      fha,
      safetyEvent: {
        eventType: "safety:discriminatory_request",
        violations: fha.violations,
        category,
        subCategory,
      },
    };
  }

  const sharedRoommateGenderPref = extractGenderPref(raw);
  if (sharedRoommateGenderPref !== null && !exchangeGenderPrefAllowed(toSpecExchangeSubCategory(subCategory))) {
    return {
      kind: "refused",
      reason: "gender_pref_not_allowed",
      message: "Gender preferences are only permitted for shared-living room or roommate listings.",
      safetyEvent: {
        eventType: "safety:discriminatory_request",
        violations: ["fha_gender_non_shared_living"],
        category,
        subCategory,
      },
    };
  }

  const isHousingOffering = category === "housing" && hasHousingOfferingCue(raw);
  const side: ExchangeSide = isIso && !isHousingOffering ? "seeking" : "offering";
  const mode: ExchangeMode = isSwap
    ? "swap"
    : isSplit
      ? "split_cost"
      : isFree
        ? "free"
        : isIso && !isHousingOffering
          ? "iso"
          : "paid_in_person";

  const priceCents = mode === "free" || mode === "swap" ? 0 : parsedPrice;
  if (priceCents !== null && !exchangePriceAllowed(toSpecExchangeMode(mode), priceCents)) {
    return {
      kind: "refused",
      reason: "price_invalid",
      message: "Free and swap listings must have a $0 price, and paid listings cannot have a negative price.",
    };
  }
  if (priceCents !== null && priceCents > MAX_EXCHANGE_PRICE_CENTS) {
    return {
      kind: "refused",
      reason: "price_invalid",
      message: "That price is above the largest amount a listing can store. Please enter a lower price.",
    };
  }

  const { city, neighborhood } = inferCityAndNeighborhood(raw, ctx.defaultCity);
  if (!exchangeHousingPricePlausible({ category, subCategory, mode, side, city, priceCents })) {
    return {
      kind: "refused",
      reason: "price_outlier_scam",
      message: "That housing price looks unusually low for this city and cannot be posted automatically. Please verify the monthly price or reach out to support.",
      safetyEvent: {
        eventType: "safety:exchange_contraband",
        violations: ["housing_price_below_city_floor"],
        category,
        subCategory,
      },
    };
  }
  const tagLane = category === "housing" ? "Housing" : "Exchange";
  const extracted = extractTagsDeterministic(raw, {
    lane: tagLane,
    isMinor: false,
  });
  const tags = [...new Set([
    ...extracted.tags.map(t => t.tagId),
    `exchange:${category}`,
    `exchange:${subCategory}`,
    ...(isSpareSeat ? ["event_type:spare_seat"] : []),
  ])].slice(0, 10);

  const cleanedTitle = message
    .replace(/^(?:list|post|iso|in\s+search\s+of|wanted|swap|barter)\s*[:,-]?\s*/i, "")
    .trim()
    .slice(0, 120);

  return {
    kind: "command",
    command: {
      kind: "create",
      draft: {
        side,
        category,
        subCategory,
        mode,
        title: cleanedTitle || message.slice(0, 120),
        summary: message.slice(0, 400),
        city,
        ...(neighborhood ? { neighborhood } : {}),
        priceCents,
        tags,
        sharedRoommateGenderPref,
        ttlMs: defaultExchangeTtlMs(subCategory, mode),
      },
    },
  };
}

export function validateExchangeTierEligibility(
  qualityBand: QualityBand,
  draft: Pick<ParsedExchangeDraft, "category" | "priceCents">,
  activeCount: number,
): { readonly allowed: boolean; readonly reason?: string } {
  const effectivePrice = draft.priceCents ?? 0;
  const ok = exchangeListingAllowedForTier(
    qualityBand,
    effectivePrice,
    toSpecExchangeCategory(draft.category),
    activeCount,
  );
  if (ok) return { allowed: true };
  if (qualityBand === "Q0Quarantine") {
    return { allowed: false, reason: "quality_quarantined" };
  }
  if (qualityBand === "Q1Probationary" && (draft.category === "housing" || draft.category === "rentals")) {
    return { allowed: false, reason: "probationary_category_restricted" };
  }
  return { allowed: false, reason: "tier_limit_or_price_exceeded" };
}

export function exchangeStatusLabel(status: ExchangeItemStatus): string {
  switch (status) {
    case "draft": return "draft";
    case "active": return "active";
    case "paused": return "paused";
    case "matched": return "matched";
    case "fulfilled": return "fulfilled";
    case "closed": return "closed";
    case "expired": return "expired";
    case "removed_safety": return "removed";
  }
}
