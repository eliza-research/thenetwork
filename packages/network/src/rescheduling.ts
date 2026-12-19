import { classifyYesNo, DAY, fromLocal, HOUR, localParts, MINUTE, type MemberId } from "@thenetwork/core";
import { sha256 } from "@thenetwork/engine/src/hash.ts";
import { rescheduleDraftCurrent } from "@thenetwork/core/rules/meetingReschedule";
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
const REQUEST = new RegExp(`^RESCHEDULE ${LOCAL_START} TO ${LOCAL_START}[.!]?$`, "i");
const VOTE = /^RESCHEDULE (YES|NO) ([a-p]{16})[.!]?$/i;

const NATURAL_DAY_TOKEN = "sunday|sun|monday|mon|tuesday|tues|tue|wednesday|weds|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat|today|tonight|tomorrow|tmrw|tmr";
const NATURAL_PROP_DAY_TOKEN = "(?:next\\s+)?(?:sunday|sun|monday|mon|tuesday|tues|tue|wednesday|weds|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat)|today|tonight|tomorrow|tmrw|tmr";
const NATURAL_TIME_TOKEN = "\\d{1,2}(?::[0-5]\\d)?\\s*(?:a\\.?m\\.?|p\\.?m\\.?)?";
const NATURAL_RESCHEDULE_WITH_ORIG = new RegExp(
  `^(?:(?:can|could)\\s+we\\s+|please\\s+|let'?s\\s+)?(?:move|push|reschedule|shift|change)\\s+(?:(?:my|our|the)\\s+(?:meeting|meetup|date|plan)\\s+(?:on|from)\\s+)?(?<origDay>${NATURAL_DAY_TOKEN})(?:\\s+(?:at\\s+)?(?<origTime>${NATURAL_TIME_TOKEN}))?\\s+to\\s+(?<propDay>${NATURAL_PROP_DAY_TOKEN})(?:\\s+(?:at\\s+)?(?<propTime>${NATURAL_TIME_TOKEN}))?\\s*[.!?]*$`,
  "i",
);
const NATURAL_RESCHEDULE_SINGLE = new RegExp(
  `^(?:(?:can|could)\\s+we\\s+|please\\s+|let'?s\\s+)?(?:move|push|reschedule|shift|change)\\s+(?:my|our|the|it)(?:\\s+(?:meeting|meetup|date|plan))?\\s+to\\s+(?<propDay>${NATURAL_PROP_DAY_TOKEN})(?:\\s+(?:at\\s+)?(?<propTime>${NATURAL_TIME_TOKEN}))?\\s*[.!?]*$`,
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
  if (key === "today" || key === "tonight") return { weekday: lp.weekday, dayOffset: 0 };
  if (key === "tomorrow" || key === "tmrw" || key === "tmr") return { weekday: (lp.weekday + 1) % 7, dayOffset: 1 };
  const explicitNext = key.startsWith("next ");
  const weekday = DAY_TO_LOCAL_WEEKDAY[explicitNext ? key.slice(5) : key];
  if (weekday === undefined) return undefined;
  if (!explicitNext) return { weekday };
  const delta = (weekday - lp.weekday + 7) % 7;
  return { weekday, dayOffset: delta === 0 ? 7 : delta < 4 ? delta + 7 : delta };
}

function nextLocalOccurrence(
  dayToken: string,
  clock: { hour: number; minute: number },
  anchorMs: number,
  tz: string,
  minMs: number,
  sameWeekdayNextWeek = false,
): number | undefined {
  const target = resolveNaturalDayTarget(dayToken, anchorMs, tz);
  if (!target) return undefined;
  const lp = localParts(anchorMs, tz);
  const startOffset = target.dayOffset ?? ((target.weekday - lp.weekday + 7) % 7);
  const firstStep = sameWeekdayNextWeek && target.dayOffset === undefined && startOffset === 0 ? 7 : startOffset;
  for (let step = firstStep; step <= 14; step += target.dayOffset !== undefined ? 15 : 7) {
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

  const proposedAt = nextLocalOccurrence(
    match.groups.propDay,
    propClock,
    dateAnchor,
    tz,
    dateAnchor,
    !match.groups.propTime,
  );
  if (proposedAt === undefined || proposedAt <= now || proposedAt === originalAt) return undefined;
  // Keep natural proposals within a reasonable 14-day horizon from originalAt/now.
  if (proposedAt > Math.max(now, originalAt) + 14 * DAY) return undefined;
  return { kind: "request", originalAt, proposedAt };
}

/**
 * Spanish reschedule answers, read from one table: every weekday, day word, clock word and
 * reschedule verb in Spanish is rewritten to the canonical English shape the parsers above
 * already read ("¿podemos moverlo al viernes a las siete?" -> "move it to friday at 7",
 * "mueve la cita del sábado al domingo" -> "move saturday to sunday", "atrasarlo una hora"
 * -> "push it back 1 hour", "me funciona" -> "yes"). Accents are optional as typed. A denial
 * ("no lo muevas al viernes"), a condition ("si llueve, lo movemos...") or moving something
 * else ("mover el coche") is never rewritten, so it stays no request.
 */
const ES_RESCHEDULE_DAYS: Record<string, string> = {
  lunes: "monday", martes: "tuesday", miercoles: "wednesday", jueves: "thursday",
  viernes: "friday", sabado: "saturday", domingo: "sunday",
  hoy: "today", manana: "tomorrow",
};
const ES_RESCHEDULE_NUMBERS: Record<string, number> = {
  una: 1, un: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8,
  nueve: 9, diez: 10, once: 11, doce: 12, quince: 15, veinte: 20, treinta: 30,
  cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90,
};
const ES_DAY = Object.keys(ES_RESCHEDULE_DAYS).join("|");
const ES_NUM = Object.keys(ES_RESCHEDULE_NUMBERS).join("|");
// Move/change verbs with their object: a clitic (moverlo, muévela, cámbialo) or the meeting
// named (mover la cita, cambiar nuestra reunión). Moving anything else never matches.
const ES_MOVE_VERB =
  "(?:mover|mueve|movemos|cambiar|cambia|cambiamos|reprogramar|reprograma|posponer|pospone|posponemos|aplazar|aplaza|pasar|pasa|pasamos|trasladar|traslada|correr|corre|adelantar|adelanta|atrasar|atrasa|retrasar|retrasa)";
const ES_MOVE_IT = new RegExp(
  `\\b${ES_MOVE_VERB}(?:lo|la|los|las)\\b|\\b${ES_MOVE_VERB}\\s+(?:la|el|nuestra|nuestro|mi|esta|este)\\s+(?:cita|reunion|encuentro|plan|quedada)\\b|\\b${ES_MOVE_VERB}\\s+esto\\b`
  + `|\\b(?:lo|la)\\s+(?:pasamos|movemos|cambiamos|posponemos)\\b`
  + `|\\b(?:reprogramar|mover|cambiar|posponer|aplazar|pasar|trasladar)\\s+(?=para\\b|al\\b|hasta\\b|to\\b|a\\s+(?:hoy|manana|esta)\\b)`,
  "g",
);
const ES_VOTE_YES = /^(?:si|claro(?: que si)?|perfecto|vale|de acuerdo|cuenta conmigo|me funciona|me viene bien|me va bien|si,? perfecto|perfecto,? gracias)[.!?\s]*$/;
const ES_VOTE_NO = /^(?:no puedo|no me funciona|no me viene bien|no me va bien|dejalo como esta|dejala como esta|mejor el original|paso|no,? gracias|no)[.!?\s]*$/;

function spanishRescheduleText(raw: string): string {
  let t = raw.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[¿¡]/g, "").replace(/\s+/g, " ").trim();
  if (ES_VOTE_YES.test(t)) return "yes";
  // Composite tens read as one number: "cuarenta y cinco" is 45, not 40 + "y cinco".
  const tens: Record<string, number> = { treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90 };
  const units: Record<string, number> = { uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9 };
  t = t.replace(/\b(treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa) y (uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)\b/g,
    (_m, a: string, b: string) => String(tens[a]! + units[b]!));
  if (ES_VOTE_NO.test(t) && t !== "no") return "no";
  const day = new RegExp(`\\b(?:${ES_DAY})\\b`);
  if (!ES_MOVE_IT.test(t) && !/\bque (?:tal|te parece)\b/.test(t) && !/\bpodemos hacerlo\b/.test(t)) return raw;
  ES_MOVE_IT.lastIndex = 0;
  // A condition or a denial of the move itself is no request yet.
  if (/\ben caso de que\b/.test(t) || /\bsi\s+(?!(?:quieres|puedes|te parece|te va bien|te viene bien|podemos)\b)/.test(t)) return raw;
  let s = ` ${t} `;
  // "no puedo el sábado, ¿podemos moverlo al domingo?" refuses one day and proposes another.
  s = s.replace(new RegExp(`\\bno puedo (?:el |la )?(${ES_DAY})\\b`, "g"),
    (_m, d: string) => `can't do ${ES_RESCHEDULE_DAYS[d]}`);
  if (/\b(?:no|nunca|jamas|tampoco)\s+(?:quiero\s+|podemos\s+|puedo\s+|necesito\s+|lo\s+|la\s+)?(?:mover|cambiar|reprogramar|posponer|aplazar|pasar|trasladar|correr|adelantar|atrasar|retrasar|muevas|cambies|mueva|cambie|adelantemos|atrasemos|retrasemos)(?:lo|la)?\b/.test(s)) return raw;
  if (!day.test(s) && !/\b(?:hora|horas|minutos|mediodia|esta noche|por la)\b/.test(s)) return raw;

  // Relative shifts first: "atrasarlo una hora", "muévelo media hora más tarde",
  // "adelántalo treinta minutos", "posponerlo una hora y media".
  const amount = `(?:(media|un cuarto de|una|un|${ES_NUM}|\\d+)\\s*(horas?|minutos?)(?:\\s+y\\s+(media|${ES_NUM}|\\d+)\\s*(minutos?)?)?)`;
  const shift = new RegExp(
    `\\b(atrasar|atrasa|retrasar|retrasa|posponer|pospone|aplazar|aplaza|adelantar|adelanta|mover|mueve|cambiar|cambia)(?:lo|la)?\\s+(?:a\\s+)?${amount}(?:\\s+mas\\s+(tarde|temprano))?\\b`,
  );
  const shifted = shift.exec(s);
  if (shifted) {
    const [, verb, first, unit, extra, extraUnit, direction] = shifted;
    const value = (word: string, u: string) => {
      const n = word === "media" ? 0.5 : word === "un cuarto de" ? 0.25
        : ES_RESCHEDULE_NUMBERS[word] ?? Number(word);
      return u.startsWith("hora") ? n * 60 : n;
    };
    let minutes = value(first!, unit!);
    if (extra) minutes += extra === "media" ? 30 : value(extra, extraUnit ?? "minutos");
    const earlier = direction === "temprano" || /^(?:adelantar|adelanta)$/.test(verb!);
    if (minutes > 0) {
      const whole = Math.floor(minutes / 60), rest = minutes % 60;
      const amountText = [whole ? `${whole} hours` : "", rest ? `${rest} minutes` : ""].filter(Boolean).join(" and ");
      return earlier ? `move it earlier ${amountText}` : `push it back ${amountText}`;
    }
  }

  s = s.replace(/\bque (?:tal|te parece)\b/g, "how about");
  s = s.replace(/\bpodemos hacerlo\b/g, "can we do");
  // Clock words: "a las siete y media de la tarde" -> "at 7:30pm", "a la una" -> "at 1".
  s = s.replace(new RegExp(`\\ba las? (${ES_NUM}|\\d{1,2})(?::([0-5]\\d))?(?:\\s+y\\s+(media|cuarto|${ES_NUM}|\\d{1,2}))?(?:\\s+de la\\s+(tarde|noche|manana|madrugada))?\\b`, "g"),
    (_m, h: string, min: string | undefined, extra: string | undefined, part: string | undefined) => {
      const hour = ES_RESCHEDULE_NUMBERS[h] ?? Number(h);
      const minute = min ?? (extra === "media" ? "30" : extra === "cuarto" ? "15"
        : extra ? String(ES_RESCHEDULE_NUMBERS[extra] ?? Number(extra)).padStart(2, "0") : undefined);
      const mer = part === "tarde" || part === "noche" ? "pm" : part ? "am" : "";
      return `at ${hour}${minute ? `:${minute}` : ""}${mer}`;
    });
  // Dayparts without a clock word.
  s = s.replace(/\bpor la manana\b/g, "morning").replace(/\bpor la tarde\b/g, "afternoon")
    .replace(/\bpor la noche\b/g, "evening").replace(/\bal mediodia\b/g, "to noon")
    .replace(/\besta noche\b/g, "tonight");
  // Named original day: "del sábado", "de mañana" -> the bare day the named grammar reads.
  s = s.replace(new RegExp(`\\b(?:del|de la|de) (${ES_DAY})\\b`, "g"),
    (_m, d: string) => ES_RESCHEDULE_DAYS[d]!);
  // Proposed day: "al viernes", "para el próximo viernes", "el viernes que viene",
  // "este domingo", "para mañana", "hasta el domingo" -> "to <day>".
  s = s.replace(new RegExp(`\\b(?:(?:para|hasta)\\s+(?:el\\s+|la\\s+)?|al\\s+|a\\s+la\\s+|a\\s+|el\\s+|la\\s+|este\\s+|esta\\s+)?(proximo\\s+|proxima\\s+)?(${ES_DAY})(\\s+que viene|\\s+proximo|\\s+proxima)?\\b`, "g"),
    (m, next: string | undefined, d: string) => {
      const english = ES_RESCHEDULE_DAYS[d]!;
      const isNext = next !== undefined || /que viene|proxim/.test(m);
      return `to ${isNext && !/^(?:today|tomorrow)$/.test(english) ? "next " : ""}${english}`;
    });
  s = s.replace(/\beste (monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/g, "this $1");
  // The move itself, then drop the Spanish request scaffolding around it.
  s = s.replace(ES_MOVE_IT, "move it ");
  // A named original day reads bare after the verb: "move saturday to sunday".
  s = s.replace(/\bmove it\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow) to\b/g, "move $1 to");
  s = s.replace(/\bpara (tonight|morning|afternoon|evening)\b/g, "to $1");
  s = s.replace(/\b(?:podemos|podriamos|quiero|necesito|hay que|por favor|gracias)\b/g, " ");
  return s.replace(/\s+/g, " ").trim();
}

function naturalRescheduleText(raw: string): string {
  return spanishRescheduleText(raw.trim().replace(/[‘’ʼ]/g, "'").replace(/\s+/g, " "));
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
  const text = spanishRescheduleText(raw.trim());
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

const SIMPLE_VOTE_YES = /^(?:yes|yeah|yep|yup|ya|sure|sounds?\s+(?:good|great|perfect|lovely)(?:\s+to\s+me)?|works?(?:\s+for\s+me)?|that\s+works(?:\s+for\s+me)?|perfect|great|ok|okay|fine\s+(?:by|with)\s+me|all\s+good|absolutely|definitely|count\s+me\s+in|i'?m\s+in|👍)[.!\s]*$/i;
const SIMPLE_VOTE_NO = /^(?:no|nope|nah|can'?t(?:\s+make\s+it)?|cannot|(?:that\s+)?doesn'?t\s+work(?:\s+for\s+me)?|(?:that\s+)?won'?t\s+work(?:\s+for\s+me)?|keep\s+(?:the\s+)?original|(?:keep|leave)\s+it\s+as\s+is|no\s+thanks|decline|pass)[.!\s]*$/i;
const NATURAL_RESCHEDULE_CUE = /\b(?:reschedule|re-schedule|move\s+(?:it|our|the|this)|push\s+(?:it|back|our|the)|delay\s+(?:it|our|the|this)|postpone\s+(?:it|our|the|this)|shift\s+(?:it|our|the)|bump\s+(?:it|our|the)|change\s+(?:the\s+)?(?:time|day)|can\s+we\s+do|could\s+we\s+do|how\s+about|different\s+(?:time|day))\b/i;
/** Spelled-out shift amounts ("two hours", "thirty minutes") read as the same amounts the digit forms read. */
const WORD_SHIFT_NUMBERS: Record<string, number> = (() => {
  const units = [
    "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
    "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
  ];
  const tens: Record<string, number> = {
    twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  };
  const numbers: Record<string, number> = { a: 1, an: 1 };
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
const WORD_SHIFT_NUMBER =
  "(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)";
const SHIFT_NUMBER_PART = String.raw`(?:${Object.keys(WORD_SHIFT_NUMBERS).filter(word => !/[ -]/.test(word) && word !== "a" && word !== "an").join("|")}|hundred|thousand|\d+(?:\.\d+)?)`;
const PARTIAL_SHIFT_START_RX = new RegExp(String.raw`\b(?:${SHIFT_NUMBER_PART}|\d*(?:hours?|hrs?))[ -](?:and[ -])?$`, "i");
const SHIFT_TAIL_END = String.raw`(?:\s*(?:[,;.!?]|$)| (?:please|thanks|earlier|later|back|up)\b)`;
const PARTIAL_SHIFT_END_RX = new RegExp(
  String.raw`^,? (?:(?:and )?(?:an? )?${SHIFT_NUMBER_PART}(?:[ -](?:and[ -])?${SHIFT_NUMBER_PART})*(?:\s*(?:hours?|hrs?|minutes?|mins?|m)\b|${SHIFT_TAIL_END})|and (?:a )?(?:half|quarter)${SHIFT_TAIL_END})`,
  "i",
);
const WORD_SHIFT_MINUTES = `((?<![\\d.])\\d{1,2}|${WORD_SHIFT_NUMBER})`;
const wordShiftNumber = (token: string | undefined): number | undefined => {
  if (token === undefined) return undefined;
  return WORD_SHIFT_NUMBERS[token.toLowerCase().replace(/\s+/g, " ")];
};
const RELATIVE_SHIFT_RX = new RegExp(String.raw`\b(?:((?:a\s+)?quarter|three[ -]quarters?)(?:\s+of\s+an?)?[ -](?:hours?|hrs?|hr)\b(?:\s*(?:and\s*)?(?:${WORD_SHIFT_MINUTES}\s*(?:minutes?|mins?|min|m)\b))?|(half)\s+(?:an?\s+)?(?:hours?|hrs?|hr)\b(?:\s*(?:and\s*)?(?:${WORD_SHIFT_MINUTES}\s*(?:minutes?|mins?|min|m)\b|a\s+half\b))?|(an?|${WORD_SHIFT_NUMBER}|(?<![\d.])\d{1,2}(?:\.\d+)?)\s*(?:hours?|hrs?|hr)\b(?:\s*(?:and\s*)?(?:${WORD_SHIFT_MINUTES}\s*(?:minutes?|mins?|min|m)\b|a\s+half\b))?|(?:${WORD_SHIFT_MINUTES}\s*(?:minutes?|mins?|min|m)\b))\s*(later|back|earlier|up)\b`, "i");
const RELATIVE_SHIFT_PREFIX_RX = new RegExp(String.raw`\b(?:(?:push|move|shift|bump)\s+(?:(?:it|our|the|this)(?:\s+(?:meeting|meetup|date|plan))?\s+)?(back|earlier|later|up)\s+(?:by\s+)?|(?:delay|postpone)\s+(?:(?:it|our|the|this)(?:\s+(?:meeting|meetup|date|plan))?\s+)?(?:by\s+)?)(?:((?:a\s+)?quarter|three[ -]quarters?)(?:\s+of\s+an?)?[ -](?:hours?|hrs?|hr)\b(?:\s*(?:and\s*)?(?:${WORD_SHIFT_MINUTES}\s*(?:minutes?|mins?|min|m)\b))?|(half)\s+(?:an?\s+)?(?:hours?|hrs?|hr)\b(?:\s*(?:and\s*)?(?:${WORD_SHIFT_MINUTES}\s*(?:minutes?|mins?|min|m)\b|a\s+half\b))?|(an?|${WORD_SHIFT_NUMBER}|(?<![\d.])\d{1,2}(?:\.\d+)?)\s*(?:hours?|hrs?|hr)\b(?:\s*(?:and\s*)?(?:${WORD_SHIFT_MINUTES}\s*(?:minutes?|mins?|min|m)\b|a\s+half\b))?|(?:${WORD_SHIFT_MINUTES}\s*(?:minutes?|mins?|min|m)\b))`, "i");
const NEGATED_SHIFT_RX = /\b(?:don['’]?t|do\s+not|can['’]?t|cannot|won['’]?t|shouldn['’]?t|never|no\s+need\s+to|(?<!why\s+)not)\s+(?:want\s+to\s+|need\s+to\s+)?(?:push|move|shift|bump|delay|postpone)\b[^.!?,]*$/i;
const HALF_TAIL_RX = /\band\s+a\s*$/i;
const CLOCK_TIME_RX = /\b(?:at\s+)?(\d{1,2})(?::([0-5]\d))?\s*(?:(?:to|-|–)\s*(\d{1,2})(?::[0-5]\d)?\s*)?(am|pm|a\.m\.|p\.m\.)\b|\b(?:(?:at|to)\s+)([01]?\d|2[0-3]):([0-5]\d)\b/i;
const DAYPART_HOUR: [RegExp, number][] = [
  [/\b(?:morning|breakfast)\b/i, 10],
  [/\b(?:noon|lunch|midday)\b/i, 12],
  [/\b(?:afternoon)\b/i, 15],
  [/\b(?:evening|dinner|tonight|night)\b/i, 19],
];
const DAY_REF_RX = /\b(today|tonight|tomorrow|tmrw|tmr|(?:(?:this|next)\s+)?(?:sunday|sun|monday|mon|tuesday|tues|tue|wednesday|weds|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat))\b/i;
const REFUSED_DAY_BEFORE_RX = /(?:(?<!\bwhy\s+)\bnot|\binstead\s+of|\b(?:can['’]?t|cannot|can\s+not|won['’]?t)\s+(?:do|make)(?:\s+it)?)\s*$/i;
const REFUSED_DAY_AFTER_RX = /^(?:\s+(?:morning|afternoon|evening|night))?(?:\s+(?:at\s+)?\d{1,2}(?::[0-5]\d)?\s*(?:am|pm|a\.m\.|p\.m\.)?)?(?:\s+(?:doesn['’]?t|does\s+not|won['’]?t|isn['’]?t|is\s+not|no\s+longer)\s+(?:works?|good)\b|(?:\s+is|['’]s)\s+(?:bad|out|booked|full|(?:no|not)\s+good)\b)/i;
const REFUSED_CLAUSE_END_RX = /[,.;!?]|\b(?:but|how about|what about|can we|could we)\b/i;
const ISO_PROPOSED_RX = /\b(\d{4}-\d{2}-\d{2})(?:\s+(?:at\s+)?|\s+)([01]?\d|2[0-3]):([0-5]\d)\b/i;
const TARGET_AFTER_TO_RX = /\bto\s+(?:at\s+)?(?:\d{4}-\d{2}-\d{2}|(?:(?:this|next)\s+)?(?:today|tonight|tomorrow|tmrw|tmr|sunday|sun|monday|mon|tuesday|tues|tue|wednesday|weds|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat)|\d{1,2}(?::[0-5]\d)?\s*(?:am|pm|a\.m\.|p\.m\.)|[01]?\d:[0-5]\d|2[0-3]:[0-5]\d|morning|breakfast|noon|lunch|midday|afternoon|evening|dinner|night)\b[\s\S]*$/i;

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

function parseClockHourMinute(text: string, preferEvening = true): { hour: number; minute: number } | undefined {
  const accepted = text.replace(/\b(?:not|never|no|instead of)\s+(?:in the )?(?:morning|breakfast|noon|lunch|midday|afternoon|evening|dinner|tonight|night)(?:\s+at\s+\d{1,2}(?::[0-5]\d)?(?:\s*[ap]m)?)?\b/gi, " ");
  const daypart = DAYPART_HOUR.find(([rx]) => rx.test(accepted))?.[1];
  if (daypart !== undefined) {
    const stated = /\b(?:at|to)\s+((?:1[0-2]|[1-9])(?::[0-5]\d)?)\b(?!:\d|\s*[ap]\.?m\b)/i.exec(accepted);
    if (stated && (daypart !== 12 || stated[1]!.startsWith("12"))) {
      return parse12hClock(stated[1]! + (daypart < 12 ? "am" : "pm"));
    }
  }
  const clock = parseClockTime(accepted, preferEvening);
  if (clock) return clock;
  if (daypart !== undefined) return { hour: daypart, minute: 0 };
  const bare = /(?:\b(?:at|to)\s+|\b(?:sunday|sun|monday|mon|tuesday|tues|tue|wednesday|weds|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat|today|tonight|tomorrow|tmrw|tmr)\s+)(\d{1,2}(?::[0-5]\d)?)\s*[.!?]*$/i.exec(accepted);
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
  const day = DAY_REF_RX.exec(before)?.[1]!.toLowerCase().replace(/^(?:this|next)\s+/, "");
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
  const text = spanishRescheduleText(raw.trim().replace(/\s+/g, " "));
  if (!text) return undefined;

  const strict = parseRescheduleCommand(text, tz);
  if (strict && strict.kind !== "format") return strict;

  if (opts.openRef) {
    if (SIMPLE_VOTE_YES.test(text)) return { kind: "vote", ref: opts.openRef, accepted: true };
    if (SIMPLE_VOTE_NO.test(text)) return { kind: "vote", ref: opts.openRef, accepted: false };
  }

  const hasCue = !!strict || NATURAL_RESCHEDULE_CUE.test(text)
    || (opts.originalAt !== undefined
      && parseNaturalRescheduleRequest(text, { now: opts.nowMs, tz, bookings: [{ meetingAt: opts.originalAt }] }) !== undefined);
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
    const partial = rel ? PARTIAL_SHIFT_START_RX.test(text.slice(0, shift.index))
      : PARTIAL_SHIFT_END_RX.test(text.slice(shift.index + shift[0].length));
    if (partial) return strict ? { kind: "format" } : undefined;
    const halfToken = rel ? rel[3] : relPrefix![4];
    const halfOffset = halfToken ? text.slice(shift.index).search(/\bhalf\b/i) : -1;
    const beforeHalf = halfOffset >= 0 ? text.slice(0, shift.index + halfOffset) : "";
    const halfTail = halfToken !== undefined && HALF_TAIL_RX.test(beforeHalf);
    const negationText = rel ? text.slice(0, shift.index) : text.slice(0, shift.index + shift[0].length);
    const negatedShift = NEGATED_SHIFT_RX.test(negationText);
    if (!halfTail && !negatedShift) {
      const dirWord = ((rel ? rel[8] : relPrefix![1]) ?? "later").toLowerCase();
      const quarterToken = rel ? rel[1] : relPrefix![2];
      const hourToken = rel ? rel[5] : relPrefix![6];
      const minToken = rel ? (rel[2] ?? rel[4] ?? rel[6] ?? rel[7]) : (relPrefix![3] ?? relPrefix![5] ?? relPrefix![7] ?? relPrefix![8]);
      const dir = dirWord === "earlier" || dirWord === "up" ? -1 : 1;
      const hours = halfToken || quarterToken ? 0 : hourToken ? (wordShiftNumber(hourToken) ?? Number(hourToken)) : 0;
      const mins = (halfToken ? 30 : 0) + (quarterToken ? (/^three/i.test(quarterToken) ? 45 : 15) : 0) + (minToken ? (wordShiftNumber(minToken) ?? Number(minToken)) : 0) + (/\band\s+a\s+half\b/i.test(shift[0]) ? 30 : 0);
      const deltaMs = dir * Math.round(hours * HOUR + mins * MINUTE);
      const proposedAt = opts.originalAt + deltaMs;
      if (deltaMs !== 0 && proposedAt > opts.nowMs) {
        return { kind: "request", originalAt: opts.originalAt, proposedAt };
      }
    }
  }

  const days = [...targetText.matchAll(new RegExp(DAY_REF_RX.source, "gi"))];
  const refusedDay = (day: RegExpExecArray) =>
    REFUSED_DAY_BEFORE_RX.test(targetText.slice(0, day.index)) || REFUSED_DAY_AFTER_RX.test(targetText.slice(day.index + day[0].length));
  const dayMatch = days.find(day => !refusedDay(day));
  const lastRefused = days.filter(day => refusedDay(day) && (!dayMatch || day.index < dayMatch.index)).at(-1);
  const refusedTail = lastRefused ? targetText.slice(lastRefused.index + lastRefused[0].length) : targetText;
  const clockText = lastRefused ? refusedTail.slice(REFUSED_CLAUSE_END_RX.exec(refusedTail)?.index ?? REFUSED_DAY_AFTER_RX.exec(refusedTail)?.[0].length ?? 0) : targetText;
  const origLocal = localParts(opts.originalAt, tz);
  const clock = parseClockHourMinute(clockText, origLocal.hour >= 16);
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
      const explicitNext = /^next\s+/.test(token);
      const explicitThis = /^this\s+/.test(token);
      const wdName = token.replace(/^(?:this|next)\s+/, "");
      const targetWd = DAY_TO_LOCAL_WEEKDAY[wdName];
      if (targetWd !== undefined) {
        let delta = (targetWd - nowLocal.weekday + 7) % 7;
        if (delta === 0) {
          const today = addLocalDays(opts.nowMs, 0, hour, minute, tz);
          const allowToday = explicitThis || clock !== undefined;
          if (explicitNext || !allowToday || today === undefined || today <= opts.nowMs || today === opts.originalAt) delta = 7;
        } else if (explicitNext && delta < 4) delta += 7;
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
export const VENUE_SWAP_PREFIX = "venue-swap:";
export const venueSwapUpdateKey = (oppId: string, revision: number, memberId: MemberId): string => `${VENUE_SWAP_PREFIX}${oppId}:r${revision}:${memberId}`;
export const bookedUpdateKey = (key: string): boolean => key.startsWith(RESCHEDULE_QUEUE_PREFIX) || key.startsWith(VENUE_SWAP_PREFIX);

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
