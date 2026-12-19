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

/**
 * Every Portuguese late-arrival cue in one table, read as its English equivalent so the
 * report grammar and ETA extraction below apply unchanged: vou chegar atrasado, chego
 * vinte minutos atrasado, chegarei com 20 minutos de atraso, estou atrasada, me
 * atrasei, venho com atraso, vou atrasar, nao chego a tempo, estou preso no transito,
 * meu trem atrasou, desculpa / sinto muito, obrigado, meia hora, um quarto de hora,
 * uma hora e meia, spelled amounts (cinco, dez, quarenta e cinco minutos). Accents
 * are optional. Only first-person present/future forms are read: "ele vai chegar
 * atrasado", "voce vai atrasar?", "nao vou chegar atrasado", "se eu chegar atrasado"
 * and "ontem cheguei atrasado" stay no report, and "chego em 20 minutos" /
 * "chego a tempo" name no lateness.
 */
const LATE_PT_NUMBERS: Record<string, number> = {
  um: 1, uma: 1, dois: 2, duas: 2, "três": 3, tres: 3, quatro: 4, cinco: 5, seis: 6,
  sete: 7, oito: 8, nove: 9, dez: 10, onze: 11, doze: 12, treze: 13, catorze: 14,
  quatorze: 14, quinze: 15, dezesseis: 16, dezasseis: 16, dezessete: 17,
  dezassete: 17, dezoito: 18, dezenove: 19, dezanove: 19, vinte: 20, trinta: 30,
  quarenta: 40, cinquenta: 50, sessenta: 60, setenta: 70, oitenta: 80, noventa: 90,
  cem: 100,
};
const LATE_PT_TRANSPORT: Record<string, string> = {
  trem: "train", "metrô": "subway", metro: "subway", "ônibus": "bus", onibus: "bus",
  voo: "flight", "avião": "flight", aviao: "flight",
};
const LATE_PT_AMOUNT = String.raw`(?:about\s+)?\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?(?:half|quarter))?\s*(?:minutes|hours)`;
const LATE_PT_VEHICLE = String.raw`(?:trem|metrô|metro|ônibus|onibus|voo|avião|aviao)`;

function normalizeLateArrivalPortuguese(body: string): string {
  return body
    .replace(/^(?:desculpa|perdão|perdao|sinto muito)(?:\s+pelo\s+atraso)?[,!¡\s]+/i, "sorry, ")
    .replace(/,\s*(?:desculpa|perdão|perdao|sinto muito)[.!]*$/i, ", sorry")
    .replace(/[,\s]+obrigad[oa][.!]*$/i, ", thanks")
    .replace(/^(?:estou a caminho|já estou indo|ja estou indo|tem\s+(?:muito\s+)?trânsito|tem\s+(?:muito\s+)?transito|o\s+trânsito\s+está\s+(?:horrível|terrível|parado)|o\s+transito\s+esta\s+(?:horrivel|terrivel|parado))[,!. ]+/i, "")
    .replace(/\buma hora e meia\b|\bhora e meia\b/gi, "1 and a half hours")
    .replace(/\buma hora e (?:um\s+)?quarto\b/gi, "1 and a quarter hours")
    .replace(/\btrês quartos de hora\b|\btres quartos de hora\b/gi, "45 minutes")
    .replace(/\b(?:um\s+)?quarto de hora\b/gi, "15 minutes")
    .replace(/\bmeia hora\b/gi, "30 minutes")
    .replace(/\b(vinte|trinta|quarenta|cinquenta|sessenta|setenta|oitenta|noventa)\s+e\s+(um|uma|dois|duas|três|tres|quatro|cinco|seis|sete|oito|nove)\b(?=\s+(?:minutos?|horas?)\b)/gi,
      (_m, tens: string, units: string) => String((LATE_PT_NUMBERS[tens.toLowerCase()] ?? 0) + (LATE_PT_NUMBERS[units.toLowerCase()] ?? 0)))
    .replace(new RegExp(String.raw`\b(${Object.keys(LATE_PT_NUMBERS).sort((a, b) => b.length - a.length).join("|")})\b(?=\s+(?:minutos?|horas?)\b)`, "gi"),
      word => String(LATE_PT_NUMBERS[word.toLowerCase()] ?? word))
    .replace(/\bminutos?\b/gi, "minutes")
    .replace(/\bhoras?\b/gi, "hours")
    .replace(/\b(\d+(?:\.\d+)?)\s+hours\s+e\s+meia\b/gi, "$1 and a half hours")
    .replace(/\b(?:uns|umas|cerca de|mais ou menos)\s+(?=\d)/gi, "about ")
    .replace(new RegExp(String.raw`\b(?:meu|o|a)\s+(${LATE_PT_VEHICLE})\s+(?:tem|está\s+com|esta\s+com)\s+(${LATE_PT_AMOUNT})\s+de\s+atraso\b`, "gi"),
      (_m, vehicle: string, amount: string) => `my ${LATE_PT_TRANSPORT[vehicle.toLowerCase()] ?? "train"} is delayed by ${amount}`)
    .replace(new RegExp(String.raw`\b(?:meu|o|a)\s+(${LATE_PT_VEHICLE})\s+(?:atrasou|está\s+atrasad[oa]|esta\s+atrasad[oa]|está\s+com\s+atraso|esta\s+com\s+atraso)(?![a-záéíóúâêôãõç])`, "gi"),
      (_m, vehicle: string) => `my ${LATE_PT_TRANSPORT[vehicle.toLowerCase()] ?? "train"} is delayed`)
    .replace(/\b(?:estou\s+|tô\s+|to\s+)?pres[oa]\s+no\s+(?:trânsito|transito)\b/gi, "delayed")
    .replace(new RegExp(String.raw`\b(?:(?:eu\s+)?me\s+atrasei|vou\s+(?:me\s+)?atrasar|estou\s+com|tenho)\s+(${LATE_PT_AMOUNT})\s+de\s+atraso\b|\b(?:(?:eu\s+)?me\s+atrasei|vou\s+(?:me\s+)?atrasar|estou)\s+(${LATE_PT_AMOUNT})(?:\s+atrasad[oa])?\b`, "gi"),
      (_m, carried: string | undefined, plain: string | undefined) => `I'm delayed by ${carried ?? plain}`)
    .replace(new RegExp(String.raw`\b(?:eu\s+)?(?:vou\s+chegar|chegarei|chego|venho|vou)\s+com\s+(${LATE_PT_AMOUNT})\s+de\s+atraso\b`, "gi"),
      (_m, amount: string) => `I'll be ${amount} late`)
    .replace(new RegExp(String.raw`\b(?:eu\s+)?(?:vou\s+chegar|chegarei|chego|estou\s+chegando|chegando)\s+(${LATE_PT_AMOUNT})\s+atrasad[oa]\b`, "gi"),
      (_m, amount: string) => `I'll be ${amount} late`)
    .replace(/\bnão\s+(?:vou\s+chegar|chego|consigo\s+chegar)\s+(?:a\s+tempo|no\s+horário|no\s+horario)\b|\bnao\s+(?:vou\s+chegar|chego|consigo\s+chegar)\s+(?:a\s+tempo|no\s+horario)\b/gi, "I'll be late")
    .replace(/\b(?:eu\s+)?(?:vou\s+chegar|chegarei|chego|venho|estou\s+chegando|chegando|estou|tô|to)\s+(um\s+pouco\s+|muito\s+)?atrasad[oa]\b/gi,
      (_m, hedge: string | undefined) => hedge ? `I'm ${/^muito/i.test(hedge) ? "very" : "a little"} late` : "I'll be late")
    .replace(/\b(?:eu\s+)?(?:vou\s+chegar|chegarei|chego|venho|vou)\s+com\s+atraso\b/gi, "I'll be late")
    .replace(/\bestou\s+um\s+pouco\s+com\s+atraso\b/gi, "I'm a little late")
    .replace(/\b(?:estou\s+com\s+atraso|tô\s+com\s+atraso|to\s+com\s+atraso|(?:eu\s+)?me\s+atrasei)(?![a-záéíóúâêôãõç])/gi, "I'm delayed")
    .replace(/\bvou\s+(?:me\s+)?atrasar\s+um\s+pouco\b/gi, "I'm a little late")
    .replace(/\bvou\s+(?:me\s+)?atrasar(?![a-záéíóúâêôãõç])/gi, "I'll be late");
}

function normalizeLateArrivalWords(body: string): string {
  return normalizeLateArrivalPortuguese(body).replace(/\bwe(?:['’]ll| will)\b/gi, "I'll")
    .replace(/\bwe(?:['’]re| are)\b/gi, "I'm")
    .replace(/\b(?:very\s+)?(?:slightly|somewhat|kind of|kinda|pretty|quite|rather|a tad)\s+(late|behind schedule)\b/gi, "a little $1")
    .replace(/\bhalf\s+of\s+an?\s+hour\b/gi, "30 minutes")
    .replace(/\ba couple(?:\s+of)?(?=\s+(?:min|mins|minutes?|hours?|hrs?)\b)/gi, "2")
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
