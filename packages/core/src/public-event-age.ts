import type { NetworkEvent } from "./types.ts";

const LISTING_COUNT = /\b(\d{1,3})(?:\+|[ -]+plus\b)(?=[^\S\r\n]*(?:tickets[ \t]+(?:left|remaining)\b|items[ \t]+for[ \t]+sale\b|dollars?\b|percent\b|%))/gi;
const ADVERTISED_COUNT = /\b((?:with|featuring|expecting|and|,)[ \t]+\d{1,3})(?:\+|[ -]+plus\b)(?=[ \t]+(?:stalls|food[ \t]+trucks|(?:raffle[ \t]+)?prizes|pages)\b)/gi;
const ATTENDANCE_FORECAST = /\b((?:with|featuring|expecting)[ \t]+\d{1,3})(?:\+|[ -]+plus\b)(?=[ \t]+(?:attendees|participants|guests|people)[ \t]+expected[ \t]*[.!]?[ \t]*$)/gi;
const EXPECTED_ATTENDANCE = /\b(expecting[ \t]+\d{1,3})(?:\+|[ -]+plus\b)(?=[ \t]+(?:attendees|participants|guests|people)(?:[ \t]+(?:today|tonight|tomorrow|this[ \t]+weekend))?[ \t]*[.!]?[ \t]*$)/gi;
const AGE_CONTEXT = /\b(?:ages?|aged|admission|entry|participants?|attendees?|guests?|must be|restricted to)\b[^\d.!?\r\n]*$/i;

function ignoreListingCounts(field: string): string {
  const keepAge = (phrase: string, count: string, offset: number, text: string) =>
    AGE_CONTEXT.test(text.slice(0, offset)) ? phrase : count;
  return field
    .replace(LISTING_COUNT, keepAge)
    .replace(ADVERTISED_COUNT, keepAge)
    .replace(ATTENDANCE_FORECAST, keepAge)
    .replace(EXPECTED_ATTENDANCE, keepAge);
}

const EXPLICIT_EVENT_MIN_AGES = [
  /(?<!\$)\b(\d{1,3})[\s-]*(?:(?:years?|yrs?)(?:[\s-]+(?:old|of[\s-]+age))?[\s-]*)?(?:\+(?![^\S\r\n]*(?:tax|fees?|tip|vendors?|artists?|booths?|minutes?|hours?|miles?|songs?|books?)\b)|(?:and|or|&)[\s-]*(?:older|up|over))/gi,
  /(?<!\$)\b(18|21)(?:[\s-]+(?:years?|yrs?)(?:[\s-]+(?:old|of[\s-]+age))?)?[\s-]+plus\b(?![^\S\r\n]+(?:tax|fees?|tip|vendors?|artists?|booths?|minutes?|hours?|miles?|songs?|books?)\b)/gi,
  /\b(\d{1,3})[\s-]+(?:years?|yrs?)(?:[\s-]+(?:old|of[\s-]+age))?[\s-]+plus\b/gi,
  /\b(?:minimum|min\.?)\s+age\s*(?::|is|of)?\s*(\d{1,3})\b(?!\s*(?:people|guests?|attendees|members?|players?|tickets?|books?|items?|songs?|minutes?|hours?|days?|weeks?|months?|miles?|km|ft|feet|inches?|lbs?|pounds?|kg|cm|m\b|meters?|degrees?|dollars?|percent|words?)\b)/gi,
  /\bage[\s-]+(?:limits?|requirements?|restrictions?)\s*(?::|is|of)?\s*(\d{1,3})\b(?!\s*(?:people|guests?|attendees|members?|players?|tickets?|books?|items?|songs?|minutes?|hours?|days?|weeks?|months?|miles?|km|ft|feet|inches?|lbs?|pounds?|kg|cm|m\b|meters?|degrees?|dollars?|percent|words?)\b)(?!\s+(?:years?|yrs?)\s+(?:of\s+)?(?:experience|in\s+business)\b)/gi,
  /\bover[ -](\d{1,3})s\b/gi,
  /\bstrictly[ -]over[ -](\d{1,3})(?!\d)(?!\s*(?:%|(?:people|guests?|attendees|members?|players?|tickets?|vendors?|artists?|booths?|songs?|books?|items?|characters?|minutes?|hours?|days?|weeks?|months?|years?(?![\s-]+(?:old|of[\s-]+age)\b)|yrs?(?![\s-]+(?:old|of[\s-]+age)\b)|miles?|km|ft|feet|inches?|in\b|lbs?|pounds?|kg|cm|m\b|meters?|degrees?|dollars?|percent|words?|st|nd|rd|th)\b))/gi,
  /\bover[ -](\d{1,3})(?!\d)[.,]?\s+(?:only|welcome|admitted|id\s+required)\b/gi,
  /\b(\d{1,3})s[\s-]+(?:and|or|&)[\s-]*(?:older|upwards?|up|over)\b/gi,
  /\b(?:over|above)\s+the\s+age\s+of\s+(\d{1,3})\b(?!\s*(?:people|guests?|attendees|members?|players?|tickets?|books?|items?|songs?|minutes?|hours?|days?|weeks?|months?|miles?|km|ft|feet|inches?|lbs?|pounds?|kg|cm|m\b|meters?|degrees?|dollars?|percent|words?)\b)/gi,
  /\bno\s+under[ -](\d{1,3})s?\b/gi,
  /\b(?:no\s+one|nobody)\s+under[ -](\d{1,3})s?\b(?!\s*(?:feet|ft|inches?|in\b|lbs?|pounds?|kg|cm|m\b|meters?|miles?|km)\b)(?!\s+(?:admitted\s+(?:for\s+)?free|(?:gets?\s+in|is|are)\s+free|free\b))/gi,
  /\bunder[ -](\d{1,3})s?\s+(?:will\s+)?(?:not|never)\s+(?:be\s+)?(?:admitted|allowed|permitted)\b(?!\s+(?:for\s+)?free\b)/gi,
  /\bmust\s+be\s+(?:at\s+least\s+)?(?:over\s+|above\s+)?(\d{1,3})(?:\s+years?(?:\s+old|\s+of\s+age)?)?\s+to\s+(?:enter|attend|get\s+in(?:side)?)(?!\s+line\b)/gi,
  /\bmust\s+be\s+(?:at\s+least\s+)?(?:over|above)\s+(\d{1,3})\b(?!\s*%|\s+(?:people|guests?|attendees|characters?|items?|songs?|books?|tickets?|vendors?|minutes?|hours?|dollars?|percent|degrees?|miles?|km|ft|feet|inches?|lbs?|kg|words?)\b)/gi,
  /\bmust\s+be\s+(?:at\s+least\s+)?(\d{1,3})\s+(?:years?|yrs?)\s+(?:old|of\s+age)\b/gi,
  /(?<!\b(?:teams?|part(?:y|ies)|groups?|tables?|bookings?|reservations?|classes?)\s+)\bmust\s+be\s+at\s+least\s+(\d{1,3})\b(?!\s*%)(?!\s+(?:people|guests?|attendees|members?|players?|characters?|items?|songs?|books?|tickets?|vendors?|minutes?|hours?|days?|weeks?|months?|dollars?|percent|degrees?|miles?|km|ft|feet|inches?|lbs?|kg|words?)\b)(?!\s+(?:years?|yrs?)\s+(?:of\s+)?(?:experience|in\s+business)\b)/gi,
  /(?<!\b(?:teams?|part(?:y|ies)|groups?|tables?|bookings?|reservations?|classes?)(?:\s+size)?\s+)\bmust\s+be\s+(?:at\s+least\s+)?(\d{1,3})(?:\s+(?:years?|yrs?)(?:\s+(?:old|of\s+age))?)?,?\s+(?:with|w\/)\s+(?:an?\s+)?(?:valid\s+)?(?:photo\s+|government[\s-]issued\s+)?id\b/gi,
];
const EVENT_AGE_RANGE = /\bages?\s*:?\s*(\d{1,3})\s*(?:[-–—]|\bto\b)\s*(\d{1,3})\b/gi;
const ADULT_21_CUES = /\b(?:(?<!\$)21\s*\+(?![^\S\r\n]*(?:tax|fees?|tip|vendors?|artists?|booths?|minutes?|hours?|miles?|songs?|books?)\b)|cocktail\s*(?:bar|lounge|hour|night|party)|wine\s*(?:bar|tasting|crawl|mixer)|beer\s*(?:garden|crawl|tasting)|brewery|taproom|pub\s*crawl|bar\s*crawl|dive\s*bar|sports\s*bar|rooftop\s*bar|speakeasy|nightclub|burlesque|open\s*bar|boozy\s*brunch|(?:whiskey|bourbon|mezcal|tequila|gin|spirits)\s*tasting)\b/i;
const ADULT_18_CUES = /\b(?:adults?[ -]only|for\s+adults|no\s+minors|minors\s+(?:are\s+)?not\s+(?:allowed|admitted|permitted)|(?<!\$)18\s*\+(?![^\S\r\n]*(?:tax|fees?|tip|vendors?|artists?|booths?|minutes?|hours?|miles?|songs?|books?)\b)|singles\s*(?:mixer|night|event|party)|speed\s*dating)\b/i;

const SPELLED_AGE_VALUES: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const SPELLED_AGE = "(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[ -](?:one|two|three|four|five|six|seven|eight|nine))?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|one|two|three|four|five|six|seven|eight|nine)";
const spelledAgeValue = (phrase: string): number =>
  phrase.toLowerCase().split(/[ -]+/).reduce((sum, word) => sum + (SPELLED_AGE_VALUES[word] ?? 0), 0);
// The digit arms above read any stated age; the spelled arms mirror them for the
// same gate forms, not only eighteen/twenty-one. The bare "N and older"/"N plus"
// form needs a plausible age so counts ("one plus one") stay unread.
const SPELLED_EVENT_MIN_AGES: readonly (readonly [RegExp, number])[] = [
  [new RegExp(`\\b(${SPELLED_AGE})(?:\\s+years?\\s+(?:old|of\\s+age))?\\s*(?:(?:and|or|&)\\s*(?:older|up|over|above)\\b|[ -]plus\\b(?!\\s*(?:tax|fees?|tip|vendors?|artists?|booths?|minutes?|hours?|miles?|songs?|books?)\\b))`, "gi"), 5],
  [new RegExp(`\\b(?:minimum|min\\.?)\\s+age\\s*(?::|is|of)?\\s*(${SPELLED_AGE})\\b`, "gi"), 1],
  [new RegExp(`\\bno\\s+(?:one\\s+|nobody\\s+)?under[ -](${SPELLED_AGE})\\b`, "gi"), 1],
  [new RegExp(`\\bunder[ -](${SPELLED_AGE})\\s+(?:will\\s+)?(?:not|never)\\s+(?:be\\s+)?(?:admitted|allowed|permitted)\\b`, "gi"), 1],
  [new RegExp(`\\bmust\\s+be\\s+(?:at\\s+least\\s+)?(?:over\\s+|above\\s+)?(${SPELLED_AGE})(?:\\s+years?\\s+(?:old|of\\s+age))?\\s+to\\s+(?:enter|attend|get\\s+in(?:side)?)\\b`, "gi"), 1],
  [new RegExp(`\\b(?:over|above)\\s+the\\s+age\\s+of\\s+(${SPELLED_AGE})\\b`, "gi"), 1],
];
const SPELLED_EVENT_AGE_RANGE = new RegExp(`\\bages?\\s*:?\\s*(${SPELLED_AGE})\\s*(?:[-–—]|\\bto\\b)\\s*(${SPELLED_AGE})\\b`, "gi");

export function listedEventMinimumAge(
  event: Pick<NetworkEvent, "title"> & { tags?: readonly string[]; description?: string; venue?: string; listing?: { venue?: string } },
): number {
  const words = [
    event.title,
    event.description ?? "",
    event.venue ?? "",
    event.listing?.venue ?? "",
    ...(event.tags ?? []),
  ].map(ignoreListingCounts).join("\n");
  const explicit = EXPLICIT_EVENT_MIN_AGES.flatMap(re => [...words.matchAll(re)].map(m => Number(m[1])));
  const ranged = [...words.matchAll(EVENT_AGE_RANGE)]
    .flatMap(m => Number(m[1]) <= Number(m[2]) ? [Number(m[1])] : []);
  const spelled = SPELLED_EVENT_MIN_AGES.flatMap(([re, floor]) =>
    [...words.matchAll(re)].map(m => spelledAgeValue(m[1]!)).filter(value => value >= floor));
  const spelledRanged = [...words.matchAll(SPELLED_EVENT_AGE_RANGE)]
    .flatMap(m => spelledAgeValue(m[1]!) <= spelledAgeValue(m[2]!) ? [spelledAgeValue(m[1]!)] : []);
  const spelledMin = Math.max(0, ...spelled, ...spelledRanged);
  const cueMin = Math.max(spelledMin, ADULT_21_CUES.test(words) ? 21 : ADULT_18_CUES.test(words) ? 18 : 0);
  return Math.max(cueMin, ...explicit, ...ranged);
}
