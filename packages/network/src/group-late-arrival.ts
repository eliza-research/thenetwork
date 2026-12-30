import { toAppId, type MemberId, type OpportunityKind } from "@thenetwork/core";
import { lateArrivalDeliveryPrefix, lateArrivalIsPair } from "@thenetwork/core/rules/groupLateArrival";

export interface LateArrivalDelivery {
  app: string;
  oppId: string;
  meetingAt: number;
  revision: number;
  from: MemberId;
  to: MemberId;
}

export function isLateArrivalPairBooking(booking: { kind: OpportunityKind; participants: readonly MemberId[]; plan?: { partner: boolean } }): boolean {
  return lateArrivalIsPair(booking.kind === "group", !!booking.plan && !booking.plan.partner, new Set(booking.participants).size);
}

/** Panic exit or pair block immediately halts late-arrival notices before admission or dispatch. */
export function isLateArrivalAdmitted(opts: { panicTriggered?: boolean; blocked?: boolean }): boolean {
  return !opts.panicTriggered && !opts.blocked;
}

/** Spelled-out amounts ("ten minutes", "two hours") read as their digits, so the existing amount grammar applies unchanged. Only a word directly before a time unit (or "and a half") is rewritten. */
const LATE_WORD_NUMBERS: Record<string, number> = (() => {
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
const LATE_WORD_NUMBER_RX = /(?<!\bhundred\s+(?:and\s+)?)\b((?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)\b(?=\s+(?:min|mins|minutes?|hours?|hrs?|and\s+(?:a\s+)?(?:half|quarter)))/gi;
const LATE_QUARTER_HOURS_RX = /(?<![\d.])\b(\d{1,3}(?:\.\d+)?)\s+and\s+(?:a\s+)?quarter(?=\s*(?:hours?|hrs?)\b)/gi;
/** Hundreds ("one hundred and twenty minutes") read as their digits too, like the amounts under a hundred. Only a hundred directly before a time unit (or "and a half") is rewritten, so a hundred people or dollars stays words. */
const LATE_HUNDRED_RX = /\b(a|an|one|two|three|four|five|six|seven|eight|nine)\s+hundred(?:\s+(?:and\s+)?((?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen))?(?=\s+(?:min|mins|minutes?|hours?|hrs?)\b|\s+and\s+(?:a\s+)?(?:half|quarter)\b)/gi;

function normalizeLateArrivalWords(body: string): string {
  return body.replace(/\bwe(?:['’]ll| will)\b/gi, "I'll")
    .replace(/\bwe(?:['’]re| are)\b/gi, "I'm")
    .replace(/\b(?:very\s+)?(?:slightly|somewhat|kind of|kinda|pretty|quite|rather|a tad)\s+(late|behind schedule)\b/gi, "a little $1")
    .replace(/\bhalf\s+of\s+an?\s+hour\b/gi, "30 minutes")
    .replace(/\ba couple(?:\s+of)?(?=\s+(?:min|mins|minutes?|hours?|hrs?)\b)/gi, "2")
    .replace(LATE_HUNDRED_RX, (_match, multiplier: string, rest?: string) => String(
      (multiplier.toLowerCase() === "a" || multiplier.toLowerCase() === "an" ? 1 : LATE_WORD_NUMBERS[multiplier.toLowerCase()]!) * 100
      + (rest ? LATE_WORD_NUMBERS[rest.toLowerCase()]! : 0)))
    .replace(LATE_WORD_NUMBER_RX, word => String(LATE_WORD_NUMBERS[word.toLowerCase()] ?? word))
    .replace(LATE_QUARTER_HOURS_RX, (_, hours: string) => String(Number(hours) + 0.25))
    .replace(/\bthree[-\s]+quarters?(?:\s+of\s+an?)?[-\s]+(?:hours?|hrs?)\b/gi, "45 minutes")
    .replace(/\b(?:a\s+)?quarter(?:\s+of\s+an?)?[-\s]+(?:hours?|hrs?)\b/gi, "15 minutes")
    .replace(/\bstuck\s+in\s+traffic(?:\s*,?\s+running\s+late)?\b/i, "delayed")
    .replace(/\bby\s+(?:about|like)\s+/i, "by ")
    .replace(/\bbehind\s+by\s+(?=\d|half|an?\s+(?:hours?|hrs?)|a\s+few)/i, "behind schedule by ")
    .replace(/\b((?:half[-\s]+(?:an?\s+)?|an?|\d+(?:\.\d+)?)\s*(?:mins?|minutes?|hours?|hrs?))\s+delayed\b/i, "delayed by $1")
    .replace(/^((?:sorry[,!\s]+)?(?:i['’]ll|i will)\s+)(?:be|get)\s+there\s+/i, "$1be ")
    // "I'll arrive 20 minutes late" / "arriving half an hour late" state the same
    // future late arrival as "I'll be 20 minutes late", which the report grammar reads.
    .replace(/^((?:sorry[,!\s]+)?)(?:(?:i['’]ll|i will)\s+(?:be\s+)?|(?:i['’]m|i am|im)\s+)?arriving\s+(?=(?:(?:about|like)\s+)?(?:\d|half\b|an?\b|a few\b|late\b))|^((?:sorry[,!\s]+)?)(?:i['’]ll|i will)\s+arrive\s+(?=(?:(?:about|like)\s+)?(?:\d|half\b|an?\b|a few\b|late\b))/i,
      (_match, arrivingSorry: string | undefined, arriveSorry: string | undefined) => `${arrivingSorry ?? arriveSorry ?? ""}I'll be `)
    .replace(/^late\s+by\s+/i, "running late by ");
}

const LATE_ARRIVAL_REPORT_RX = /^(?:(?:sorry[,!\s]+)?(?:(?:i['’]m|i am|im)\s+)?(?:running\s+(?:(?:about|like|a\s+bit|a\s+little(?:\s+bit)?)\s+)?(?:(?:a\s+few\s+(?:min|mins|minutes?)|(?:half[-\s]+(?:an?\s+)?|an?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?half)?)\s*(?:hours?|hrs?)(?:\s+(?:and\s+)?(?:(?:a\s+)?(?:half|quarter)|\d{1,3}\s*(?:min|mins|minutes?)))?|\d{1,3}\s*(?:min|mins|minutes?))\s+)?(?:late|behind(?:\s+schedule)?)|(?:about\s+|like\s+)?(?:a\s+few\s+(?:min|mins|minutes?)|(?:half[-\s]+(?:an?\s+)?|an?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?half)?)\s*(?:hours?|hrs?)(?:\s+(?:and\s+)?(?:(?:a\s+)?(?:half|quarter)|\d{1,3}\s*(?:min|mins|minutes?)))?|\d{1,3}\s*(?:min|mins|minutes?))\s+(?:late|behind(?:\s+schedule)?)|(?:(?:i['’]ll|i will)\s+be|(?:going to|gonna)\s+be)\s+(?:(?:about|like|a\s+bit|a\s+little(?:\s+bit)?)\s+)?(?:(?:a\s+few\s+(?:min|mins|minutes?)|(?:half[-\s]+(?:an?\s+)?|an?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?half)?)\s*(?:hours?|hrs?)(?:\s+(?:and\s+)?(?:(?:a\s+)?(?:half|quarter)|\d{1,3}\s*(?:min|mins|minutes?)))?|\d{1,3}\s*(?:min|mins|minutes?))\s+)?(?:late|behind(?:\s+schedule)?)|(?:(?:sorry[,!\s]+)?(?:(?:i['’]m|i am|im|i['’]ll be|i will be)\s+)?delayed|(?:sorry[,!\s]+)?(?:my\s+)?(?:train|subway|bus|flight|plane)\s+(?:is\s+)?delayed|(?:i['’]m|i am|im)\s+(?:(?:so|really|very)\s+|a\s+(?:bit|little(?:\s+bit)?)\s+)?(?:late|behind\s+schedule)|behind\s+schedule))(?:\s*[,(-]?\s*(?:about\s+|like\s+|in\s+|by\s+)?(?:a\s+few\s+(?:min|mins|minutes?)|(?:half[-\s]+(?:an?\s+)?|an?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?half)?)\s*(?:hours?|hrs?)(?:\s+(?:and\s+)?(?:(?:a\s+)?(?:half|quarter)|\d{1,3}\s*(?:min|mins|minutes?)))?|\d{1,3}\s*(?:min|mins|minutes?))\s*\)?)?(?:\s*,?\s*(?:(?:(?:so|really|very)\s+)?sorry|(?:thanks|thank\s+you)(?:\s+(?:so\s+much|very\s+much|a\s+lot))?))?)[.!]*$/i;
const LATE_ARRIVAL_ETA_RX = /\b(half[-\s]+(?:an?\s+)?|an?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?half)?)\s*(min|mins|minutes?|hours?|hrs?)\b/i;

const LATE_ARRIVAL_COMPOUND_TAIL_RX = /^\s+(?:and\s+)?(?:(?:a\s+)?(quarter|half)|(\d{1,3})\s*(?:min|mins|minutes?))\b/i;

/** Extract a bounded ETA in minutes from a direct late-arrival text, if present. */
export function parseLateArrivalEtaMinutes(body: string): number | undefined {
  const text = normalizeLateArrivalWords(body.trim());
  const m = LATE_ARRIVAL_ETA_RX.exec(text);
  if (!m) return undefined;
  const stated = m[1]!.toLowerCase();
  const halfHours = /^(\d+(?:\.\d+)?)\s+and\s+(?:a\s+)?half$/.exec(stated);
  const amount = stated.startsWith("half") ? 0.5 : stated === "a" || stated === "an" ? 1
    : halfHours ? Number(halfHours[1]) + 0.5 : Number(stated);
  let minutes = /^h/i.test(m[2]!) ? amount * 60 : amount;
  if (/^h/i.test(m[2]!)) {
    const tail = LATE_ARRIVAL_COMPOUND_TAIL_RX.exec(text.slice(m.index + m[0].length));
    if (tail) minutes += tail[2] ? Number(tail[2]) : tail[1]?.toLowerCase() === "quarter" ? 15 : 30;
  }
  return Number.isFinite(minutes) ? Math.min(90, Math.max(1, Math.round(minutes))) : undefined;
}

/** Parse a direct late-arrival report along with its optional ETA in minutes. */
export function parseLateArrivalReport(body: string): { isLate: boolean; etaMinutes?: number } {
  const trimmed = normalizeLateArrivalWords(body.trim());
  if (!LATE_ARRIVAL_REPORT_RX.test(trimmed)) return { isLate: false };
  const etaMinutes = parseLateArrivalEtaMinutes(trimmed);
  return etaMinutes !== undefined ? { isLate: true, etaMinutes } : { isLate: true };
}

/** Accept an explicit report, leaving named requests to the existing relay conversation. */
export function isLateArrivalReport(body: string): boolean {
  return LATE_ARRIVAL_REPORT_RX.test(normalizeLateArrivalWords(body.trim()));
}

export function lateArrivalDeliveryId(delivery: LateArrivalDelivery): string {
  const { app, oppId, meetingAt, revision, from, to } = delivery;
  return lateArrivalDeliveryPrefix + [app, oppId, meetingAt, revision, from, to].map(part => encodeURIComponent(part)).join(":");
}

export function parseLateArrivalDeliveryId(id: string): LateArrivalDelivery | undefined {
  if (!id.startsWith(lateArrivalDeliveryPrefix)) return;
  const parts = id.slice(lateArrivalDeliveryPrefix.length).split(":");
  if (parts.length !== 6) return;
  try {
    const [app, oppId, time, version, from, to] = parts.map(decodeURIComponent);
    const meetingAt = Number(time), revision = Number(version);
    if (!app || !oppId || !from || !to || !Number.isSafeInteger(meetingAt) || meetingAt < 0 || !Number.isSafeInteger(revision) || revision < 0) return;
    const delivery = { app, oppId, meetingAt, revision, from, to };
    const appId = toAppId(app);
    return appId && lateArrivalDeliveryId(delivery) === id ? { ...delivery, app: appId } : undefined;
  } catch {
    return;
  }
}
