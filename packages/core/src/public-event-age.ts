import type { NetworkEvent } from "./types.ts";

const EXPLICIT_EVENT_MIN_AGES = [
  /(?<!\$)\b(\d{1,3})[\s-]*(?:(?:years?|yrs?)(?:[\s-]+(?:old|of[\s-]+age))?[\s-]*)?(?:\+(?!\s*(?:tax|fees?|tip|vendors?|artists?|booths?|minutes?|hours?|miles?|songs?|books?|attendees?|participants?|members?|runners?|exhibitors?|performers?|volunteers?|stalls?|sponsors?|food\s+trucks?|tickets?|seats?|workshops?|stages?|photos?|items?|products?|dishes?|beers?|cocktails?|mocktails?|prizes?|raffle\s+prizes?|pages?|seniors?|singles?|bands?|djs?)\b)|(?:and|or|&)[\s-]*(?:older|up|over))/gi,
  /(?<!\$)\b(18|21)(?:[\s-]+(?:years?|yrs?)(?:[\s-]+(?:old|of[\s-]+age))?)?[\s-]+plus\b(?!\s+(?:tax|fees?|tip|people|guests?|vendors?|artists?|booths?|minutes?|hours?|miles?|songs?|books?|attendees?|participants?|members?|runners?|exhibitors?|performers?|volunteers?|stalls?|sponsors?|food\s+trucks?|tickets?|seats?|workshops?|stages?|photos?|items?|products?|dishes?|beers?|cocktails?|mocktails?|prizes?|raffle\s+prizes?|pages?|seniors?|singles?|bands?|djs?))/gi,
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
const ADULT_21_CUES = /\b(?:(?<!\$)21\s*\+(?!\s*(?:tax|fees?|tip|vendors?|artists?|booths?|minutes?|hours?|miles?|songs?|books?|attendees?|participants?|members?|runners?|exhibitors?|performers?|volunteers?|stalls?|sponsors?|food\s+trucks?|tickets?|seats?|workshops?|stages?|photos?|items?|products?|dishes?|beers?|cocktails?|mocktails?|prizes?|raffle\s+prizes?|pages?|seniors?|singles?|bands?|djs?)\b)|cocktail\s*(?:bar|lounge|hour|night|party)|wine\s*(?:bar|tasting|crawl|mixer)|beer\s*(?:garden|crawl|tasting)|brewery|taproom|pub\s*crawl|bar\s*crawl|dive\s*bar|sports\s*bar|rooftop\s*bar|speakeasy|nightclub|burlesque|open\s*bar|boozy\s*brunch|(?:whiskey|bourbon|mezcal|tequila|gin|spirits)\s*tasting)\b/i;
const ADULT_18_CUES = /\b(?:adults?[ -]only|for\s+adults|(?<!\$)18\s*\+(?!\s*(?:tax|fees?|tip|vendors?|artists?|booths?|minutes?|hours?|miles?|songs?|books?|attendees?|participants?|members?|runners?|exhibitors?|performers?|volunteers?|stalls?|sponsors?|food\s+trucks?|tickets?|seats?|workshops?|stages?|photos?|items?|products?|dishes?|beers?|cocktails?|mocktails?|prizes?|raffle\s+prizes?|pages?|seniors?|singles?|bands?|djs?)\b)|singles\s*(?:mixer|night|event|party)|speed\s*dating)\b/i;

export function listedEventMinimumAge(
  event: Pick<NetworkEvent, "title"> & { tags?: readonly string[]; description?: string; venue?: string; listing?: { venue?: string } },
): number {
  const words = [
    event.title,
    event.description ?? "",
    event.venue ?? "",
    event.listing?.venue ?? "",
    ...(event.tags ?? []),
  ].join(" ");
  const explicit = EXPLICIT_EVENT_MIN_AGES.flatMap(re => [...words.matchAll(re)].map(m => Number(m[1])));
  const ranged = [...words.matchAll(EVENT_AGE_RANGE)]
    .flatMap(m => Number(m[1]) <= Number(m[2]) ? [Number(m[1])] : []);
  const cueMin = ADULT_21_CUES.test(words) ? 21 : ADULT_18_CUES.test(words) ? 18 : 0;
  return Math.max(cueMin, ...explicit, ...ranged);
}
