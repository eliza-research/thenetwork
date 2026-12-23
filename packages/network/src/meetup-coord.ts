import {
  ADULT_AGE,
  canBeMatched,
  canJoin,
  earliestDayKeyOf,
  evaluateArrivalRelaySafe,
  evaluateBackupPivotV2,
  evaluateNoShow,
  evaluateVenueQuarantine,
  formatBackupVenuePivot,
  isMinor,
  isNameOnlyVenueListing,
  isVenueAllAges,
  isVenueOpenAt,
  latestDayKeyOf,
  LeakGuard,
  MINUTE,
  quoteOpenByLength,
  shouldPivotToBackupV2,
  shouldQuarantineVenue,
  type AppId,
  type ArrivalState,
  type ArrivalUpdate,
  type City,
  type MeetupPhase,
  type MemberId,
  type Owned,
  type VenueRecord,
} from "@thenetwork/core";
import { groupAgeAllowed, rosterHasMinor, teenRosterMaximum } from "@thenetwork/core/rules/friendIntroAge";
import { meetupPhase } from "@thenetwork/core/rules/meetupCoordination";
import { RELAY_RULES } from "../../engine/src/relay.ts";
import { appearanceLeak } from "../../engine/src/packs/love/appearance.ts";
import { copy, whenPhrase } from "./copy.ts";
import { parseLateArrivalReport } from "./group-late-arrival.ts";
import { tzForCity } from "./outreach.ts";
import type { VenueManager } from "./venue-manager.ts";

const PRE_BRIEF_WIDE_START_MIN = -90;
const LATE_NOTICE_EARLY_START_MIN = -60;

export const arrivalDigestPrefix = "Arrival update: ";
export const noShowPingDeliveryPrefix = "meetup-no-show:";
export const noShowPingText = "Quick check: are you still able to make it? Let me know so I can update everyone.";

export function noShowPingDeliveryKey(meetupId: string, memberId: MemberId, revision = 0): string {
  return `${noShowPingDeliveryPrefix}${encodeURIComponent(meetupId)}:${encodeURIComponent(memberId)}:${revision}`;
}

export function deferredNoShowPingKey(meetup: MeetupCoordRecord, memberId: MemberId, revision: number, nowMs: number): string | undefined {
  if (meetup.closed || meetup.met || !meetup.noShowPingSent || meetup.waitingNotified || meetup.confirmed.length < 2
    || !meetup.arrivedIds.length || !meetup.confirmed.includes(memberId) || meetup.checkedInIds.includes(memberId)
    || evaluateMeetupPhase(nowMs, meetup.startMs, meetup.met) !== "active_arrival") return undefined;
  const arrivedAt = meetup.firstArrivedAtMs ?? meetup.startMs;
  if (evaluateNoShow(nowMs, arrivedAt, true, false, false, false) !== "ping_late"
    || evaluateNoShow(nowMs, arrivedAt, true, false, true, false) !== "none") return undefined;
  return `${noShowPingDeliveryKey(meetup.meetupId, memberId, revision)}:quiet:${encodeURIComponent(meetup.activeVenueId)}:${arrivedAt}`;
}

export function evaluateMeetupPhase(nowMs: number, startMs: number, allMet = false): MeetupPhase {
  if (allMet) return "closed";
  const deltaMin = Math.floor((nowMs - startMs) / MINUTE);
  if (deltaMin >= PRE_BRIEF_WIDE_START_MIN && deltaMin < -75) return "pre_brief";
  return meetupPhase(deltaMin) as MeetupPhase;
}

function canPivotBackup(
  reportedClosed: boolean,
  reportedFull: boolean,
  hasVerifiedBackup: boolean,
  nowMs: number,
  startMs: number,
  alreadyPivoted: boolean,
): boolean {
  const deltaMin = Math.floor((nowMs - startMs) / MINUTE);
  const effectiveNowMs = deltaMin >= PRE_BRIEF_WIDE_START_MIN && deltaMin < -75 ? startMs - 75 * MINUTE : nowMs;
  return evaluateBackupPivotV2(reportedClosed, reportedFull, hasVerifiedBackup, effectiveNowMs, startMs, alreadyPivoted);
}

export const GROUP_DIGEST_DEBOUNCE_MS = 75_000;

export interface MeetupPartyInfo {
  id: MemberId;
  firstName: string;
  lastName?: string;
  age: number | undefined;
  optedOut: boolean;
  confirmed: boolean;
  /** Exact birth date key (YYYYMMDD) from the platform age authority when known. */
  birthKey?: number;
  /** True only when the participant passes canonical `teenReady` checks. */
  teenReady?: boolean;
}

export interface ProvisionalNoShowEvent {
  readonly oppId: string;
  readonly missingMemberIds: readonly MemberId[];
  readonly arrivedMemberIds: readonly MemberId[];
  readonly at: number;
}

export interface MeetupCoordHost {
  venues: VenueManager;
  backupVenueForPivot?(id: string): VenueRecord | undefined;
  validateBackupVenue?(meetupId: string, venue: VenueRecord, nowMs: number): boolean;
  fallbackBackupVenue?(meetupId: string, nowMs: number): VenueRecord | undefined;
  onArrivalRecorded?(ev: {
    meetupId: string;
    memberId: MemberId;
    state: ArrivalState;
    etaMinutes?: number;
    safeOutfitCue?: string;
    backupVenueId?: string;
    at: number;
  }): void;
  party(meetupId: string, id: MemberId): MeetupPartyInfo | undefined;
  blocked(a: MemberId, b: MemberId): boolean;
  panicTriggered?(meetupId: string, senderId: MemberId, recipientId: MemberId): boolean;
  /** Optional canonical teen-friend roster gate (enforces 2-year gap, teen readiness, !teenStopped, <= 6 cap). */
  teenFriendRosterAllowed?(meetupId: string, participantIds: readonly MemberId[], atMs: number): boolean;
  /** Optional teen-intros-stopped check. */
  teenStopped?(): boolean;
  privateFacts(): { forbidden: Owned[]; canaries: string[] };
  ratesPhotos: boolean;
  send(
    to: MemberId,
    body: string,
    meta: { meetupId: string } & (
      | { kind: "arrival_relay"; digest?: true }
      | { kind: "pre_brief" | "arrival_ack" | "backup_pivot" | "no_show_ping" | "waiting_notice" }
    ),
  ): "sent" | "deferred" | "refused" | void;
}

export interface MeetupCoordRecord {
  meetupId: string;
  oppId?: string;
  app: AppId;
  city: City;
  mode: "one_to_one" | "group";
  startMs: number;
  participants: MemberId[];
  confirmed: MemberId[];
  primaryVenueId: string;
  backupVenueId?: string;
  activeVenueId: string;
  venueName?: string;
  venueAddress?: string;
  arrivalLandmark?: string;
  pivoted: boolean;
  preBriefSent: boolean;
  preBriefHeld?: MemberId[];
  met: boolean;
  closed: boolean;
  noShowPingSent: boolean;
  waitingNotified: boolean;
  firstArrivedAtMs?: number;
  arrivedIds: MemberId[];
  checkedInIds: MemberId[];
  updates: ArrivalUpdate[];
  pendingDigest: ArrivalUpdate[];
  heldDigest?: { memberId: MemberId; updates: ArrivalUpdate[] }[];
  lastDigestAt?: number;
}

export type ParsedArrival = {
  etaMinutes?: number;
  safeOutfitCue?: string;
  spotLandmark?: string;
} & (
  | { state: "met"; wholeRosterMet: boolean }
  | { state: Exclude<ArrivalState, "met"> }
);

export interface ArrivalHandleResult {
  handled: boolean;
  meetupId?: string;
  phase?: MeetupPhase;
  state?: ArrivalState;
  relayedTo: MemberId[];
  queuedDigest?: boolean;
  pivotedToVenueId?: string;
  notifiedNoBackup?: boolean;
  blockedReason?: string;
}

export interface MeetupCoordState {
  meetups: MeetupCoordRecord[];
}

const PII_PHONE_RX = /(?:\+?\d[\d\s().-]{6,}\d)/g;
const PII_EMAIL_RX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PII_HANDLE_RX = /(?<![A-Za-z0-9_])@[A-Za-z0-9_.][A-Za-z0-9_.-]*[A-Za-z0-9_]/g;
const PII_URL_RX = /https?:\/\/\S+|www\.\S+|(?<![A-Za-z0-9@._-])(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,24}(?![A-Za-z0-9_-]|\.[A-Za-z0-9-])(?::\d+)?[/?#][^\s)\]}"']*|(?<![A-Za-z0-9@._-])(?:[A-Za-z0-9-]+\.)+(?:com|net|org|edu|gov|mil|io|co|me|app|dev|gg|xyz|link|site|online|info|biz|ee|tv|fm|ai|so|to|ly|be|gl|id|us|uk|ca|au|de|fr|jp|in|social|chat|world|life|club|live|page|space|tech|store|shop|blog|news|today|fun|pro|name)(?![A-Za-z0-9_-]|\.[A-Za-z0-9-])(?::\d+)?(?:[/?#][^\s)\]}"']*)?/gi;

const OUTFIT_COLORS =
  "red|blue|green|black|white|grey|gray|yellow|orange|purple|pink|brown|tan|beige|navy|olive|maroon|burgundy|cream|denim|plaid|striped";
const OUTFIT_MODIFIERS =
  "leather|floral|puffer|trench|baseball|bucket|jean|canvas|linen|wool|knit|knitted|oversized|vintage|checkered|hooded|dark|light|bright|long|short";
const OUTFIT_ITEMS =
  "jacket|coat|sweater|hoodie|shirt|t-shirt|tee|dress|blouse|blazer|vest|hat|cap|baseball\\s+cap|beanie|scarf|backpack|tote(?:\\s+bag)?|bag|glasses|sunglasses|cardigan|flannel|pullover|windbreaker|parka|trench";
const OUTFIT_RX = new RegExp(
  `\\b(?:(?:a|an|my|the)\\s+)?((?:${OUTFIT_COLORS})(?:\\s+(?:and\\s+(?:${OUTFIT_COLORS})))?\\s+(?:${OUTFIT_ITEMS}))\\b`,
  "i",
);
const OUTFIT_UNCOLORED_RX = new RegExp(
  `\\b(?:wearing|in|got\\s+on|carrying|with)\\s+(?:(?:a|an|my|the)\\s+)?((?:(?:${OUTFIT_MODIFIERS})\\s+)?(?:${OUTFIT_ITEMS}))\\b`,
  "i",
);

const LANDMARK_RX =
  /\b((?:by|near|at|outside|inside|in front of|next to|under)\s+(?:the\s+)?(?:main\s+|front\s+|back\s+|side\s+|corner\s+|window\s+|patio\s+)?(?:entrance|door|bar|counter|window|patio|tables?|booths?|benches?|clock|arch(?:way)?|fountain|stairs|steps|host\s+stand|awning|sign|gate|lobby|courtyard|atrium|garden|bridge|overlook|plaza))\b/i;

const FIRST_PERSON_ARRIVAL_RX =
  /\b(?:(?:i'?m|i\s+am|we're|we\s+are)\s+inside(?=\s*(?:$|[,!.]|(?:by|near|at|now)\b))|we're\s+(?:here|outside|out\s+front)|we\s+(?:are\s+(?:here|outside|out\s+front)|arrived)|(?:i|we)\s+(?:got\s+here|walked\s+in|pulled\s+up))\b/g;
const DEPENDENT_ARRIVAL_LEAD = /\b(?:if|unless|when|whether|in\s+case)\b[^,]*$/;
const PAST_ARRIVAL_TIME = String.raw`(?:yesterday|earlier\s+today|last\s+(?:night|week|month|year))\b`;
const PAST_ARRIVAL_LEAD = new RegExp(String.raw`\b${PAST_ARRIVAL_TIME}\s*,?\s*$`);
const PAST_ARRIVAL_TAIL = new RegExp(String.raw`^\s+${PAST_ARRIVAL_TIME}`);

function hasCurrentFirstPersonArrival(text: string): boolean {
  const quoted = quoteOpenByLength(text.replace(/[“”]/g, '"'));
  for (const clause of text.matchAll(/[^.!?;\n]+\??/g)) {
    if (clause[0].endsWith("?")) continue;
    for (const cue of clause[0].matchAll(FIRST_PERSON_ARRIVAL_RX)) {
      if (quoted[clause.index + cue.index]) continue;
      const before = clause[0].slice(0, cue.index);
      const after = clause[0].slice(cue.index + cue[0].length);
      if (arrivalCueNegated(clause[0], cue.index) || DEPENDENT_ARRIVAL_LEAD.test(before) || PAST_ARRIVAL_LEAD.test(before) || PAST_ARRIVAL_TAIL.test(after)) continue;
      return true;
    }
  }
  return false;
}

const ETA_RX = /\b(?:in\s+(?:about\s+|like\s+)?|about\s+|like\s+)?(\d{1,3}(?:\.\d+)?(?:\s+and\s+(?:a\s+)?(?:half|quarter))?|half\s+an?|an?)(?:\s*-\s*(\d{1,3}))?\s*(min|mins|minutes?|hours?|hrs?|m(?=\s*(?:out|away|late|behind|$|[.,!?])))\b/gi;
const COUPLE_ETA_RX = /\ba couple(?:\s+of)?(?=\s+(?:min|mins|minutes?|hours?|hrs?)\b)/gi;
const STANDALONE_ETA_RX = /^\s*(?:in\s+)?(?:about\s+|like\s+)?(?:\d{1,3}\s*(?:min|mins|minutes?)|(?:half\s+an?|an?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)\s*(?:hours?|hrs?)(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)(?:\s+(?:out|away))?[.!]*\s*$/;
const DIRECT_ETA_RX = /^(?:(?:omw|otw)[,\s]+)?(?:my\s+)?eta(?:\s*:\s*|\s+(?:(?:is|of)\s+)?)(?:about\s+|like\s+|~\s*)?(?:[1-9]\d{0,2}\s*(?:min|mins|minutes?|m)|(?:half\s+an?|an?|(?:[1-9]\d{0,2}(?:\.\d+)?|0\.0*[1-9]\d*)(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)\s*(?:hours?|hrs?)(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)[.!]*$/;
const ETA_JOIN_RX = /^[\s,.;:!?-]*(?:by\s+)?/;
const ETA_HALF_TAIL_RX = /^\s+and\s+(?:a\s+)?half\b/i;
const ETA_QUARTER_TAIL_RX = /^\s+and\s+(?:a\s+)?quarter\b/i;

/** Spelled-out amounts ("ten minutes") read as their digits, so the existing arrival grammar applies unchanged. Only a word directly before a time unit (or "and a half") is rewritten. */
const ARRIVAL_WORD_NUMBERS: Record<string, number> = (() => {
  const units = [
    "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
    "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
  ];
  const tens: Record<string, number> = {
    twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  };
  const numbers: Record<string, number> = {};
  units.forEach((word, index) => {
    numbers[word] = index + 1;
  });
  for (const [word, value] of Object.entries(tens)) {
    numbers[word] = value;
    units.slice(0, 9).forEach((unit, index) => {
      numbers[`${word}-${unit}`] = value + index + 1;
      numbers[`${word} ${unit}`] = value + index + 1;
    });
  }
  return numbers;
})();
// Compounds match whole ("twenty-one" is 21, never the suffix "one" alone), and a
// unit after "hundred (and)" is left unparsed rather than read as the bare unit.
const ARRIVAL_WORD_NUMBER_RX = /(?<!\bhundred\s+(?:and\s+)?)\b((?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)\b(?=\s+(?:min|mins|minutes?|hours?|hrs?|and\s+(?:a\s+)?(?:half|quarter)))/gi;

function normalizeArrivalWords(text: string): string {
  return text.replace(COUPLE_ETA_RX, "2")
    .replace(ARRIVAL_WORD_NUMBER_RX, word => String(ARRIVAL_WORD_NUMBERS[word.toLowerCase()] ?? word));
}

function arrivalEtaMinutes(text: string, cue: RegExpExecArray | null): number | undefined {
  const durations = [...text.matchAll(ETA_RX)];
  let linked: RegExpMatchArray | undefined;
  if (cue) {
    const end = cue.index + cue[0].length;
    const joinedEnd = end + (ETA_JOIN_RX.exec(text.slice(end))?.[0].length ?? 0);
    linked = durations.find(match =>
      match.index !== undefined && match.index <= joinedEnd && match.index + match[0].length > cue.index);
  }
  const eta = linked ?? durations.find(([, amount, rangeEnd, unit]) => /^\d+$/.test(amount!) && amount!.length <= 2 && (!rangeEnd || rangeEnd.length <= 2) && !/^h/i.test(unit!));
  if (!eta) return undefined;
  const stated = eta[1]!.toLowerCase();
  const digitFraction = /^(\d+(?:\.\d+)?)\s+and\s+(?:a\s+)?(half|quarter)$/.exec(stated);
  const amount = stated.startsWith("half") ? 0.5 : stated === "a" || stated === "an" ? 1 : digitFraction ? Number(digitFraction[1]) + (digitFraction[2] === "quarter" ? 0.25 : 0.5) : Number(stated);
  let minutes = /^h/i.test(eta[3]!) ? amount * 60 : amount;
  // "an hour and a half" / "an hour and a quarter": the fraction after the unit is part of the ETA.
  if (/^h/i.test(eta[3]!) && eta.index !== undefined && ETA_HALF_TAIL_RX.test(text.slice(eta.index + eta[0].length))) minutes += 30;
  if (/^h/i.test(eta[3]!) && eta.index !== undefined && ETA_QUARTER_TAIL_RX.test(text.slice(eta.index + eta[0].length))) minutes += 15;
  return Math.min(90, Math.max(1, Math.round(minutes)));
}

const GROUP_LOCATE_AFTER_PARTIAL_MET_RX =
  /^(?:i(?:'m|\s+am)\s+with|i\s+found)\s+([a-z]+(?:[-'][a-z]+)*)(?:\s+now)?(?:\s*[.;\n]\s*|,?\s+but\s+)(?:i\s+)?(?:still\s+)?(?:can'?t|cannot|can\s+not)\s+(?:find|spot)\s+([a-z]+(?:[-'][a-z]+)*|the group)(?:\s+(?:yet|right\s+now))?[.!]*$/;

function normalizeArrivalText(text: string): string {
  return text.trim().toLowerCase().replace(/[\u2018\u2019\u02bc]/g, "'");
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function sanitizeArrivalCue(text: string, lastNames: readonly string[] = []): string {
  let out = text
    .replace(PII_PHONE_RX, "")
    .replace(PII_EMAIL_RX, "")
    .replace(PII_HANDLE_RX, "")
    .replace(PII_URL_RX, "");
  for (const last of lastNames) {
    const clean = last.trim();
    if (clean.length < 2) continue;
    out = out.replace(new RegExp(`\\b${escapeRegex(clean)}\\b`, "gi"), "");
  }
  return out.replace(/\s+/g, " ").trim().slice(0, 80);
}

const historicalVenueTime = String.raw`(?:yesterday|earlier\s+today|last\s+(?:night|week|month|year))\b`;
const historicalVenueLead = new RegExp(`^\\s*${historicalVenueTime}\\s*,?\\s*$`);
const historicalVenueTail = new RegExp(`^\\s+${historicalVenueTime}`);

const ARRIVAL_NEGATION = /^(?:\w+n't|not|never)$/;
const ARRIVAL_NEGATION_ADVERBS = new Set(["yet", "quite", "really", "still", "just", "even", "actually"]);

function arrivalCueNegated(t: string, index: number): boolean {
  const prefix = t.slice(0, index);
  const clause = prefix.slice(Math.max(prefix.lastIndexOf("."), prefix.lastIndexOf("!"), prefix.lastIndexOf("?"), prefix.lastIndexOf(";")) + 1);
  const words = clause.trim().split(/\s+/).map(word => word.replace(/[^a-z']/g, ""));
  const last = words[words.length - 1] ?? "";
  if (ARRIVAL_NEGATION.test(last)) return true;
  const before = words[words.length - 2] ?? "";
  return ARRIVAL_NEGATION_ADVERBS.has(last) && ARRIVAL_NEGATION.test(before);
}

function hasCurrentVenueCue(text: string, cue: RegExp): boolean {
  for (const clause of text.split(/[.!?;\n]+|\bbut\b/)) {
    for (const match of clause.matchAll(cue)) {
      const before = clause.slice(0, match.index);
      const after = clause.slice(match.index + match[0].length);
      if (arrivalCueNegated(clause, match.index) || /\b(?:if|unless|in\s+case)\b[^,]*$/.test(before) || historicalVenueLead.test(before) || historicalVenueTail.test(after)) continue;
      return true;
    }
  }
  return false;
}

function arrivalCueMatch(t: string, pattern: RegExp, accept: (match: RegExpExecArray) => boolean = () => true): RegExpExecArray | null {
  const global = new RegExp(pattern.source, "gi");
  let match: RegExpExecArray | null;
  while ((match = global.exec(t)) !== null) {
    if (!arrivalCueNegated(t, match.index) && accept(match)) return match;
    if (match[0].length === 0) global.lastIndex++;
  }
  return null;
}

function arrivalCue(t: string, pattern: RegExp): boolean {
  return arrivalCueMatch(t, pattern) !== null;
}

/**
 * Tamil arrival cues, one table per state, read in the
 * same priority order as the English grammar below (venue,
 * met, cannot-find, seated, arrived, en route), mirroring
 * the Spanish/Portuguese arrival tables. "nan ingke irukkiren",
 * "nan vnthuvitten", "nan vzhiyil irukkiren", "pththu
 * nimitngklil", "unnaik kanvillai", "ni engke
 * irukkiray", "unnaik kntupitiththuvitten", "mesai
 * kitaiththuvittthu", "inth itm mutppttullthu" and
 * "ingke nirmpiyullthu"
 * read as their English equivalents instead of falling
 * through. Cues are first-person or impersonal venue
 * reports. A cue denied in its clause ("nan ingke illai" never matches, "inth itm
 * mutppttullthu illai"),
 * conditioned ("oruvelai nan
 * vnthuvitten"), tied to a past/future day
 * ("nan nalai ingke irukkiren"), asked as a question or only almost true
 * ("kittththtt vnthuvitten" reads en route, never arrived) is not
 * a current update; the where-are-you cue is the one
 * question that is itself the cue. JavaScript \b is
 * ASCII-only, so Tamil is folded to its Latin consonant
 * skeleton inside this reader (consonants and vowel signs
 * to their Latin letters, virama dropped, Tamil digits
 * to ASCII) before the cue tables run.
 */
const TA_FOLD: Record<string, string> = {
  "அ": "a", "ஆ": "a", "இ": "i", "ஈ": "i", "உ": "u", "ஊ": "u",
  "எ": "e", "ஏ": "e", "ஐ": "ai", "ஒ": "o", "ஓ": "o", "ஔ": "au",
  "க": "k", "ங": "ng", "ச": "s", "ஞ": "ny", "ட": "t", "ண": "n",
  "த": "th", "ந": "n", "ப": "p", "ம": "m", "ய": "y", "ர": "r",
  "ல": "l", "வ": "v", "ழ": "zh", "ள": "l", "ற": "r", "ன": "n",
  "ஜ": "j", "ஷ": "sh", "ஸ": "s", "ஹ": "h", "ா": "a", "ி": "i",
  "ீ": "i", "ு": "u", "ூ": "u", "ெ": "e", "ே": "e", "ை": "ai",
  "ொ": "o", "ோ": "o", "ௌ": "au", "்": "", "ஂ": "n", "ஃ": "h",
};
const TA_AMOUNT =
  String.raw`(?:\d{1,3}|irupththimunru|irupththinanku|irupththainthu|muppththainthu|narpththainthu|irupththirntu|irupththonru|pthinainthu|pththonpthu|irupththaru|pthinonru|pthimunru|pthinanku|pthinezhu|pthinettu|pnnirntu|pthinaru|ezhupthu|thonnuru|irupthu|muppthu|narpthu|aimpthu|arupthu|ainthu|onpthu|pththu|enpthu|irntu|munru|nanku|onru|ezhu|ettu|oru|aru)`;
const TA_ETA_RX = new RegExp(
  String.raw`\b(?:arai\s+mni\s+nerththil|oru\s+mni\s+nerththil|(?:${TA_AMOUNT})\s+(?:nimitngklil|nimitththil|mni\s+nerththil))\b`,
  "g",
);
const TA_ARRIVAL_CUES: readonly (readonly [ArrivalState, RegExp, boolean?])[] = [
  ["venue_closed", /\binth\s+itm\s+mutppttullthu\b|\bkhpe\s+mutppttullthu\b|\bunvkm\s+mutppttullthu\b|\bpar\s+mutppttullthu\b|\binru\s+mutppttullthu\b|\binnum\s+thirkkvillai\b|\bkthvil\s+puttu\s+ullthu\b|\bplkaiyil\s+mutppttthu\s+enru\s+ullthu\b|\bmutppttullthu\b/g],
  ["venue_full", /\bingke\s+nirmpiyullthu\b|\binth\s+itm\s+nirmpiyullthu\b|\benth\s+mesaiyum\s+kaliyak\s+illai\b|\bella\s+mesaiklum\s+nirmpiyulln\b|\bnint\s+vrisai\s+ullthu\b|\boru\s+mni\s+nerm\s+kaththirukk\s+ventum\b/g],
  ["met", /\bunnaik\s+kntupitiththuvitten\b|\bnan\s+unnutn\s+irukkiren\b|\bnam\s+onrak\s+irukkirom\b|\bnam\s+ellorum\s+onrak\s+irukkirom\b|\bnam\s+onrak\s+amrnthirukkirom\b|\bellorum\s+ingke\s+irukkirarkl\b|\bellorum\s+vnthuvittarkl\b|\bnam\s+ellorum\s+ingke\s+irukkirom\b/g],
  ["cannot_find", /\bunnaik\s+kanvillai\b|\bunnaip\s+parkk\s+mutiyvillai\b|\byaraiyum\s+parkk\s+mutiyvillai\b|\bnuzhaivayilaik\s+kntupitikk\s+mutiyvillai\b|\bunnaith\s+thetukiren\b/g],
  ["cannot_find", /\bni\s+engke\s+irukkiray\b|\bningkl\s+engke\s+irukkirirkl\b/g, true],
  ["seated", /\bmesai\s+kitaiththuvittthu\b|\bengklukku\s+mesai\s+ullthu\b|\bnan\s+amrnthirukkiren\b|\bnam\s+veliye\s+amrnthirukkirom\b|\bnam\s+amrnthirukkirom\b/g],
  ["arrived", /\bnan\s+vnthuvitten\b|\bnam\s+vnthuvittom\b|\bnan\s+ingke\s+irukkiren\b|\bnam\s+ingke\s+irukkirom\b|\bunkkakk\s+kaththirukkiren\b|\bnuzhaivayilin\s+mun\s+irukkiren\b|\bnan\s+ulle\s+irukkiren\b|\bnan\s+veliye\s+irukkiren\b/g],
  ["en_route", /\bnan\s+vzhiyil\s+irukkiren\b|\bnam\s+vzhiyil\s+irukkirom\b|\bkittththtt\s+vnthuvitten\b|\bkittththtt\s+angke\s+irukkiren\b|\bkittththtt\s+ingke\s+irukkiren\b|\bippothuthan\s+purpptten\b|\bnan\s+taksiyil\s+irukkiren\b|\btaksi\s+etuththuvitten\b|\bviraivil\s+vruven\b|\bvnthukontirukkiren\b/g],
];
const TA_WHOLE_ROSTER_RX = /\bellorum\s+ingke\s+irukkirarkl\b|\bellorum\s+vnthuvittarkl\b|\bnam\s+ellorum\s+ingke\s+irukkirom\b/g;
const TA_AMOUNT_VALUES: Record<string, number> = { "oru": 1, "onru": 1, "irntu": 2, "munru": 3, "nanku": 4, "ainthu": 5, "aru": 6, "ezhu": 7, "ettu": 8, "onpthu": 9, "pththu": 10, "pthinonru": 11, "pnnirntu": 12, "pthimunru": 13, "pthinanku": 14, "pthinainthu": 15, "pthinaru": 16, "pthinezhu": 17, "pthinettu": 18, "pththonpthu": 19, "irupthu": 20, "irupththonru": 21, "irupththirntu": 22, "irupththimunru": 23, "irupththinanku": 24, "irupththainthu": 25, "irupththaru": 26, "muppthu": 30, "muppththainthu": 35, "narpthu": 40, "narpththainthu": 45, "aimpthu": 50, "arupthu": 60, "ezhupthu": 70, "enpthu": 80, "thonnuru": 90 };

function tamilCueBlocked(s: string, index: number, end: number, allowQuestion: boolean): boolean {
  const clauseStart = Math.max(
    s.lastIndexOf(".", index - 1), s.lastIndexOf("!", index - 1),
    s.lastIndexOf("?", index - 1), s.lastIndexOf(";", index - 1),
    s.lastIndexOf("\n", index - 1),
  ) + 1;
  const before = s.slice(clauseStart, index);
  const tail = s.slice(end);
  const clauseEnd = tail.search(/[.!?;\n]/);
  if (!allowQuestion && clauseEnd >= 0 && tail[clauseEnd] === "?") return true;
  const cue = s.slice(index, end);
  const negativeCue = /^(?:enth\s+mesaiyum\s+kaliyak\s+illai|innum\s+thirkkvillai|unnaik\s+kanvillai|unnaip\s+parkk\s+mutiyvillai|yaraiyum\s+parkk\s+mutiyvillai|nuzhaivayilaik\s+kntupitikk\s+mutiyvillai)/.test(cue);
  const lastSegment = before.slice(before.lastIndexOf(",") + 1);
  if (!negativeCue && /\b(?:illai|orupothum)\b/.test(lastSegment)) return true;
  if (/^\s+(?:illai)\b/.test(tail)) return true;
  if (/\bkittththtt\s*$/.test(lastSegment)) return true;
  if (/\b(?:avn|avl|avrkl)\b/.test(lastSegment)) return true;
  if (/\boruvelai\b/.test(lastSegment)) return true;
  const day = String.raw`(?:nalai|nerru|atuthth\s+varm|ktnth\s+varm)`;
  if (new RegExp(String.raw`\b${day}\b`).test(lastSegment)) return true;
  if (new RegExp(String.raw`\b${day}\s*,\s*$`).test(before)) return true;
  if (new RegExp(String.raw`^\s*,?\s+(?:\S+\s+)?${day}\b`).test(tail)) return true;
  return false;
}

function tamilArrivalEta(s: string): number | undefined {
  for (const match of s.matchAll(TA_ETA_RX)) {
    if (tamilCueBlocked(s, match.index, match.index + match[0].length, false)) continue;
    if (/^arai\s+mni\s+nerththil$/.test(match[0])) return 30;
    if (/^oru\s+mni\s+nerththil$/.test(match[0])) return 60;
    const amountMatch = new RegExp(String.raw`(${TA_AMOUNT})\s+(nimitngklil|nimitththil|mni\s+nerththil)\b`).exec(match[0]);
    if (!amountMatch) continue;
    const amountText = amountMatch[1]!.replace(/\s+/g, " ");
    const amount = /^\d+$/.test(amountText)
      ? Number(amountText)
      : TA_AMOUNT_VALUES[amountText];
    if (!amount) continue;
    const minutes = amountMatch[2]!.startsWith("mni") ? amount * 60 : amount;
    return Math.min(90, Math.max(1, Math.round(minutes)));
  }
  return undefined;
}

function tamilArrival(t: string): { state: ArrivalState; etaMinutes?: number; wholeRoster?: boolean } | undefined {
  const s = t
    .replace(/[\u200c\u200d]/g, "")
    .replace(/[\u0be6-\u0bef]/g, ch => String(ch.charCodeAt(0) - 0xbe6))
    .replace(/[\u0b80-\u0bff]/g, ch => TA_FOLD[ch] ?? ch);
  for (const [state, cue, allowQuestion] of TA_ARRIVAL_CUES) {
    for (const match of s.matchAll(cue)) {
      if (tamilCueBlocked(s, match.index, match.index + match[0].length, allowQuestion ?? false)) continue;
      // An arrival phrase with an ETA tail is en route.
      if (state === "arrived" &&
        (/^\s*,?\s+(?:\S+\s+){0,3}?(?:nimitngklil|nimitththil|nerththil)\b/.test(s.slice(match.index + match[0].length)) ||
         /\b(?:\S+\s+){1,3}(?:nimitngklil|nimitththil|nerththil)\s*,\s*$/.test(s.slice(0, match.index)))) continue;
      if (state === "met") {
        const wholeRoster = [...s.matchAll(TA_WHOLE_ROSTER_RX)]
          .some(m => !tamilCueBlocked(s, m.index, m.index + m[0].length, false));
        return { state, wholeRoster };
      }
      return state === "en_route" ? { state, etaMinutes: tamilArrivalEta(s) } : { state };
    }
  }
  for (const match of s.matchAll(TA_WHOLE_ROSTER_RX)) {
    if (!tamilCueBlocked(s, match.index, match.index + match[0].length, false)) {
      return { state: "met", wholeRoster: true };
    }
  }
  const etaMinutes = tamilArrivalEta(s);
  if (etaMinutes !== undefined) return { state: "en_route", etaMinutes };
  return undefined;
}

/**
 * Telugu arrival cues, one table per state, read in the
 * same priority order as the English grammar below (venue,
 * met, cannot-find, seated, arrived, en route), mirroring
 * the Spanish/Portuguese arrival tables. "nenu ikkd unnanu",
 * "nenu vchcheshanu", "nenu darilo unnanu", "pdi
 * nimishallo", "nuvvu knipinchdn ledu", "nuvvu ekkd
 * unnavu", "ninnu knugonnanu", "tebul dorikindi",
 * "i prdeshn musiveybdindi" and "ikkd nindipoyindi"
 * read as their English equivalents instead of falling
 * through. Cues are first-person or impersonal venue
 * reports. A cue denied in its clause ("nenu ikkd lenu" never matches, "i prdeshn
 * musiveybdindi kadu"),
 * conditioned ("okvel nenu
 * vchcheshanu"), tied to a past/future day
 * ("nenu repu ikkd unnanu"), asked as a question or only almost true
 * ("dadapu vchcheshanu" reads en route, never arrived) is not
 * a current update; the where-are-you cue is the one
 * question that is itself the cue. JavaScript \b is
 * ASCII-only, so Telugu is folded to its Latin consonant
 * skeleton inside this reader (consonants and vowel signs
 * to their Latin letters, virama dropped, Telugu digits
 * to ASCII) before the cue tables run.
 */
const TE_FOLD: Record<string, string> = {
  "అ": "a", "ఆ": "a", "ఇ": "i", "ఈ": "i", "ఉ": "u", "ఊ": "u",
  "ఋ": "ri", "ఎ": "e", "ఏ": "e", "ఐ": "ai", "ఒ": "o", "ఓ": "o",
  "ఔ": "au", "క": "k", "ఖ": "kh", "గ": "g", "ఘ": "gh", "ఙ": "ng",
  "చ": "ch", "ఛ": "chh", "జ": "j", "ఝ": "jh", "ఞ": "ny", "ట": "t",
  "ఠ": "th", "డ": "d", "ఢ": "dh", "ణ": "n", "త": "t", "థ": "th",
  "ద": "d", "ధ": "dh", "న": "n", "ప": "p", "ఫ": "ph", "బ": "b",
  "భ": "bh", "మ": "m", "య": "y", "ర": "r", "ల": "l", "వ": "v",
  "శ": "sh", "ష": "sh", "స": "s", "హ": "h", "ళ": "l", "ా": "a",
  "ి": "i", "ీ": "i", "ు": "u", "ూ": "u", "ృ": "ri", "ె": "e",
  "ే": "e", "ై": "ai", "ొ": "o", "ో": "o", "ౌ": "au", "ం": "n",
  "ః": "h", "్": "", "ఁ": "n",
};
const TE_AMOUNT =
  String.raw`(?:\d{1,3}|irvai\s+nalugu|irvai\s+rendu|muppai\s+aidu|nlbhai\s+aidu|pddenimidi|irvai\s+okti|irvai\s+mudu|irvai\s+aidu|pndommidi|irvai\s+aru|pdnalugu|enimidi|tommidi|pdkondu|pnnendu|pdihenu|pdihedu|tonbhai|nalugu|pdmudu|pdharu|muppai|nlbhai|yabhai|debbai|enbhai|rendu|irvai|arvai|okti|mudu|aidu|aru|edu|pdi|ok)`;
const TE_ETA_RX = new RegExp(
  String.raw`\b(?:ar\s+gntlo|ok\s+gntlo|(?:${TE_AMOUNT})\s+(?:nimishallo|nimishnlo|gntlo))\b`,
  "g",
);
const TE_ARRIVAL_CUES: readonly (readonly [ArrivalState, RegExp, boolean?])[] = [
  ["venue_closed", /\bi\s+prdeshn\s+musiveybdindi\b|\bkeph\s+musiveybdindi\b|\brestarent\s+musiveybdindi\b|\bbar\s+musiveybdindi\b|\biroju\s+musiveybdindi\b|\binka\s+tervledu\b|\btlupuku\s+taln\s+undi\b|\bbordulo\s+musiveybdindi\s+ani\s+undi\b|\bmusiveybdindi\b/g],
  ["venue_full", /\bikkd\s+nindipoyindi\b|\bi\s+prdeshn\s+nindipoyindi\b|\be\s+tebul\s+khaliga\s+ledu\b|\banni\s+tebullu\s+nindipoyayi\b|\bpodvain\s+vrus\s+undi\b|\bok\s+gnt\s+vechi\s+undali\b/g],
  ["met", /\bninnu\s+knugonnanu\b|\bnenu\s+nito\s+unnanu\b|\bmnn\s+klisi\s+unnan\b|\bmnn\s+andrn\s+klisi\s+unnan\b|\bmnn\s+klisi\s+kurchunnan\b|\bandru\s+ikkd\s+unnaru\b|\bandru\s+vchchesharu\b|\bmnn\s+andrn\s+ikkd\s+unnan\b/g],
  ["cannot_find", /\bnuvvu\s+knipinchdn\s+ledu\b|\bninnu\s+chudlekpotunnanu\b|\bevru\s+knipinchdn\s+ledu\b|\bprveshdvarn\s+knugonlekpotunnanu\b|\bninnu\s+vetukutunnanu\b/g],
  ["cannot_find", /\bnuvvu\s+ekkd\s+unnavu\b|\bmiru\s+ekkd\s+unnaru\b/g, true],
  ["seated", /\btebul\s+dorikindi\b|\bmaku\s+tebul\s+undi\b|\bnenu\s+kurchunnanu\b|\bmnn\s+byt\s+kurchunnan\b|\bmnn\s+kurchunnan\b/g],
  ["arrived", /\bnenu\s+vchcheshanu\b|\bmnn\s+vchcheshan\b|\bnenu\s+ikkd\s+unnanu\b|\bmnn\s+ikkd\s+unnan\b|\bni\s+kosn\s+vechi\s+unnanu\b|\bprveshdvarn\s+mundu\s+unnanu\b|\bnenu\s+lopl\s+unnanu\b|\bnenu\s+byt\s+unnanu\b/g],
  ["en_route", /\bnenu\s+darilo\s+unnanu\b|\bmnn\s+darilo\s+unnan\b|\bdadapu\s+vchcheshanu\b|\bdadapu\s+akkd\s+unnanu\b|\bdadapu\s+ikkd\s+unnanu\b|\bippude\s+byluderanu\b|\bnenu\s+taksilo\s+unnanu\b|\btaksi\s+tisukunnanu\b|\btvrlo\s+vstanu\b|\bvstunnanu\b/g],
];
const TE_WHOLE_ROSTER_RX = /\bandru\s+ikkd\s+unnaru\b|\bandru\s+vchchesharu\b|\bmnn\s+andrn\s+ikkd\s+unnan\b/g;
const TE_AMOUNT_VALUES: Record<string, number> = { "ok": 1, "okti": 1, "rendu": 2, "mudu": 3, "nalugu": 4, "aidu": 5, "aru": 6, "edu": 7, "enimidi": 8, "tommidi": 9, "pdi": 10, "pdkondu": 11, "pnnendu": 12, "pdmudu": 13, "pdnalugu": 14, "pdihenu": 15, "pdharu": 16, "pdihedu": 17, "pddenimidi": 18, "pndommidi": 19, "irvai": 20, "irvai okti": 21, "irvai rendu": 22, "irvai mudu": 23, "irvai nalugu": 24, "irvai aidu": 25, "irvai aru": 26, "muppai": 30, "muppai aidu": 35, "nlbhai": 40, "nlbhai aidu": 45, "yabhai": 50, "arvai": 60, "debbai": 70, "enbhai": 80, "tonbhai": 90 };

function teluguCueBlocked(s: string, index: number, end: number, allowQuestion: boolean): boolean {
  const clauseStart = Math.max(
    s.lastIndexOf(".", index - 1), s.lastIndexOf("!", index - 1),
    s.lastIndexOf("?", index - 1), s.lastIndexOf(";", index - 1),
    s.lastIndexOf("\n", index - 1),
  ) + 1;
  const before = s.slice(clauseStart, index);
  const tail = s.slice(end);
  const clauseEnd = tail.search(/[.!?;\n]/);
  if (!allowQuestion && clauseEnd >= 0 && tail[clauseEnd] === "?") return true;
  const cue = s.slice(index, end);
  const negativeCue = /^(?:e\s+tebul\s+khaliga\s+ledu|inka\s+tervledu|nuvvu\s+knipinchdn\s+ledu|ninnu\s+chudlekpotunnanu|evru\s+knipinchdn\s+ledu|prveshdvarn\s+knugonlekpotunnanu)/.test(cue);
  const lastSegment = before.slice(before.lastIndexOf(",") + 1);
  if (!negativeCue && /\b(?:ledu|kadu|eppudu)\b/.test(lastSegment)) return true;
  if (/^\s+(?:ledu|kadu)\b/.test(tail)) return true;
  if (/\bdadapu\s*$/.test(lastSegment)) return true;
  if (/\b(?:atnu|ame|varu)\b/.test(lastSegment)) return true;
  if (/\bokvel\b/.test(lastSegment)) return true;
  const day = String.raw`(?:repu|ninn|vchche\s+varn|gt\s+varn)`;
  if (new RegExp(String.raw`\b${day}\b`).test(lastSegment)) return true;
  if (new RegExp(String.raw`\b${day}\s*,\s*$`).test(before)) return true;
  if (new RegExp(String.raw`^\s*,?\s+(?:\S+\s+)?${day}\b`).test(tail)) return true;
  return false;
}

function teluguArrivalEta(s: string): number | undefined {
  for (const match of s.matchAll(TE_ETA_RX)) {
    if (teluguCueBlocked(s, match.index, match.index + match[0].length, false)) continue;
    if (/^ar\s+gntlo$/.test(match[0])) return 30;
    if (/^ok\s+gntlo$/.test(match[0])) return 60;
    const amountMatch = new RegExp(String.raw`(${TE_AMOUNT})\s+(nimishallo|nimishnlo|gntlo)\b`).exec(match[0]);
    if (!amountMatch) continue;
    const amountText = amountMatch[1]!.replace(/\s+/g, " ");
    const amount = /^\d+$/.test(amountText)
      ? Number(amountText)
      : TE_AMOUNT_VALUES[amountText];
    if (!amount) continue;
    const minutes = amountMatch[2] === "gntlo" ? amount * 60 : amount;
    return Math.min(90, Math.max(1, Math.round(minutes)));
  }
  return undefined;
}

function teluguArrival(t: string): { state: ArrivalState; etaMinutes?: number; wholeRoster?: boolean } | undefined {
  const s = t
    .replace(/[\u200c\u200d]/g, "")
    .replace(/[\u0c66-\u0c6f]/g, ch => String(ch.charCodeAt(0) - 0xc66))
    .replace(/[\u0c00-\u0c7f]/g, ch => TE_FOLD[ch] ?? ch);
  for (const [state, cue, allowQuestion] of TE_ARRIVAL_CUES) {
    for (const match of s.matchAll(cue)) {
      if (teluguCueBlocked(s, match.index, match.index + match[0].length, allowQuestion ?? false)) continue;
      // An arrival phrase with an ETA tail is en route.
      if (state === "arrived" &&
        (/^\s*,?\s+(?:\S+\s+){0,3}?(?:nimishallo|nimishnlo|gntlo)\b/.test(s.slice(match.index + match[0].length)) ||
         /\b(?:\S+\s+){1,3}(?:nimishallo|nimishnlo|gntlo)\s*,\s*$/.test(s.slice(0, match.index)))) continue;
      if (state === "met") {
        const wholeRoster = [...s.matchAll(TE_WHOLE_ROSTER_RX)]
          .some(m => !teluguCueBlocked(s, m.index, m.index + m[0].length, false));
        return { state, wholeRoster };
      }
      return state === "en_route" ? { state, etaMinutes: teluguArrivalEta(s) } : { state };
    }
  }
  for (const match of s.matchAll(TE_WHOLE_ROSTER_RX)) {
    if (!teluguCueBlocked(s, match.index, match.index + match[0].length, false)) {
      return { state: "met", wholeRoster: true };
    }
  }
  const etaMinutes = teluguArrivalEta(s);
  if (etaMinutes !== undefined) return { state: "en_route", etaMinutes };
  return undefined;
}
export function parseArrivalText(body: string, lastNames: readonly string[] = []): ParsedArrival | undefined {
  const raw = body.trim();
  if (!raw) return undefined;
  const cleanedRaw = sanitizeArrivalCue(raw, lastNames);
  const t = normalizeArrivalWords(normalizeArrivalText(raw));
  const taArrival = tamilArrival(t);
  const teArrival = teluguArrival(t);

  const wholeRosterMet = taArrival?.wholeRoster === true || teArrival?.wholeRoster === true || /^(?:(?:(?:i|we)\s+)?found\s+everyone|(?:we(?:'re|\s+are)\s+)?all\s+here\s+together|we\s+all\s+found\s+each\s+other|(?:we'?re|we\s+are)\s+all\s+here|every(?:one|body)(?:'s|\s+is)\s+here)[.!]*$/.test(t);
  let state: ArrivalState | undefined;
  let etaCue: RegExpExecArray | null = null;
  if (
    taArrival?.state === "venue_closed" || teArrival?.state === "venue_closed" ||
    hasCurrentVenueCue(t, /\b(?:(?:it'?s|it is|(?:the\s+)?(?:place|spot|venue|cafe|coffee\s+shop|bar|restaurant|bakery|brewery|shop|store|park)\s+(?:is|was)|they(?:'re| are))\s+(?:permanently\s+|temporarily\s+)?(?:closed(?:\s+early|\s+today|\s+down)?|shut(?!\s+(?:out|up)\b)(?:\s*down)?|shuttered|locked\s*up|boarded\s*up|not\s+open)|they\s+(?:permanently\s+|temporarily\s+)?(?:closed(?:\s+early|\s+today|\s+down)?|shut\s*down|shuttered|locked\s*up|boarded\s*up|not\s+open))\b|\b(?:closed\s+(?:for\s+a\s+private\s+event|early|today)|doors?\s+(?:are|is)\s+locked|sign\s+says\s+closed|boarded\s*up)\b/g)
  ) {
    state = "venue_closed";
  } else if (
    taArrival?.state === "venue_full" || teArrival?.state === "venue_full" ||
    hasCurrentVenueCue(t, /\b(?:(?:it'?s|it is|(?:the\s+)?(?:place|spot|venue|cafe|coffee\s+shop|bar|restaurant|bakery|brewery|shop|patio|room)\s+(?:is|was)|they(?:'re| are))\s+(?:completely\s+|totally\s+|super\s+|way\s+too\s+|too\s+)?(?:full|packed|at\s+capacity|over\s+capacity|sold\s+out|crowded\s+out)|no\s+(?:tables?|seats?|seating|space|room)\s+(?:left|available|open)|(?:long|huge|crazy|\d+\s*(?:min|mins|minute|minutes|hour|hours)|hour)\s+wait(?:\s+for\s+a\s+table)?|line\s+(?:is\s+)?(?:out\s+the\s+door|around\s+the\s+block|crazy)|fully\s+booked|packed\s+out|at\s+capacity)\b/g)
  ) {
    state = "venue_full";
  } else if (
    wholeRosterMet || taArrival?.state === "met" || teArrival?.state === "met" || /^(?:i'?m|i\s+am)\s+with\s+you[.!]*$/.test(t) ||
    arrivalCue(t, /\b(?:found\s+(?:each\s+other|them|him|her|everyone|the\s+group|you)|spotted\s+(?:them|him|her|you|everyone)|we\s+met|we'?re\s+together|i'?m\s+with\s+(?:them|him|her)|im\s+with\s+(?:them|him|her)|i\s+see\s+(?:them|him|her|you|everyone)|met\s+up|all\s+here\s+together|sitting\s+together|(?:i'?m\s+|im\s+)?with\s+(?!a\b|an\b|the\b|my\b|our\b|no\b|some\b|any\b)[a-z][a-z'-]+\s+now|sitting\s+with\s+(?!a\b|an\b|the\b|my\b|our\b|no\b|some\b|any\b)[a-z][a-z'-]+|(?:found|met)\s+(?!a\b|an\b|the\b|my\b|our\b|no\b|some\b|any\b|out\b|it\b|seats?\b|table\b|booth\b|spot\b|parking\b)[a-z][a-z'-]+(?:\s+now)?(?=\s*(?:$|[.,!?;])))\b/)
  ) {
    state = "met";
  } else if (
    taArrival?.state === "cannot_find" || teArrival?.state === "cannot_find" ||
    /\b(?:(?:can'?t|cannot|can\s+not)\s+(?:find|(?:spot|see)\s+(?:you|u|them|him|her|anyone|everyone|the\s+group))|(?:don'?t|didn'?t)\s+see\s+(?:you|u|them|him|her|anyone)|(?:haven'?t|hasn'?t|didn'?t)\s+(?:(?:actually|yet|really|still|just|even|quite)\s+)?(?:found|spotted|seen|met)\s+(?:them|him|her|you|everyone|anyone|each\s+other|up|the\s+group)|where\s+(?:are|r)\s+(?:you|u|y'?all|everyone)|looking\s+for\s+(?:you|u|them|him|her|everyone)|which\s+(?:entrance|table|door)|lost\s+trying\s+to\s+find)\b/.test(
      t,
    )
  ) {
    state = "cannot_find";
  } else if (
    taArrival?.state === "seated" || teArrival?.state === "seated" ||
    arrivalCue(t, /\b(?:seated|got\s+(?:us\s+)?(?:a\s+(?:table|booth|spot|seat)|seats?)|grabbed\s+(?:a\s+(?:table|booth|seat)|seats?)|at\s+a\s+(?:table|booth)|sitting\s+(?:at|by|near|on|outside|inside)|saved\s+(?:(?:you|us)\s+)?(?:a\s+(?:table|seat)|seats?)|found\s+(?:a\s+(?:table|booth|spot|seat)|seats?))\b/)
  ) {
    state = "seated";
  } else if (
    taArrival?.state === "arrived" || teArrival?.state === "arrived" ||
    /^\s*here[.!?\s]*$/.test(t) ||
    /^(?:(?:i'?m|i\s+am)\s+(?:inside|indoors)|(?:i\s+)?just\s+got\s+in)(?:\s+now)?[.!]*$/.test(t) ||
    arrivalCue(t, /\b(?:i'?m\s+(?:here|outside|out\s+front)|im\s+(?:here|outside|out\s+front)|i\s+am\s+(?:here|outside|out\s+front)|just\s+(?:arrived|got\s+here|walked\s+in|pulled\s+up|made\s+it)|made\s+it|here\s+now|i\s+arrived|waiting\s+(?:by|at|outside|inside|near|out\s+front)|standing\s+(?:by|at|outside|inside|near|out\s+front)|at\s+the\s+(?:entrance|door|bar|patio))\b/) ||
    hasCurrentFirstPersonArrival(t)
  ) {
    state = "arrived";
  } else {
    const direct = parseLateArrivalReport(raw);
    if (direct.isLate) return direct.etaMinutes === undefined ? { state: "late" } : { state: "late", etaMinutes: direct.etaMinutes };
    const lateRx = /\b(?:runn?i?n?g?\s+(?:(?:about|like|a\s+bit|a\s+little(?:\s+bit)?)\s+)?(?:a\s+few\s+(?:min|mins|minutes?)\s+|\d+\s*(?:min|mins|minutes?|m)\s+|(?:half\s+an?|an?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)\s*(?:hours?|hrs?)(?:\s+and\s+(?:a\s+)?(?:half|quarter))?\s+)?(?:late|behind)|(?:gonna|going\s+to|gunna|will)\s+be\s+(?:(?:a\s+bit|a\s+little(?:\s+bit)?)\s+)?(?:a\s+few\s+(?:min|mins|minutes?)\s+|\d+\s*(?:min|mins|minutes?|m)\s+|(?:half\s+an?|an?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)\s*(?:hours?|hrs?)(?:\s+and\s+(?:a\s+)?(?:half|quarter))?\s+)?late|be\s+(?:(?:a\s+bit|a\s+little(?:\s+bit)?)\s+)?(?:a\s+few\s+mins?\s+|\d+\s*(?:min|mins|minutes?)\s+|(?:half\s+an?|an?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)\s*(?:hours?|hrs?)(?:\s+and\s+(?:a\s+)?(?:half|quarter))?\s+)?late|late\s+by\s+(?:\d+|(?:half\s+an?|an?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)\s*(?:hours?|hrs?)(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)|(?:\d+\s*(?:min|mins|minutes?|m)|(?:half\s+an?|an?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)\s*(?:hours?|hrs?)(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)\s+(?:late|behind)|delayed|stuck\s+in\s+traffic|traffic\s+is\s+(?:bad|crazy|awful)|(?:train|subway|bus)\s+(?:is\s+)?(?:delayed|stuck)|sorry\s+i'?m\s+late)\b/;
    const late = arrivalCueMatch(t, lateRx, cue => !/\bdelayed$/.test(cue[0]));
    etaCue = late ?? STANDALONE_ETA_RX.exec(t) ?? DIRECT_ETA_RX.exec(t) ??
      arrivalCueMatch(t, /\b(?:on\s+(?:my|the)\s+way|omw|otw|en\s*route|head(?:ing|ed)\s+(?:over|there|now)|leaving\s+now|almost\s+there|(?:\d+\s*(?:min|mins|minutes?|m)|(?:half\s+an?|an?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)\s*(?:hours?|hrs?)(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)\s+(?:away|out)|(?:be\s+there|arriving|getting\s+there)\s+in\s+(?:about\s+)?(?:\d{1,3}\s*(?:min|mins|minutes?)|(?:half\s+an?|an?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)\s*(?:hours?|hrs?)(?:\s+and\s+(?:a\s+)?(?:half|quarter))?)|(?:walking|driving)\s+(?:over|there)|in\s+(?:an?\s+)?(?:uber|lyft|cab|taxi)|just\s+left)\b/);
    if (etaCue && (
      /\b(?:are|were|will|would|can|could)\s+you\b[^.!?,;\n]*$/.test(t.slice(0, etaCue.index)) ||
      /^[^.!?,;\n]*\?/.test(t.slice(etaCue.index))
    )) return undefined;
    if (late && /\ba\s+(?:bit|little)\b/.test(late[0])) return undefined;
    if (!late && arrivalCue(t, lateRx)) return undefined;
    if (etaCue && (/\band\s+(?:a\s+)?quarter\b/.test(t) || raw.search(COUPLE_ETA_RX) >= 0)) {
      if (late) return undefined;
      if (!late) {
        const before = t.slice(0, etaCue.index);
        const after = t.slice(etaCue.index + etaCue[0].length).replace(/(?:,\s*|\s+)thanks[.!]*$/, "");
        if (!/^(?:sorry[,!\s]+)?(?:(?:i'm|im|i am|i'll|i will)\s+)?$/.test(before)) return undefined;
        const direct = etaCue[0].search(ETA_RX) >= 0
          ? /^[.!]*$/.test(after)
          : STANDALONE_ETA_RX.test(after.replace(/^[\s,.;:!-]*/, ""));
        if (!direct) return undefined;
      }
    }
    if (etaCue) state = late ? "late" : "en_route";
    else if (taArrival?.state === "en_route" || teArrival?.state === "en_route") state = "en_route";
  }

  if (!state) return undefined;

  const etaMinutes = arrivalEtaMinutes(t, etaCue) ??
    (state === "en_route" ? taArrival?.etaMinutes ?? teArrival?.etaMinutes : undefined);
  const outfitMatch = OUTFIT_RX.exec(cleanedRaw) ?? OUTFIT_UNCOLORED_RX.exec(cleanedRaw);
  const safeOutfitCue = outfitMatch ? sanitizeArrivalCue(outfitMatch[1]!, lastNames) : undefined;
  const landmarkMatch = LANDMARK_RX.exec(cleanedRaw);
  const spotLandmark = landmarkMatch ? sanitizeArrivalCue(landmarkMatch[1]!, lastNames) : undefined;

  const cue = {
    ...(etaMinutes !== undefined ? { etaMinutes } : {}),
    ...(safeOutfitCue ? { safeOutfitCue } : {}),
    ...(spotLandmark ? { spotLandmark } : {}),
  };
  if (state !== "met") return { state, ...cue };
  return { state, wholeRosterMet, ...cue };
}

function formatSingleUpdate(firstName: string, update: ArrivalUpdate): string {
  const details = [
    update.safeOutfitCue ? `wearing ${update.safeOutfitCue}` : undefined,
    update.spotLandmark,
  ]
    .filter(Boolean)
    .join(", ");
  const suffix = details ? ` (${details})` : "";
  switch (update.state) {
    case "en_route":
      return `${firstName} is on the way${update.etaMinutes ? ` (about ${update.etaMinutes} min out)` : ""}.`;
    case "late":
      return `${firstName} is running${update.etaMinutes ? ` about ${update.etaMinutes} min` : " a few min"} late.`;
    case "arrived":
      return `${firstName} just arrived${suffix}.`;
    case "seated":
      return `${firstName} is seated${suffix}.`;
    case "cannot_find":
      return `${firstName} is looking for you${suffix}.`;
    case "met":
      return `${firstName} checked in that you found each other. Have a great time!`;
    case "venue_closed":
      return `${firstName} reported the spot is closed.`;
    case "venue_full":
      return `${firstName} reported the spot is full.`;
    default:
      return `${firstName} sent an arrival update${suffix}.`;
  }
}

export class MeetupCoordinator {
  private meetups = new Map<string, MeetupCoordRecord>();
  private readonly host: MeetupCoordHost;
  private readonly digestDebounceMs: number;
  private readonly onProvisionalNoShow?: (event: ProvisionalNoShowEvent) => void;

  constructor(
    host: MeetupCoordHost,
    opts: { digestDebounceMs?: number; onProvisionalNoShow?: (event: ProvisionalNoShowEvent) => void } = {},
  ) {
    this.host = host;
    this.digestDebounceMs = opts.digestDebounceMs ?? GROUP_DIGEST_DEBOUNCE_MS;
    this.onProvisionalNoShow = opts.onProvisionalNoShow;
  }

  registerMeetup(input: {
    meetupId: string;
    oppId?: string;
    app: AppId;
    city: City;
    startMs: number;
    participants: MemberId[];
    confirmed?: MemberId[];
    primaryVenueId: string;
    backupVenueId?: string;
    venueName?: string;
    venueAddress?: string;
    arrivalLandmark?: string;
  }): MeetupCoordRecord {
    const mode: "one_to_one" | "group" = input.participants.length >= 3 ? "group" : "one_to_one";
    const record: MeetupCoordRecord = {
      meetupId: input.meetupId,
      ...(input.oppId ? { oppId: input.oppId } : {}),
      app: input.app,
      city: input.city,
      mode,
      startMs: input.startMs,
      participants: [...input.participants],
      confirmed: [...(input.confirmed ?? input.participants)],
      primaryVenueId: input.primaryVenueId,
      ...(input.backupVenueId ? { backupVenueId: input.backupVenueId } : {}),
      activeVenueId: input.primaryVenueId,
      ...(input.venueName ? { venueName: input.venueName } : {}),
      ...(input.venueAddress ? { venueAddress: input.venueAddress } : {}),
      ...(input.arrivalLandmark ? { arrivalLandmark: input.arrivalLandmark } : {}),
      pivoted: false,
      preBriefSent: false,
      met: false,
      closed: false,
      noShowPingSent: false,
      waitingNotified: false,
      arrivedIds: [],
      checkedInIds: [],
      updates: [],
      pendingDigest: [],
    };
    this.meetups.set(record.meetupId, record);
    return record;
  }

  getMeetup(meetupId: string): MeetupCoordRecord | undefined {
    return this.meetups.get(meetupId);
  }

  backupPivotNoticeCurrent(meetupId: string, venueId: string, memberId: MemberId, nowMs: number): boolean {
    const meetup = this.meetups.get(meetupId);
    if (!meetup || meetup.closed || meetup.met || meetup.activeVenueId !== venueId || !meetup.confirmed.includes(memberId)) return false;
    const phase = evaluateMeetupPhase(nowMs, meetup.startMs, meetup.met);
    return phase === "pre_brief" || phase === "active_arrival";
  }

  waitingNoticeCurrent(meetupId: string, memberId: MemberId, nowMs: number): boolean {
    const meetup = this.meetups.get(meetupId);
    if (!meetup || meetup.closed || meetup.met || !meetup.confirmed.includes(memberId) || !meetup.arrivedIds.includes(memberId)) return false;
    if (!meetup.confirmed.some(id => !meetup.checkedInIds.includes(id))) return false;
    return evaluateMeetupPhase(nowMs, meetup.startMs, meetup.met) === "active_arrival";
  }

  arrivalRelayCurrent(meetupId: string, venueId: string, memberId: MemberId, nowMs: number): boolean {
    const meetup = this.meetups.get(meetupId);
    if (!meetup || meetup.closed || meetup.met || meetup.activeVenueId !== venueId || !meetup.confirmed.includes(memberId)) return false;
    const phase = evaluateMeetupPhase(nowMs, meetup.startMs, meetup.met);
    return phase === "pre_brief" || phase === "active_arrival";
  }

  applyBackupPivot(
    meetupId: string,
    venue: { id: string; name: string; address?: string; arrivalLandmark?: string },
  ): boolean {
    const meetup = this.meetups.get(meetupId);
    if (!meetup || meetup.closed || meetup.met) return false;
    meetup.activeVenueId = venue.id;
    meetup.backupVenueId = venue.id;
    meetup.pivoted = true;
    meetup.venueName = venue.name;
    if (venue.address !== undefined) meetup.venueAddress = venue.address;
    else delete meetup.venueAddress;
    if (venue.arrivalLandmark !== undefined) meetup.arrivalLandmark = venue.arrivalLandmark;
    else delete meetup.arrivalLandmark;
    meetup.pendingDigest = [];
    meetup.heldDigest = [];
    return true;
  }

  updateVenue(
    meetupId: string,
    venue: { id: string; name: string; address?: string; arrivalLandmark?: string; backupVenueId?: string },
  ): boolean {
    const meetup = this.meetups.get(meetupId);
    if (!meetup || meetup.closed || meetup.met) return false;
    meetup.primaryVenueId = venue.id;
    meetup.activeVenueId = venue.id;
    meetup.venueName = venue.name;
    if (venue.address !== undefined) meetup.venueAddress = venue.address;
    else delete meetup.venueAddress;
    if (venue.arrivalLandmark !== undefined) meetup.arrivalLandmark = venue.arrivalLandmark;
    else delete meetup.arrivalLandmark;
    if (venue.backupVenueId !== undefined) meetup.backupVenueId = venue.backupVenueId;
    else delete meetup.backupVenueId;
    return true;
  }

  addMember(meetupId: string, memberId: MemberId): void {
    const meetup = this.meetups.get(meetupId);
    if (!meetup || meetup.closed || meetup.met) return;
    if (!meetup.participants.includes(memberId)) meetup.participants.push(memberId);
    if (!meetup.confirmed.includes(memberId)) meetup.confirmed.push(memberId);
    if (meetup.participants.length >= 3) meetup.mode = "group";
  }

  activeMeetupFor(memberId: MemberId, nowMs: number): MeetupCoordRecord | undefined {
    let best: MeetupCoordRecord | undefined;
    let bestDist = Infinity;
    for (const m of this.meetups.values()) {
      if (m.closed || m.met) continue;
      if (!m.confirmed.includes(memberId)) continue;
      const phase = evaluateMeetupPhase(nowMs, m.startMs, m.met);
      if (phase !== "active_arrival" && phase !== "pre_brief") continue;
      const dist = Math.abs(m.startMs - nowMs);
      if (
        !best
        || dist < bestDist
        || (dist === bestDist && (m.startMs < best.startMs || (m.startMs === best.startMs && m.meetupId.localeCompare(best.meetupId) < 0)))
      ) {
        best = m;
        bestDist = dist;
      }
    }
    return best;
  }

  /** Record a late check-in handled by the existing groupLateArrival path without duplicating its relay. */
  recordLateCheckIn(meetupId: string, memberId: MemberId, nowMs: number): void {
    const meetup = this.meetups.get(meetupId);
    if (!meetup || meetup.closed || meetup.met) return;
    if (!meetup.checkedInIds.includes(memberId)) meetup.checkedInIds.push(memberId);
    meetup.updates.push({ meetupId, memberId, state: "late", at: nowMs });
  }

  private meetupHasMinor(meetup: MeetupCoordRecord): boolean {
    for (const id of meetup.participants) {
      const p = this.host.party(meetup.meetupId, id);
      if (!p || !canBeMatched(p.age)) return true;
    }
    return false;
  }

  /** True only when a teen meetup is on friendship/ntwrk and passes canonical teen-friend policy (2-year gap, teen readiness, !teenStopped, <= 6 cap). */
  private teenOnlyFriendMeetup(meetup: MeetupCoordRecord, nowMs: number): boolean {
    if (meetup.app !== "friendship" && meetup.app !== "ntwrk") return false;
    if (this.host.teenStopped?.()) return false;
    const uniqueIds = [...new Set(meetup.participants)];
    if (uniqueIds.length < 2 || uniqueIds.length > teenRosterMaximum) return false;
    let hasMinor = false;
    const parties: MeetupPartyInfo[] = [];
    for (const id of uniqueIds) {
      const p = this.host.party(meetup.meetupId, id);
      if (!p || !canJoin(p.age) || (!isMinor(p.age) && p.age !== ADULT_AGE)) return false;
      if (isMinor(p.age)) hasMinor = true;
      parties.push(p);
    }
    if (!hasMinor) return false;
    if (this.host.teenFriendRosterAllowed) {
      return this.host.teenFriendRosterAllowed(meetup.meetupId, uniqueIds, nowMs);
    }
    if (parties.some(p => p.teenReady !== true || typeof p.birthKey !== "number" || p.birthKey <= 0)) {
      return false;
    }
    const minDay = earliestDayKeyOf(nowMs);
    const maxDay = latestDayKeyOf(Math.max(nowMs, meetup.startMs));
    const sides = parties.map(p => ({
      adult: canBeMatched(p.age),
      ready: p.teenReady === true,
      birthKey: p.birthKey!,
    }));
    return rosterHasMinor(sides) && groupAgeAllowed(true, true, minDay, maxDay, sides);
  }

  private hasPanicWith(meetupId: string, a: MemberId, b: MemberId): boolean {
    if (a === b) return false;
    return this.host.panicTriggered?.(meetupId, a, b) === true
      || this.host.panicTriggered?.(meetupId, b, a) === true;
  }

  private meetupHasPanicFor(meetup: MeetupCoordRecord, memberId: MemberId): boolean {
    return meetup.confirmed.some(other => other !== memberId && this.hasPanicWith(meetup.meetupId, memberId, other));
  }

  private lastNamesFor(meetup: MeetupCoordRecord): string[] {
    const out: string[] = [];
    for (const id of meetup.participants) {
      const last = this.host.party(meetup.meetupId, id)?.lastName;
      if (last) out.push(last);
    }
    return out;
  }

  private locatesGroupAfterPartialMet(meetup: MeetupCoordRecord, senderId: MemberId, body: string): boolean {
    const [, found, missing] = GROUP_LOCATE_AFTER_PARTIAL_MET_RX.exec(normalizeArrivalText(body)) ?? [];
    if (!found || !missing || found === missing) return false;

    const peerNames = meetup.confirmed.filter(id => id !== senderId).flatMap(id => {
      const party = this.host.party(meetup.meetupId, id);
      return party?.confirmed ? [normalizeArrivalText(party.firstName)] : [];
    });
    return peerNames.filter(name => name === found).length === 1
      && (missing === "the group" || peerNames.filter(name => name === missing).length === 1);
  }

  private buildSafetyGuards(): { rawGuard: LeakGuard; outGuard: LeakGuard } {
    const facts = this.host.privateFacts();
    return {
      rawGuard: new LeakGuard({
        forbidden: facts.forbidden,
        canaries: facts.canaries,
        contacts: false,
      }),
      outGuard: new LeakGuard({
        forbidden: facts.forbidden,
        canaries: facts.canaries,
      }),
    };
  }

  private passesSafety(
    rawBody: string,
    rendered: string,
    senderId: MemberId,
    recipientId: MemberId,
    guards: { rawGuard: LeakGuard; outGuard: LeakGuard },
  ): { leakClean: boolean; safetyClean: boolean; reason?: string } {
    for (const rule of RELAY_RULES) {
      if (rule.re.test(rawBody) || rule.re.test(rendered)) {
        return { leakClean: true, safetyClean: false, reason: rule.code };
      }
    }
    if (this.host.ratesPhotos && (appearanceLeak(rawBody) || appearanceLeak(rendered))) {
      return { leakClean: true, safetyClean: false, reason: "rating:appearance" };
    }
    const rawLeaks = guards.rawGuard.check(rawBody, { exceptOwner: senderId });
    if (rawLeaks.length > 0) return { leakClean: false, safetyClean: true, reason: `leak:${rawLeaks[0]}` };
    const outLeaks = guards.outGuard.check(rendered, { exceptOwner: recipientId });
    if (outLeaks.length > 0) return { leakClean: false, safetyClean: true, reason: `leak:${outLeaks[0]}` };
    return { leakClean: true, safetyClean: true };
  }

  private resolveVenue(
    venueId: string,
    fallback?: MeetupCoordRecord,
  ): { name: string; address: string; landmark: string } {
    const v: VenueRecord | undefined = this.host.venues.getVenue(venueId);
    if (v) {
      return {
        name: v.name,
        address: v.address,
        landmark: v.arrivalLandmark,
      };
    }
    return {
      name: fallback?.venueName ?? venueId,
      address: fallback?.venueAddress ?? "",
      landmark: fallback?.arrivalLandmark ?? "near the main entrance",
    };
  }

  private resolveBackupVenue(id?: string): VenueRecord | undefined {
    if (!id) return undefined;
    return this.host.backupVenueForPivot ? this.host.backupVenueForPivot(id) : this.host.venues.getVenue(id);
  }

  private validBackupForMeetup(meetup: MeetupCoordRecord, candidate: VenueRecord | undefined, nowMs: number, requireAllAges: boolean): candidate is VenueRecord {
    if (!candidate || candidate.status !== "active" || isNameOnlyVenueListing(candidate)) return false;
    if (requireAllAges && !isVenueAllAges(candidate)) return false;
    const meetAt = Math.max(nowMs, meetup.startMs);
    if (candidate.hours.length > 0 && !isVenueOpenAt(candidate, tzForCity(meetup.city), meetAt, 60).open) return false;
    if (this.host.validateBackupVenue && !this.host.validateBackupVenue(meetup.meetupId, candidate, nowMs)) return false;
    return true;
  }

  private resolveValidatedBackup(meetup: MeetupCoordRecord, nowMs: number, requireAllAges: boolean): VenueRecord | undefined {
    const primaryBackup = this.resolveBackupVenue(meetup.backupVenueId);
    if (this.validBackupForMeetup(meetup, primaryBackup, nowMs, requireAllAges)) return primaryBackup;
    const fallback = this.host.fallbackBackupVenue?.(meetup.meetupId, nowMs);
    if (this.validBackupForMeetup(meetup, fallback, nowMs, requireAllAges)) return fallback;
    return undefined;
  }

  handleInbound(senderId: MemberId, body: string, nowMs: number, meetupId?: string): ArrivalHandleResult {
    const meetup = meetupId ? this.meetups.get(meetupId) : this.activeMeetupFor(senderId, nowMs);
    if (!meetup || meetup.closed || meetup.met) {
      return { handled: false, relayedTo: [] };
    }
    const phase = evaluateMeetupPhase(nowMs, meetup.startMs, meetup.met);
    if (phase === "before" || phase === "closed") {
      if (phase === "closed") meetup.closed = true;
      return { handled: false, meetupId: meetup.meetupId, phase, relayedTo: [] };
    }

    const arrival = parseArrivalText(body, this.lastNamesFor(meetup));
    if (!arrival) return { handled: false, meetupId: meetup.meetupId, phase, relayedTo: [] };

    const sender = this.host.party(meetup.meetupId, senderId);
    if (!sender || !sender.confirmed) return { handled: false, meetupId: meetup.meetupId, phase, relayedTo: [] };

    const locatingAfterPartialMet = phase === "active_arrival" && meetup.mode === "group"
      && arrival.state === "met" && !arrival.wholeRosterMet && this.locatesGroupAfterPartialMet(meetup, senderId, body);
    const parsed: ParsedArrival = locatingAfterPartialMet ? { state: "cannot_find" } : arrival;

    if (meetup.pivoted && (parsed.state === "venue_closed" || parsed.state === "venue_full")) {
      return { handled: true, meetupId: meetup.meetupId, phase, relayedTo: [] };
    }

    const anyMinorInEvent = this.meetupHasMinor(meetup);
    if (anyMinorInEvent) {
      if ((parsed.state === "venue_closed" || parsed.state === "venue_full") && this.teenOnlyFriendMeetup(meetup, nowMs)) {
        const reportedClosed = parsed.state === "venue_closed";
        const reportedFull = parsed.state === "venue_full";
        if (evaluateVenueQuarantine(reportedClosed, reportedFull)) {
          this.host.venues.quarantineVenue(meetup.activeVenueId, senderId, nowMs);
        }
        const backup = this.resolveValidatedBackup(meetup, nowMs, true);
        const canPivot = canPivotBackup(reportedClosed, reportedFull, !!backup, nowMs, meetup.startMs, meetup.pivoted);
        if (canPivot && backup) {
          const primaryName = this.resolveVenue(meetup.primaryVenueId, meetup).name;
          this.host.venues.upsertVenue(backup);
          this.applyBackupPivot(meetup.meetupId, backup);
          const relayedTo: MemberId[] = [];
          const reasonText = reportedFull ? "is full" : "is closed";
          const msg = `Quick pivot: ${primaryName} ${reasonText}, so the meetup moved to ${backup.name} (${backup.address}). Look for each other ${backup.arrivalLandmark}.`;
          const facts = this.host.privateFacts();
          const pivotGuard = new LeakGuard({
            forbidden: facts.forbidden,
            canaries: facts.canaries,
            allow: backup.address ? [backup.address] : [],
          });
          for (const recipientId of meetup.confirmed) {
            const rec = this.host.party(meetup.meetupId, recipientId);
            if (!rec || rec.optedOut || !canJoin(rec.age) || (!isMinor(rec.age) && rec.age !== ADULT_AGE)) continue;
            if (
              recipientId !== senderId &&
              (this.host.blocked(senderId, recipientId) ||
                this.hasPanicWith(meetup.meetupId, senderId, recipientId))
            ) {
              continue;
            }
            if (pivotGuard.check(msg, { exceptOwner: recipientId }).length > 0) continue;
            this.host.send(recipientId, msg, { meetupId: meetup.meetupId, kind: "backup_pivot" });
            relayedTo.push(recipientId);
          }
          return {
            handled: true,
            meetupId: meetup.meetupId,
            phase,
            state: parsed.state,
            relayedTo,
            pivotedToVenueId: backup.id,
          };
        }
        return { handled: true, meetupId: meetup.meetupId, phase, state: parsed.state, relayedTo: [] };
      }
      return {
        handled: false,
        meetupId: meetup.meetupId,
        phase,
        state: parsed.state,
        relayedTo: [],
        blockedReason: "minor_policy",
      };
    }

    const update: ArrivalUpdate = {
      meetupId: meetup.meetupId,
      memberId: senderId,
      state: parsed.state,
      at: nowMs,
      ...(parsed.etaMinutes !== undefined ? { etaMinutes: parsed.etaMinutes } : {}),
      ...(parsed.safeOutfitCue ? { safeOutfitCue: parsed.safeOutfitCue } : {}),
      ...(parsed.spotLandmark ? { spotLandmark: parsed.spotLandmark } : {}),
    };
    meetup.updates.push(update);
    this.host.onArrivalRecorded?.({
      meetupId: meetup.meetupId,
      memberId: senderId,
      state: parsed.state,
      ...(parsed.etaMinutes !== undefined ? { etaMinutes: parsed.etaMinutes } : {}),
      ...(parsed.safeOutfitCue ? { safeOutfitCue: parsed.safeOutfitCue } : {}),
      ...(meetup.backupVenueId ? { backupVenueId: meetup.backupVenueId } : {}),
      at: nowMs,
    });
    if (!meetup.checkedInIds.includes(senderId)) meetup.checkedInIds.push(senderId);
    if ((parsed.state === "arrived" || parsed.state === "seated") && !meetup.arrivedIds.includes(senderId)) {
      meetup.arrivedIds.push(senderId);
      if (meetup.arrivedIds.length === 1 || meetup.firstArrivedAtMs === undefined) {
        meetup.firstArrivedAtMs = Math.max(meetup.startMs, nowMs);
      }
    }

    if (parsed.state === "venue_closed" || parsed.state === "venue_full") {
      const reportedClosed = parsed.state === "venue_closed";
      const reportedFull = parsed.state === "venue_full";
      if (evaluateVenueQuarantine(reportedClosed, reportedFull)) {
        this.host.venues.quarantineVenue(meetup.activeVenueId, senderId, nowMs);
      }
      const backup = this.resolveValidatedBackup(meetup, nowMs, false);
      const canPivot = canPivotBackup(
        reportedClosed,
        reportedFull,
        !!backup,
        nowMs,
        meetup.startMs,
        meetup.pivoted,
      );
      const primaryName = this.resolveVenue(meetup.activeVenueId, meetup).name;
      if (canPivot && backup) {
        this.host.venues.upsertVenue(backup);
        this.applyBackupPivot(meetup.meetupId, backup);
        const relayedTo: MemberId[] = [];
        const msg = formatBackupVenuePivot(primaryName, backup.name, reportedFull ? "full" : "closed", {
          address: backup.address,
          landmark: backup.arrivalLandmark,
        });
        const facts = this.host.privateFacts();
        const pivotGuard = new LeakGuard({
          forbidden: facts.forbidden,
          canaries: facts.canaries,
          allow: backup.address ? [backup.address] : [],
        });
        for (const recipientId of meetup.confirmed) {
          const rec = this.host.party(meetup.meetupId, recipientId);
          if (!rec || rec.optedOut || !canBeMatched(rec.age)) continue;
          if (
            recipientId !== senderId &&
            (this.host.blocked(senderId, recipientId) ||
              this.hasPanicWith(meetup.meetupId, senderId, recipientId))
          ) {
            continue;
          }
          if (pivotGuard.check(msg, { exceptOwner: recipientId }).length > 0) continue;
          this.host.send(recipientId, msg, { meetupId: meetup.meetupId, kind: "backup_pivot" });
          relayedTo.push(recipientId);
        }
        return {
          handled: true,
          meetupId: meetup.meetupId,
          phase,
          state: parsed.state,
          relayedTo,
          pivotedToVenueId: backup.id,
        };
      }
      const noBackupMsg = reportedFull
        ? `Heads up: ${primaryName} was reported full and I don't have a verified backup nearby right now. Let me know if you find space nearby or want to pick another public spot.`
        : `Heads up: ${primaryName} was reported closed and I don't have a verified backup nearby right now. Let me know if you pick another public spot nearby or want to reschedule.`;
      const relayedTo: MemberId[] = [];
      const facts = this.host.privateFacts();
      const noBackupGuard = new LeakGuard({ forbidden: facts.forbidden, canaries: facts.canaries });
      for (const recipientId of meetup.confirmed) {
        const rec = this.host.party(meetup.meetupId, recipientId);
        if (!rec || rec.optedOut || !canBeMatched(rec.age)) continue;
        if (
          recipientId !== senderId &&
          (this.host.blocked(senderId, recipientId) ||
            this.hasPanicWith(meetup.meetupId, senderId, recipientId))
        ) {
          continue;
        }
        if (noBackupGuard.check(noBackupMsg, { exceptOwner: recipientId }).length > 0) continue;
        this.host.send(recipientId, noBackupMsg, { meetupId: meetup.meetupId, kind: "backup_pivot" });
        relayedTo.push(recipientId);
      }
      return { handled: true, meetupId: meetup.meetupId, phase, state: parsed.state, relayedTo, notifiedNoBackup: true };
    }

    if (parsed.state === "met") {
      const allMet = meetup.mode === "one_to_one" || parsed.wholeRosterMet;
      const nextPhase = evaluateMeetupPhase(nowMs, meetup.startMs, allMet);
      if (nextPhase === "closed") {
        meetup.met = allMet;
        meetup.closed = true;
        meetup.pendingDigest = [];
        meetup.heldDigest = [];
      }
      return { handled: true, meetupId: meetup.meetupId, phase: nextPhase, state: "met", relayedTo: [] };
    }

    const deltaMin = Math.floor((nowMs - meetup.startMs) / MINUTE);
    const earlyLateAllowed = phase === "pre_brief" && parsed.state === "late" && deltaMin >= LATE_NOTICE_EARLY_START_MIN;
    if (phase !== "active_arrival" && !earlyLateAllowed) {
      if (phase === "pre_brief") {
        const note = parsed.state === "late"
          ? `Got it — noted you're running${parsed.etaMinutes ? ` about ${parsed.etaMinutes} min` : ""} late. I'll keep everyone posted as meetup time gets closer.`
          : "Got it — noted. I'll keep everyone posted as meetup time gets closer.";
        if (!sender.optedOut) {
          this.host.send(senderId, note, { meetupId: meetup.meetupId, kind: "arrival_ack" });
        }
        return { handled: true, meetupId: meetup.meetupId, phase, state: parsed.state, relayedTo: [] };
      }
      return { handled: false, meetupId: meetup.meetupId, phase, state: parsed.state, relayedTo: [] };
    }
    const relayNowMs = earlyLateAllowed ? Math.max(nowMs, meetup.startMs - 30 * MINUTE) : nowMs;

    const rendered = formatSingleUpdate(sender.firstName, update);
    const recipients = meetup.confirmed.filter(id => id !== senderId);
    const allowedRecipients: MemberId[] = [];
    let blockedReason: string | undefined;
    const guards = this.buildSafetyGuards();

    for (const recipientId of recipients) {
      const rec = this.host.party(meetup.meetupId, recipientId);
      if (!rec) continue;
      const panicTriggered = Boolean(this.host.panicTriggered?.(meetup.meetupId, senderId, recipientId));
      if (panicTriggered) {
        blockedReason = "panic_triggered";
      }
      const safety = this.passesSafety(body, rendered, senderId, recipientId, guards);
      if (!safety.leakClean || !safety.safetyClean) {
        blockedReason = safety.reason;
      }
      const allowed = evaluateArrivalRelaySafe({
        senderAge: sender.age ?? 0,
        recipientAge: rec.age ?? 0,
        anyMinorInEvent,
        senderConfirmed: sender.confirmed,
        recipientConfirmed: rec.confirmed,
        blocked: this.host.blocked(senderId, recipientId),
        panicTriggered,
        senderOptedOut: sender.optedOut,
        recipientOptedOut: rec.optedOut,
        nowMs: relayNowMs,
        startMs: meetup.startMs,
        alreadyMet: meetup.met,
        passedSafetyAndLeakCheck: safety.leakClean && safety.safetyClean,
      });
      if (allowed) allowedRecipients.push(recipientId);
    }

    if (allowedRecipients.length === 0) {
      return {
        handled: true,
        meetupId: meetup.meetupId,
        phase,
        state: parsed.state,
        relayedTo: [],
        ...(blockedReason ? { blockedReason } : {}),
      };
    }

    if (meetup.mode === "group" && parsed.state !== "cannot_find") {
      meetup.pendingDigest.push(update);
      if (meetup.lastDigestAt === undefined) meetup.lastDigestAt = nowMs;
      if (nowMs - meetup.lastDigestAt >= this.digestDebounceMs) {
        const flushed = this.flushGroupDigest(meetup, nowMs);
        const held = (meetup.heldDigest ?? []).some(h => h.updates.includes(update));
        if (!sender.optedOut && (flushed.length > 0 || held)) {
          this.host.send(senderId, copy.arrivalUpdateQueued, { meetupId: meetup.meetupId, kind: "arrival_ack" });
        }
        return { handled: true, meetupId: meetup.meetupId, phase, state: parsed.state, relayedTo: flushed, ...(held ? { queuedDigest: true } : {}) };
      }
      if (!sender.optedOut) {
        this.host.send(senderId, copy.arrivalUpdateQueued, { meetupId: meetup.meetupId, kind: "arrival_ack" });
      }
      return { handled: true, meetupId: meetup.meetupId, phase, state: parsed.state, relayedTo: [], queuedDigest: true };
    }

    const relayedTo: MemberId[] = [];
    let deferred = false;
    for (const recipientId of allowedRecipients) {
      const result = this.host.send(recipientId, rendered, { meetupId: meetup.meetupId, kind: "arrival_relay" });
      if (result === "deferred") deferred = true;
      else if (result !== "refused") relayedTo.push(recipientId);
    }
    if (!sender.optedOut && !locatingAfterPartialMet && (relayedTo.length || deferred)) {
      this.host.send(senderId, copy.arrivalUpdateQueued, { meetupId: meetup.meetupId, kind: "arrival_ack" });
    }
    return { handled: true, meetupId: meetup.meetupId, phase, state: parsed.state, relayedTo };
  }

  private flushGroupDigest(meetup: MeetupCoordRecord, nowMs: number): MemberId[] {
    const anyMinorInEvent = this.meetupHasMinor(meetup);
    const heldBefore = meetup.heldDigest ?? [];
    if ((meetup.pendingDigest.length === 0 && heldBefore.length === 0) || meetup.closed || meetup.met || anyMinorInEvent) return [];
    const phase = evaluateMeetupPhase(nowMs, meetup.startMs, meetup.met);
    if (phase !== "active_arrival") return [];
    const fresh = meetup.pendingDigest.splice(0, meetup.pendingDigest.length);
    meetup.heldDigest = [];
    meetup.lastDigestAt = nowMs;
    const sentTo: MemberId[] = [];
    const guards = this.buildSafetyGuards();

    for (const recipientId of meetup.confirmed) {
      const rec = this.host.party(meetup.meetupId, recipientId);
      if (!rec) continue;
      const batch = [...(heldBefore.find(h => h.memberId === recipientId)?.updates ?? []), ...fresh];
      const lines: string[] = [];
      for (const u of batch) {
        if (u.memberId === recipientId) continue;
        const sender = this.host.party(meetup.meetupId, u.memberId);
        if (!sender) continue;
        const line = formatSingleUpdate(sender.firstName, u);
        const panicTriggered = Boolean(this.host.panicTriggered?.(meetup.meetupId, u.memberId, recipientId));
        const safety = this.passesSafety(line, line, u.memberId, recipientId, guards);
        const ok = evaluateArrivalRelaySafe({
          senderAge: sender.age ?? 0,
          recipientAge: rec.age ?? 0,
          anyMinorInEvent,
          senderConfirmed: sender.confirmed,
          recipientConfirmed: rec.confirmed,
          blocked: this.host.blocked(u.memberId, recipientId),
          panicTriggered,
          senderOptedOut: sender.optedOut,
          recipientOptedOut: rec.optedOut,
          nowMs,
          startMs: meetup.startMs,
          alreadyMet: meetup.met,
          passedSafetyAndLeakCheck: safety.leakClean && safety.safetyClean,
        });
        if (ok) lines.push(line);
      }
      if (lines.length > 0) {
        const digest = `${arrivalDigestPrefix}${lines.join(" ")}`;
        const result = this.host.send(recipientId, digest, { meetupId: meetup.meetupId, kind: "arrival_relay", digest: true });
        if (result === "refused" || result === "deferred") meetup.heldDigest.push({ memberId: recipientId, updates: batch });
        else sentTo.push(recipientId);
      }
    }
    return sentTo;
  }

  tick(nowMs: number, opts: { proactiveBriefs?: boolean } = {}): {
    preBriefs: string[];
    digestsFlushed: string[];
    noShowPings: string[];
    waitingNotices: string[];
    closed: string[];
  } {
    const proactiveBriefs = opts.proactiveBriefs ?? true;
    const summary = {
      preBriefs: [] as string[],
      digestsFlushed: [] as string[],
      noShowPings: [] as string[],
      waitingNotices: [] as string[],
      closed: [] as string[],
    };

    for (const meetup of this.meetups.values()) {
      if (meetup.closed) continue;
      const phase = evaluateMeetupPhase(nowMs, meetup.startMs, meetup.met);

      if (phase === "closed" || meetup.met) {
        if (!meetup.met && meetup.arrivedIds.length > 0) {
          const missingMemberIds = meetup.confirmed.filter(id => !meetup.checkedInIds.includes(id));
          if (missingMemberIds.length > 0) {
            this.onProvisionalNoShow?.({
              oppId: meetup.meetupId,
              missingMemberIds,
              arrivedMemberIds: [...meetup.arrivedIds],
              at: nowMs,
            });
          }
        }
        meetup.closed = true;
        meetup.pendingDigest = [];
        meetup.heldDigest = [];
        summary.closed.push(meetup.meetupId);
        continue;
      }

      if (this.meetupHasMinor(meetup)) {
        if (proactiveBriefs && this.preBriefDue(meetup, phase, nowMs) && this.teenOnlyFriendMeetup(meetup, nowMs)) {
          const v = this.resolveVenue(meetup.activeVenueId, meetup);
          const when = whenPhrase(meetup.startMs, tzForCity(meetup.city));
          const addr = v.address ? ` (${v.address})` : "";
          const held: MemberId[] = [];
          for (const id of this.preBriefRecipients(meetup)) {
            const rec = this.host.party(meetup.meetupId, id);
            if (!rec || rec.optedOut || !canJoin(rec.age) || (!isMinor(rec.age) && rec.age !== ADULT_AGE)) continue;
            const brief = `Heads up for ${when}: ${v.name}${addr}. Meet ${v.landmark}.`;
            if (this.host.send(id, brief, { meetupId: meetup.meetupId, kind: "pre_brief" }) === "deferred") held.push(id);
          }
          this.settlePreBrief(meetup, held);
          summary.preBriefs.push(meetup.meetupId);
        }
        continue;
      }

      if (proactiveBriefs && this.preBriefDue(meetup, phase, nowMs)) {
        const v = this.resolveVenue(meetup.activeVenueId, meetup);
        const backup = meetup.backupVenueId ? this.host.venues.getVenue(meetup.backupVenueId) : undefined;
        const backupNote = backup && !isNameOnlyVenueListing(backup) ? ` Backup: ${backup.name}.` : "";
        const when = whenPhrase(meetup.startMs, tzForCity(meetup.city));
        const held: MemberId[] = [];
        for (const id of this.preBriefRecipients(meetup)) {
          const rec = this.host.party(meetup.meetupId, id);
          if (!rec || rec.optedOut || !canBeMatched(rec.age)) continue;
          const others = meetup.confirmed
            .filter(x => x !== id && !this.host.blocked(id, x))
            .map(x => this.host.party(meetup.meetupId, x)?.firstName)
            .filter((n): n is string => !!n);
          const withWho = others.length ? ` with ${others.join(", ")}` : "";
          const addr = v.address ? ` (${v.address})` : "";
          const brief = `Heads up for ${when}${withWho}: ${v.name}${addr}. Meet ${v.landmark}.${backupNote} Text me when you head over or arrive and I'll help you find each other.`;
          if (this.host.send(id, brief, { meetupId: meetup.meetupId, kind: "pre_brief" }) === "deferred") held.push(id);
        }
        this.settlePreBrief(meetup, held);
        summary.preBriefs.push(meetup.meetupId);
      }

      if (phase === "active_arrival" && meetup.mode === "group" && (meetup.pendingDigest.length > 0 || (meetup.heldDigest?.length ?? 0) > 0)) {
        if (meetup.lastDigestAt === undefined || nowMs - meetup.lastDigestAt >= this.digestDebounceMs) {
          const sent = this.flushGroupDigest(meetup, nowMs);
          if (sent.length > 0) summary.digestsFlushed.push(meetup.meetupId);
        }
      }

      if (phase === "active_arrival" && meetup.confirmed.length >= 2 && meetup.arrivedIds.length > 0) {
        const missingIds = meetup.confirmed.filter(id => !meetup.checkedInIds.includes(id));
        const partnerCheckedIn = missingIds.length === 0;
        const arrivedAtMs = meetup.firstArrivedAtMs ?? meetup.startMs;
        const decision = evaluateNoShow(
          nowMs,
          arrivedAtMs,
          meetup.arrivedIds.length > 0,
          partnerCheckedIn,
          meetup.noShowPingSent,
          meetup.waitingNotified,
        );

        if (decision === "ping_late") {
          meetup.noShowPingSent = true;
          for (const id of missingIds) {
            const rec = this.host.party(meetup.meetupId, id);
            if (!rec || rec.optedOut || !canBeMatched(rec.age)) continue;
            if (this.meetupHasPanicFor(meetup, id)) continue;
            this.host.send(id, noShowPingText, {
              meetupId: meetup.meetupId,
              kind: "no_show_ping",
            });
          }
          summary.noShowPings.push(meetup.meetupId);
        } else if (decision === "notify_waiting") {
          meetup.waitingNotified = true;
          for (const id of meetup.arrivedIds) {
            const rec = this.host.party(meetup.meetupId, id);
            if (!rec || rec.optedOut || !canBeMatched(rec.age)) continue;
            if (this.meetupHasPanicFor(meetup, id)) continue;
            this.host.send(
              id,
              "Still haven't heard back from the others. No pressure to keep waiting if you'd rather head out — let me know how it goes.",
              { meetupId: meetup.meetupId, kind: "waiting_notice" },
            );
          }
          summary.waitingNotices.push(meetup.meetupId);
        }
      }
    }

    return summary;
  }

  private preBriefDue(meetup: MeetupCoordRecord, phase: MeetupPhase, nowMs: number): boolean {
    if (meetup.preBriefSent) return false;
    return phase === "pre_brief" || (meetup.preBriefHeld !== undefined && phase === "active_arrival" && nowMs < meetup.startMs);
  }

  private preBriefRecipients(meetup: MeetupCoordRecord): MemberId[] {
    const held = meetup.preBriefHeld;
    return held ? meetup.confirmed.filter(id => held.includes(id) && !meetup.checkedInIds.includes(id)) : meetup.confirmed;
  }

  private settlePreBrief(meetup: MeetupCoordRecord, held: MemberId[]): void {
    meetup.preBriefSent = held.length === 0;
    if (held.length > 0) meetup.preBriefHeld = held;
    else delete meetup.preBriefHeld;
  }

  close(meetupId: string): void {
    for (const m of this.meetups.values()) {
      if (m.meetupId !== meetupId && m.oppId !== meetupId) continue;
      m.closed = true;
      m.pendingDigest = [];
      m.heldDigest = [];
    }
  }

  removeMember(memberId: MemberId, meetupId?: string): void {
    for (const m of this.meetups.values()) {
      if (meetupId !== undefined && m.meetupId !== meetupId && m.oppId !== meetupId) continue;
      m.participants = m.participants.filter(id => id !== memberId);
      m.confirmed = m.confirmed.filter(id => id !== memberId);
      m.arrivedIds = m.arrivedIds.filter(id => id !== memberId);
      m.checkedInIds = m.checkedInIds.filter(id => id !== memberId);
      m.pendingDigest = m.pendingDigest.filter(u => u.memberId !== memberId);
      if (m.heldDigest) {
        m.heldDigest = m.heldDigest
          .filter(entry => entry.memberId !== memberId)
          .map(entry => ({ ...entry, updates: entry.updates.filter(u => u.memberId !== memberId) }))
          .filter(entry => entry.updates.length > 0);
      }
      if (m.confirmed.length < 2) {
        m.closed = true;
        m.pendingDigest = [];
        m.heldDigest = [];
      }
    }
  }

  forgetMembers(memberIds: ReadonlySet<MemberId>, keptOpps: ReadonlySet<string> = new Set()): void {
    if (memberIds.size === 0) return;
    for (const [id, meetup] of this.meetups) {
      const roster = [...meetup.participants, ...meetup.confirmed, ...meetup.arrivedIds, ...meetup.checkedInIds, ...meetup.updates.map(update => update.memberId)];
      if (!roster.some(memberId => memberIds.has(memberId))) continue;
      if (!meetup.oppId || !keptOpps.has(meetup.oppId)) { this.meetups.delete(id); continue; }
      for (const memberId of memberIds) this.removeMember(memberId, id);
      meetup.participants = meetup.participants.filter(memberId => !memberIds.has(memberId));
      meetup.updates = meetup.updates.filter(update => !memberIds.has(update.memberId));
    }
  }

  exportState(clone = true): MeetupCoordState {
    const state: MeetupCoordState = { meetups: [...this.meetups.values()] };
    return clone ? (JSON.parse(JSON.stringify(state)) as MeetupCoordState) : state;
  }

  importState(state: MeetupCoordState | undefined, clone = true): void {
    this.meetups.clear();
    if (!state) return;
    for (const m of state.meetups ?? []) {
      this.meetups.set(m.meetupId, clone ? (JSON.parse(JSON.stringify(m)) as MeetupCoordRecord) : m);
    }
  }
}
