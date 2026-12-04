import { classifyYesNo, DAY, fromLocal, HOUR, localParts, MINUTE, type MemberId } from "@thenetwork/core";
import { sha256 } from "@thenetwork/engine/src/hash.ts";
import { rescheduleDraftCurrent } from "../../core/src/generated/meetingReschedule.ts";
import { NY } from "./outreach.ts";

export type RescheduleDraft = {
  ref: string;
  revision: number;
  originalAt: number;
  proposedAt: number;
  expiresAt: number;
  roster: MemberId[];
  offered: MemberId[];
  /** Only in-process callers without a separate delivery queue use these delivery times. */
  deliveredAt?: Record<MemberId, number>;
  accepted: MemberId[];
};

export type RescheduleCommand =
  | { kind: "request"; originalAt: number; proposedAt: number }
  | { kind: "vote"; ref: string; accepted: boolean }
  | { kind: "format" };

export function localBookingStart(at: number, tz: string = NY): string {
  const { year, month, day, hour, minute } = localParts(at, tz);
  const twoDigits = (n: number) => String(n).padStart(2, "0");
  return `${year}-${twoDigits(month)}-${twoDigits(day)} ${twoDigits(hour)}:${twoDigits(minute)}`;
}

const meetingStartFormats = new Map<string, Intl.DateTimeFormat>();
export const describeBookingStart = (at: number, tz: string = NY): string => {
  let fmt = meetingStartFormats.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, weekday: "long", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
    });
    meetingStartFormats.set(tz, fmt);
  }
  return fmt.format(at);
};

const LOCAL_START = "(\\d{4}-\\d{2}-\\d{2} (?:[01]\\d|2[0-3]):[0-5]\\d)";
const REQUEST = new RegExp(`^RESCHEDULE ${LOCAL_START} TO ${LOCAL_START}$`, "i");
const VOTE = /^RESCHEDULE (YES|NO) ([a-p]{16})$/i;

const NATURAL_DAY_TOKEN = "sunday|sun|monday|mon|tuesday|tues|tue|wednesday|weds|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat|today|tomorrow|tmrw|tmr";
const NATURAL_TIME_TOKEN = "\\d{1,2}(?::[0-5]\\d)?\\s*(?:a\\.?m\\.?|p\\.?m\\.?)?";
const NATURAL_RESCHEDULE_WITH_ORIG = new RegExp(
  `^(?:(?:can|could)\\s+we\\s+|please\\s+|let'?s\\s+)?(?:move|push|reschedule|shift|change)\\s+(?:(?:my|our|the)\\s+(?:meeting|meetup|date|plan)\\s+(?:on|from)\\s+)?(?<origDay>${NATURAL_DAY_TOKEN})(?:\\s+(?:at\\s+)?(?<origTime>${NATURAL_TIME_TOKEN}))?\\s+to\\s+(?<propDay>${NATURAL_DAY_TOKEN})(?:\\s+(?:at\\s+)?(?<propTime>${NATURAL_TIME_TOKEN}))?\\s*[.!?]*$`,
  "i",
);
const NATURAL_RESCHEDULE_SINGLE = new RegExp(
  `^(?:(?:can|could)\\s+we\\s+|please\\s+|let'?s\\s+)?(?:move|push|reschedule|shift|change)\\s+(?:my|our|the|it)(?:\\s+(?:meeting|meetup|date|plan))?\\s+to\\s+(?<propDay>${NATURAL_DAY_TOKEN})(?:\\s+(?:at\\s+)?(?<propTime>${NATURAL_TIME_TOKEN}))?\\s*[.!?]*$`,
  "i",
);

const DAY_TO_LOCAL_WEEKDAY: Record<string, number> = {
  mon: 0, monday: 0,
  tue: 1, tues: 1, tuesday: 1,
  wed: 2, weds: 2, wednesday: 2,
  thu: 3, thur: 3, thurs: 3, thursday: 3,
  fri: 4, friday: 4,
  sat: 5, saturday: 5,
  sun: 6, sunday: 6,
};

function parse12hClock(raw: string, preferEvening = true): { hour: number; minute: number } | undefined {
  const m = /^(\d{1,2})(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)?$/i.exec(raw.trim());
  if (!m) return undefined;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const meridiem = m[3]?.replace(/\./g, "").toLowerCase();
  if (meridiem) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (meridiem === "pm" ? 12 : 0);
  } else {
    if (hour > 23) return undefined;
    if (hour >= 1 && hour <= 7) hour += 12;
    else if (preferEvening && hour >= 8 && hour <= 10) hour += 12;
  }
  return { hour, minute };
}

function resolveNaturalDayTarget(dayToken: string, now: number, tz: string): { weekday: number; dayOffset?: number } | undefined {
  const key = dayToken.toLowerCase();
  const lp = localParts(now, tz);
  if (key === "today") return { weekday: lp.weekday, dayOffset: 0 };
  if (key === "tomorrow" || key === "tmrw" || key === "tmr") return { weekday: (lp.weekday + 1) % 7, dayOffset: 1 };
  const weekday = DAY_TO_LOCAL_WEEKDAY[key];
  return weekday === undefined ? undefined : { weekday };
}

function nextLocalOccurrence(
  dayToken: string,
  clock: { hour: number; minute: number },
  anchorMs: number,
  tz: string,
  minMs: number,
): number | undefined {
  const target = resolveNaturalDayTarget(dayToken, anchorMs, tz);
  if (!target) return undefined;
  const lp = localParts(anchorMs, tz);
  const startOffset = target.dayOffset ?? ((target.weekday - lp.weekday + 7) % 7);
  for (let step = startOffset; step <= 14; step += target.dayOffset !== undefined ? 15 : 7) {
    const day = new Date(Date.UTC(lp.year, lp.month - 1, lp.day + step));
    const two = (n: number) => String(n).padStart(2, "0");
    const stamp = `${day.getUTCFullYear()}-${two(day.getUTCMonth() + 1)}-${two(day.getUTCDate())} ${two(clock.hour)}:${two(clock.minute)}`;
    const at = exactLocalStart(stamp, tz);
    if (at === undefined || at > minMs) return at;
  }
  return undefined;
}

interface NaturalRescheduleRequestContext {
  now: number;
  receivedAt?: number;
  tz?: string;
  bookings?: readonly { meetingAt?: number }[];
}

/** Parse a natural 12-hour reschedule request ("move Thursday to Friday at 7", "can we push Friday to Saturday at 6:30pm"). */
export function parseNaturalRescheduleRequest(
  raw: string,
  { now, receivedAt = now, tz = NY, bookings }: NaturalRescheduleRequestContext,
): Extract<RescheduleCommand, { kind: "request" }> | undefined {
  const dateAnchor = Math.min(receivedAt, now);
  const text = naturalRescheduleText(raw);
  const withOrig = NATURAL_RESCHEDULE_WITH_ORIG.exec(text);
  const single = withOrig ? undefined : NATURAL_RESCHEDULE_SINGLE.exec(text);
  const match = withOrig ?? single;
  if (!match?.groups?.propDay) return undefined;

  const upcoming = (bookings ?? [])
    .map(b => b.meetingAt)
    .filter((at): at is number => typeof at === "number" && at > now);

  let originalAt: number | undefined;
  let origEvening = true;

  if (withOrig?.groups?.origDay) {
    const origTarget = resolveNaturalDayTarget(withOrig.groups.origDay, dateAnchor, tz);
    if (!origTarget) return undefined;
    const origClock = withOrig.groups.origTime ? parse12hClock(withOrig.groups.origTime, true) : undefined;
    if (withOrig.groups.origTime && !origClock) return undefined;
    if (bookings) {
      const matching = upcoming.filter(at => {
        const lp = localParts(at, tz);
        if (lp.weekday !== origTarget.weekday) return false;
        if (origTarget.dayOffset !== undefined) {
          const anchor = localParts(dateAnchor, tz);
          const expected = new Date(Date.UTC(anchor.year, anchor.month - 1, anchor.day + origTarget.dayOffset));
          if (lp.year !== expected.getUTCFullYear() || lp.month !== expected.getUTCMonth() + 1 || lp.day !== expected.getUTCDate()) return false;
        }
        if (origClock && (lp.hour !== origClock.hour || lp.minute !== origClock.minute)) return false;
        return true;
      });
      if (matching.length !== 1) return undefined;
      originalAt = matching[0]!;
    } else {
      const fallbackClock = origClock ?? (match.groups.propTime ? parse12hClock(match.groups.propTime, true) : undefined) ?? { hour: 19, minute: 0 };
      originalAt = nextLocalOccurrence(withOrig.groups.origDay, fallbackClock, dateAnchor, tz, dateAnchor);
    }
  } else {
    if (upcoming.length !== 1) return undefined;
    originalAt = upcoming[0]!;
  }

  if (originalAt === undefined || originalAt <= now) return undefined;
  const origParts = localParts(originalAt, tz);
  origEvening = origParts.hour >= 16;
  const propClock = match.groups.propTime
    ? parse12hClock(match.groups.propTime, origEvening)
    : { hour: origParts.hour, minute: origParts.minute };
  if (!propClock) return undefined;

  const proposedAt = nextLocalOccurrence(match.groups.propDay, propClock, dateAnchor, tz, dateAnchor);
  if (proposedAt === undefined || proposedAt <= now || proposedAt === originalAt) return undefined;
  // Keep natural proposals within a reasonable 14-day horizon from originalAt/now.
  if (proposedAt > Math.max(now, originalAt) + 14 * DAY) return undefined;
  return { kind: "request", originalAt, proposedAt };
}

function naturalRescheduleText(raw: string): string {
  return raw.trim().replace(/[‘’ʼ]/g, "'").replace(/\s+/g, " ");
}

export function parseNamedRescheduleRequest(raw: string, context: Required<NaturalRescheduleRequestContext>): RescheduleCommand | undefined {
  if (!NATURAL_RESCHEDULE_WITH_ORIG.test(naturalRescheduleText(raw))) return;
  return parseNaturalRescheduleRequest(raw, context) ?? { kind: "format" };
}

/** Accept a bare YES/NO reply when a member has exactly one pending reschedule offer. */
export function parseSingleOfferRescheduleVote(
  raw: string,
  pendingOfferRefs: readonly string[],
): Extract<RescheduleCommand, { kind: "vote" }> | undefined {
  if (pendingOfferRefs.length !== 1) return undefined;
  const text = raw.trim();
  if (!text || text.length > 40) return undefined;
  const answer = classifyYesNo(text);
  if (answer === "yes") return { kind: "vote", accepted: true, ref: pendingOfferRefs[0]! };
  if (answer === "no") return { kind: "vote", accepted: false, ref: pendingOfferRefs[0]! };
  return undefined;
}

/** A repeated or nonexistent local wall time cannot identify an exact meeting start. */
function exactLocalStart(value: string, tz: string = NY): number | undefined {
  const [year, month, day, hour, minute] = value.split(/[- :]/).map(Number) as [number, number, number, number, number];
  const at = fromLocal(year, month, day, hour, tz) + minute * MINUTE;
  return localBookingStart(at, tz) === value && localBookingStart(at - HOUR, tz) !== value && localBookingStart(at + HOUR, tz) !== value ? at : undefined;
}

export interface RescheduleParseContext {
  now?: number;
  bookings?: readonly { meetingAt?: number }[];
  pendingOfferRefs?: readonly string[];
}

export function parseRescheduleCommand(raw: string, tz: string = NY, ctx?: RescheduleParseContext): RescheduleCommand | undefined {
  const text = raw.trim().replace(/\s+/g, " ");
  if (/^RESCHEDULE\b/i.test(text)) {
    const vote = VOTE.exec(text);
    if (vote) return { kind: "vote", accepted: vote[1]!.toLowerCase() === "yes", ref: vote[2]!.toLowerCase() };
    const request = REQUEST.exec(text);
    if (request) {
      const originalAt = exactLocalStart(request[1]!, tz);
      const proposedAt = exactLocalStart(request[2]!, tz);
      if (originalAt !== undefined && proposedAt !== undefined) return { kind: "request", originalAt, proposedAt };
    }
    if (ctx?.now !== undefined) {
      const natural = parseNaturalRescheduleRequest(text, { now: ctx.now, tz, bookings: ctx.bookings });
      if (natural) return natural;
    }
    return { kind: "format" };
  }
  if (ctx?.pendingOfferRefs?.length === 1) {
    const singleVote = parseSingleOfferRescheduleVote(text, ctx.pendingOfferRefs);
    if (singleVote) return singleVote;
  }
  if (ctx?.now !== undefined) {
    const natural = parseNaturalRescheduleRequest(text, { now: ctx.now, tz, bookings: ctx.bookings });
    if (natural) return natural;
  }
  return undefined;
}

const SIMPLE_VOTE_YES = /^(?:yes|yeah|yep|yup|ya|sure|sounds?\s+good|works?(?:\s+for\s+me)?|that\s+works|perfect|great|ok|okay|fine\s+by\s+me|all\s+good|👍)[.!\s]*$/i;
const SIMPLE_VOTE_NO = /^(?:no|nope|nah|can'?t(?:\s+make\s+it)?|cannot|doesn'?t\s+work|won'?t\s+work|keep\s+(?:the\s+)?original|decline|pass)[.!\s]*$/i;
const NATURAL_RESCHEDULE_CUE = /\b(?:reschedule|re-schedule|move\s+(?:it|our|the|this)|push\s+(?:it|back|our|the)|shift\s+(?:it|our|the)|bump\s+(?:it|our|the)|change\s+(?:the\s+)?(?:time|day)|can\s+we\s+do|could\s+we\s+do|how\s+about|different\s+(?:time|day))\b/i;
const RELATIVE_SHIFT_RX = /\b(?:(half)\s+(?:an?\s+)?(?:hours?|hrs?|hr)\b(?:\s*(?:and\s*)?(?:((?<![\d.])\d{1,2})\s*(?:minutes?|mins?|min|m)\b|a\s+half\b))?|(an?|one|(?<![\d.])\d{1,2}(?:\.\d+)?)\s*(?:hours?|hrs?|hr)\b(?:\s*(?:and\s*)?(?:((?<![\d.])\d{1,2})\s*(?:minutes?|mins?|min|m)\b|a\s+half\b))?|(?:((?<![\d.])\d{1,2})\s*(?:minutes?|mins?|min|m)\b))\s*(later|back|earlier|up)\b/i;
const RELATIVE_SHIFT_PREFIX_RX = /\b(?:push|move|shift|bump)\s+(?:(?:it|our|the|this)(?:\s+(?:meeting|meetup|date|plan))?\s+)?(back|earlier|later|up)\s+(?:by\s+)?(?:(half)\s+(?:an?\s+)?(?:hours?|hrs?|hr)\b(?:\s*(?:and\s*)?(?:((?<![\d.])\d{1,2})\s*(?:minutes?|mins?|min|m)\b|a\s+half\b))?|(an?|one|(?<![\d.])\d{1,2}(?:\.\d+)?)\s*(?:hours?|hrs?|hr)\b(?:\s*(?:and\s*)?(?:((?<![\d.])\d{1,2})\s*(?:minutes?|mins?|min|m)\b|a\s+half\b))?|(?:((?<![\d.])\d{1,2})\s*(?:minutes?|mins?|min|m)\b))/i;
const NEGATED_SHIFT_RX = /\b(?:don['’]?t|do\s+not|can['’]?t|cannot|won['’]?t|shouldn['’]?t|never|no\s+need\s+to|(?<!why\s+)not)\s+(?:want\s+to\s+|need\s+to\s+)?(?:push|move|shift|bump)\b[^.!?,]*$/i;
const HALF_TAIL_RX = /\band\s+a\s*$/i;
const CLOCK_TIME_RX = /\b(?:at\s+)?(\d{1,2})(?::([0-5]\d))?\s*(?:(?:to|-|–)\s*(\d{1,2})(?::[0-5]\d)?\s*)?(am|pm|a\.m\.|p\.m\.)\b|\b(?:(?:at|to)\s+)([01]?\d|2[0-3]):([0-5]\d)\b/i;
// A daypart's default hour, the local-time range an explicit 12-hour HH:MM must
// fall inside to be kept (otherwise the daypart default is kept), and whether the
// daypart reads 12-hour times as AM (12 -> 0) or PM (12 -> 12).
// Ranges (local time): morning 00:00-11:59, afternoon 12:00-16:59,
// evening 17:00-20:59, night 21:00-04:59 (wraps past midnight, end 29 == 05:00).
// Night's 00:00-04:59 part belongs to the next calendar day, so an explicit
// HH:MM there falls back to the night default (this parser only returns a
// clock for the target date); its 21:00-23:59 part is unreachable because
// 12-hour times read as AM. Both are handled in the range check below.
// "noon" and "tonight" keep the old read (no range check): noon is a point in
// time and tonight spans the evening/night boundary.
const DAYPARTS: { rx: RegExp; hour: number; range?: [number, number]; am?: boolean }[] = [
  { rx: /\b(?:morning|breakfast)\b/i, hour: 10, range: [0, 12], am: true },
  { rx: /\b(?:noon|lunch|midday)\b/i, hour: 12 },
  { rx: /\bafternoon\b/i, hour: 15, range: [12, 17], am: false },
  { rx: /\b(?:evening|dinner)\b/i, hour: 19, range: [17, 21], am: false },
  { rx: /\btonight\b/i, hour: 19 },
  { rx: /\bnight\b/i, hour: 19, range: [21, 29], am: true },
];
const DAY_REF_RX = /\b(today|tonight|tomorrow|tmrw|tmr|(?:next\s+)?(?:sunday|sun|monday|mon|tuesday|tues|tue|wednesday|weds|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat))\b/i;
const ISO_PROPOSED_RX = /\b(\d{4}-\d{2}-\d{2})(?:\s+(?:at\s+)?|\s+)([01]?\d|2[0-3]):([0-5]\d)\b/i;
const TARGET_AFTER_TO_RX = /\bto\s+(?:at\s+)?(?:\d{4}-\d{2}-\d{2}|(?:next\s+)?(?:today|tonight|tomorrow|tmrw|tmr|sunday|sun|monday|mon|tuesday|tues|tue|wednesday|weds|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat)|\d{1,2}(?::[0-5]\d)?\s*(?:am|pm|a\.m\.|p\.m\.)|[01]?\d:[0-5]\d|2[0-3]:[0-5]\d|morning|breakfast|noon|lunch|midday|afternoon|evening|dinner|night)\b[\s\S]*$/i;

function parseClockTime(text: string, preferEvening = true): { hour: number; minute: number } | undefined {
  const m = CLOCK_TIME_RX.exec(text);
  if (m) {
    if (m[1] !== undefined && m[4] !== undefined) {
      let hour = Number(m[1]);
      const minute = m[2] ? Number(m[2]) : 0;
      const mer = m[4].toLowerCase().startsWith("p") ? "pm" : "am";
      if (hour < 1 || hour > 12) return undefined;
      if (mer === "pm" && hour < 12) hour += 12;
      if (mer === "am" && hour === 12) hour = 0;
      if (m[3] !== undefined && mer === "pm" && hour > Number(m[3]) % 12 + 12) hour -= 12;
      return { hour, minute };
    }
    if (m[5] !== undefined && m[6] !== undefined) {
      if (m[5].startsWith("0") || Number(m[5]) >= 13) return { hour: Number(m[5]), minute: Number(m[6]) };
      return parse12hClock(`${m[5]}:${m[6]}`, preferEvening);
    }
  }
  return undefined;
}

// An HH:MM after "not" / "instead of" / "till" / "until" / "anything but" /
// "can't do" is a rejected time, not the target; an HH:MM after "for" is a
// duration ("tomorrow morning, for 1:30"); and an HH:MM followed by "hours"
// or by "doesn't work" is a duration or a rejected time. Skip those and take
// the first HH:MM that can be the target ("tomorrow evening not 6:30 but
// 7:30" reads 7:30).
const EXCLUDED_CLOCK_BEFORE_RX = /(?:\bnot\b|\binstead\s+of\b|\b(?:till|until|til)\b|\banything\s+but\b|\bany\s+time\s+but\b|\bexcept\b|\bother\s+than\b|\bcan['\u2019]?t\s+do\b|\bcannot\s+do\b|\bcan\s+not\s+do\b|\bcan['\u2019]?t\s+make\b|\bcannot\s+make\b|\bcan\s+not\s+make\b|\bfor\b)[\s,]*$/i;
const EXCLUDED_CLOCK_AFTER_RX = /^\s*(?:hours?|hrs?|hr)\b|^\s*(?:doesn['\u2019]?t|does\s+not|won['\u2019]?t|do\s+not|don['\u2019]?t)\s+work\b|^\s*is\s+bad\b/i;
function nextTargetClock(text: string): RegExpExecArray | undefined {
  const rx = /\b(\d{1,2}):([0-5]\d)\b/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(text)) !== null) {
    if (EXCLUDED_CLOCK_BEFORE_RX.test(text.slice(0, m.index))) continue;
    if (EXCLUDED_CLOCK_AFTER_RX.test(text.slice(m.index + m[0].length))) continue;
    return m;
  }
  return undefined;
}

function parseClockHourMinute(text: string, preferEvening = true): { hour: number; minute: number } | undefined {
  const clock = parseClockTime(text, preferEvening);
  if (clock) return clock;
  // An explicit HH:MM next to a daypart wins over the daypart default: "tomorrow
  // evening 18:30" is 18:30, not 19:00. A 12-hour time reads off the daypart
  // (morning/night -> am, noon/afternoon/evening -> pm); 24-hour times stay as-is.
  // The mapped time is kept only when it falls inside the daypart's range,
  // otherwise the daypart default is kept ("evening 1:00" is 19:00, not 13:00).
  const daypart = DAYPARTS.find(({ rx }) => rx.test(text));
  const explicit = nextTargetClock(text);
  if (daypart && explicit) {
    const raw = Number(explicit[1]!);
    const minute = Number(explicit[2]!);
    if (raw >= 13 || raw === 0 || explicit[1]!.startsWith("0")) return { hour: raw, minute };
    if (daypart.range) {
      const [start, end] = daypart.range;
      const mapped = raw === 12 ? (daypart.am ? 0 : 12) : daypart.am ? raw : raw + 12;
      // A wrapping range's early-morning part (night 00:00-04:59) is the next
      // calendar day, not the target date: "tomorrow night 12:30" is the
      // night after tomorrow, so it falls back to the daypart default
      // instead of reading a time on the night before.
      if (end > 24 && mapped < end - 24) return { hour: daypart.hour, minute: 0 };
      if ((mapped - start + 24) % 24 < end - start) return { hour: mapped, minute };
      return { hour: daypart.hour, minute: 0 };
    }
    if (raw === 12) return { hour: daypart.hour >= 12 ? 12 : 0, minute };
    return { hour: daypart.hour >= 12 ? raw + 12 : raw, minute };
  }
  for (const { rx, hour } of DAYPARTS) {
    if (rx.test(text)) return { hour, minute: 0 };
  }
  const bare = /(?:\bat\s+|\b(?:sunday|sun|monday|mon|tuesday|tues|tue|wednesday|weds|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat|today|tonight|tomorrow|tmrw|tmr)\s+)(\d{1,2}(?::[0-5]\d)?)\s*[.!?]*$/i.exec(text);
  if (bare) return parse12hClock(bare[1]!, preferEvening);
  return undefined;
}

function addLocalDays(anchorMs: number, deltaDays: number, hour: number, minute: number, tz: string): number | undefined {
  const base = localParts(anchorMs, tz);
  const day = new Date(Date.UTC(base.year, base.month - 1, base.day + deltaDays));
  const two = (n: number) => String(n).padStart(2, "0");
  const stamp = `${day.getUTCFullYear()}-${two(day.getUTCMonth() + 1)}-${two(day.getUTCDate())} ${two(hour)}:${two(minute)}`;
  return exactLocalStart(stamp, tz);
}

function targetFollowsTo(before: string, originalAt: number, nowMs: number, tz: string): boolean {
  const from = /\bfrom\s+([^,.;!?]*)$/i.exec(before)?.[1];
  if (from !== undefined && (DAY_REF_RX.test(from) || parseClockTime(from) !== undefined)) return true;
  const orig = localParts(originalAt, tz);
  const day = DAY_REF_RX.exec(before)?.[1]!.toLowerCase().replace(/^next\s+/, "");
  if (day !== undefined) {
    const offset = day === "today" || day === "tonight" ? 0 : day === "tomorrow" || day === "tmrw" || day === "tmr" ? 1 : undefined;
    const weekday = offset === undefined ? DAY_TO_LOCAL_WEEKDAY[day] : localParts(addLocalDays(nowMs, offset, 12, 0, tz) ?? nowMs, tz).weekday;
    if (weekday !== orig.weekday) return false;
  }
  const clock = parseClockTime(before);
  return clock === undefined || (clock.hour === orig.hour && clock.minute === orig.minute);
}

export interface NaturalRescheduleOptions {
  readonly nowMs: number;
  readonly tz?: string;
  readonly originalAt?: number;
  readonly openRef?: string;
}

/**
 * Natural-language reschedule parser layered cleanly over strict `parseRescheduleCommand`.
 * Deterministic (Clock-driven via `opts.nowMs`, never reads wall clock).
 */
export function parseNaturalReschedule(raw: string, opts: NaturalRescheduleOptions): RescheduleCommand | undefined {
  const tz = opts.tz ?? NY;
  const text = raw.trim().replace(/\s+/g, " ");
  if (!text) return undefined;

  const strict = parseRescheduleCommand(text, tz);
  if (strict && strict.kind !== "format") return strict;

  if (opts.openRef) {
    if (SIMPLE_VOTE_YES.test(text)) return { kind: "vote", ref: opts.openRef, accepted: true };
    if (SIMPLE_VOTE_NO.test(text)) return { kind: "vote", ref: opts.openRef, accepted: false };
  }

  const hasCue = !!strict || NATURAL_RESCHEDULE_CUE.test(text);
  if (!hasCue) return undefined;
  if (opts.originalAt === undefined) return strict ? { kind: "format" } : undefined;

  const toTarget = TARGET_AFTER_TO_RX.exec(text);
  const targetText = toTarget && targetFollowsTo(text.slice(0, toTarget.index), opts.originalAt, opts.nowMs, tz) ? toTarget[0] : text;

  const iso = ISO_PROPOSED_RX.exec(targetText);
  if (iso) {
    const hh = iso[2]!.padStart(2, "0");
    const proposedAt = exactLocalStart(`${iso[1]!} ${hh}:${iso[3]!}`, tz);
    if (proposedAt !== undefined && proposedAt > opts.nowMs && proposedAt !== opts.originalAt) {
      return { kind: "request", originalAt: opts.originalAt, proposedAt };
    }
  }

  const rel = RELATIVE_SHIFT_RX.exec(text);
  const relPrefix = rel ? null : RELATIVE_SHIFT_PREFIX_RX.exec(text);
  if (rel || relPrefix) {
    const shift = (rel ?? relPrefix)!;
    const halfToken = rel ? rel[1] : relPrefix![2];
    const halfOffset = halfToken ? text.slice(shift.index).search(/\bhalf\b/i) : -1;
    const beforeHalf = halfOffset >= 0 ? text.slice(0, shift.index + halfOffset) : "";
    const halfTail = halfToken !== undefined && HALF_TAIL_RX.test(beforeHalf);
    const negationText = rel ? text.slice(0, shift.index) : text.slice(0, shift.index + shift[0].length);
    const negatedShift = NEGATED_SHIFT_RX.test(negationText);
    if (!halfTail && !negatedShift) {
      const dirWord = (rel ? rel[6] : relPrefix![1])!.toLowerCase();
      const hourToken = rel ? rel[3] : relPrefix![4];
      const minToken = rel ? (rel[2] ?? rel[4] ?? rel[5]) : (relPrefix![3] ?? relPrefix![5] ?? relPrefix![6]);
      const dir = dirWord === "earlier" || dirWord === "up" ? -1 : 1;
      const hours = halfToken ? 0 : hourToken ? (hourToken.toLowerCase() === "a" || hourToken.toLowerCase() === "an" || hourToken.toLowerCase() === "one" ? 1 : Number(hourToken)) : 0;
      const mins = (halfToken ? 30 : 0) + (minToken ? Number(minToken) : 0) + (/\band\s+a\s+half\b/i.test(shift[0]) ? 30 : 0);
      const deltaMs = dir * Math.round(hours * HOUR + mins * MINUTE);
      const proposedAt = opts.originalAt + deltaMs;
      if (deltaMs !== 0 && proposedAt > opts.nowMs) {
        return { kind: "request", originalAt: opts.originalAt, proposedAt };
      }
    }
  }

  const dayMatch = DAY_REF_RX.exec(targetText);
  const origLocal = localParts(opts.originalAt, tz);
  const clock = parseClockHourMinute(targetText, origLocal.hour >= 16);
  if (!dayMatch && !clock) return strict ? { kind: "format" } : undefined;

  const nowLocal = localParts(opts.nowMs, tz);
  const hour = clock?.hour ?? origLocal.hour;
  const minute = clock?.minute ?? origLocal.minute;

  let proposedAt: number | undefined;
  if (dayMatch) {
    const token = dayMatch[1]!.toLowerCase();
    if (token === "today" || token === "tonight") {
      proposedAt = addLocalDays(opts.nowMs, 0, hour, minute, tz);
    } else if (token === "tomorrow" || token === "tmrw" || token === "tmr") {
      proposedAt = addLocalDays(opts.nowMs, 1, hour, minute, tz);
    } else {
      const explicitNext = token.startsWith("next ");
      const wdName = token.replace(/^next\s+/, "");
      const targetWd = DAY_TO_LOCAL_WEEKDAY[wdName];
      if (targetWd !== undefined) {
        let delta = (targetWd - nowLocal.weekday + 7) % 7;
        if (delta === 0) delta = 7;
        else if (explicitNext && delta < 4) delta += 7;
        proposedAt = addLocalDays(opts.nowMs, delta, hour, minute, tz);
      }
    }
  } else if (clock) {
    const sameDay = addLocalDays(opts.originalAt, 0, hour, minute, tz);
    proposedAt = sameDay !== undefined && sameDay <= opts.nowMs
      ? addLocalDays(opts.originalAt, 1, hour, minute, tz)
      : sameDay;
  }

  if (proposedAt !== undefined && proposedAt > opts.nowMs && proposedAt !== opts.originalAt) {
    return { kind: "request", originalAt: opts.originalAt, proposedAt };
  }
  return strict ? { kind: "format" } : undefined;
}

export function rescheduleMemberRef(draft: RescheduleDraft, memberId: MemberId): string {
  const hex = sha256(JSON.stringify([draft.ref, memberId])).slice(0, 16);
  return [...hex].map(char => String.fromCharCode(97 + Number.parseInt(char, 16))).join("");
}

export const RESCHEDULE_QUEUE_PREFIX = "reschedule:";
export const rescheduleOfferKey = (draft: RescheduleDraft, memberId: MemberId): string => `${RESCHEDULE_QUEUE_PREFIX}offer:${draft.ref}:${memberId}`;
export const rescheduleUpdatePrefix = (oppId: string): string => `${RESCHEDULE_QUEUE_PREFIX}updated:${oppId}:r`;
export const rescheduleUpdateKey = (oppId: string, revision: number, memberId: MemberId): string => `${rescheduleUpdatePrefix(oppId)}${revision}:${memberId}`;

export function sameRescheduleRoster(left: readonly MemberId[], right: readonly MemberId[]): boolean {
  return left.length === right.length && left.every((member, index) => member === right[index]);
}

export function rescheduleNoticeCurrent(
  booking: { id: string; current: boolean; meetingAt?: number; scheduleRevision?: number; reschedule?: RescheduleDraft },
  roster: readonly MemberId[], member: MemberId, id: string, now: number, viableSlot: boolean,
): boolean {
  const { meetingAt, reschedule: draft } = booking;
  const revision = booking.scheduleRevision ?? 0;
  if (!booking.current || meetingAt === undefined || meetingAt <= now || !roster.includes(member)) return false;
  if (id === rescheduleUpdateKey(booking.id, revision, member)) return revision > 0;
  return !!draft && id === rescheduleOfferKey(draft, member) && draft.offered.includes(member) && !draft.accepted.includes(member)
    && rescheduleDraftCurrent(true, draft.originalAt === meetingAt, sameRescheduleRoster(draft.roster, roster),
      draft.revision === revision, viableSlot, now, draft.expiresAt);
}
