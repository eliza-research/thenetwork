import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Punjabi arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Punjabi folds to its Latin
// consonant skeleton inside the reader (Gurmukhi consonants
// and vowel signs to Latin, addak/virama dropped, Gurmukhi
// digits to ASCII), since \b is ASCII-only. Its script range
// is disjoint from Gujarati, so neither reader folds the other. Denials, questions,
// another person's arrival, past/future days and conditions
// stay no update; almost-arrived reads en route, never arrived.
test.each([
  ["ਇਹ ਜਗ੍ਹਾ ਬੰਦ ਹੈ", "venue_closed", undefined],
  ["ਕੈਫੇ ਬੰਦ ਹੈ", "venue_closed", undefined],
  ["ਰੈਸਟੋਰੈਂਟ ਬੰਦ ਹੈ", "venue_closed", undefined],
  ["ਬਾਰ ਬੰਦ ਹੈ", "venue_closed", undefined],
  ["ਅੱਜ ਬੰਦ ਹੈ", "venue_closed", undefined],
  ["ਅਜੇ ਖੁੱਲ੍ਹਿਆ ਨਹੀਂ", "venue_closed", undefined],
  ["ਦਰਵਾਜ਼ੇ ਤੇ ਤਾਲਾ ਹੈ", "venue_closed", undefined],
  ["ਬੋਰਡ ਤੇ ਬੰਦ ਹੈ ਲਿਖਿਆ ਹੈ", "venue_closed", undefined],
  ["ਬੰਦ ਹੈ", "venue_closed", undefined],
  ["ਇੱਥੇ ਭਰਿਆ ਹੋਇਆ ਹੈ", "venue_full", undefined],
  ["ਇਹ ਜਗ੍ਹਾ ਭਰੀ ਹੋਈ ਹੈ", "venue_full", undefined],
  ["ਕੋਈ ਟੇਬਲ ਖਾਲੀ ਨਹੀਂ", "venue_full", undefined],
  ["ਸਾਰੇ ਟੇਬਲ ਭਰੇ ਹਨ", "venue_full", undefined],
  ["ਲੰਮੀ ਲਾਈਨ ਹੈ", "venue_full", undefined],
  ["ਇੱਕ ਘੰਟਾ ਉਡੀਕ ਕਰਨੀ ਪਵੇਗੀ", "venue_full", undefined],
  ["ਮੈਨੂੰ ਤੂੰ ਮਿਲ ਗਿਆ", "met", undefined],
  ["ਮੈਂ ਤੇਰੇ ਨਾਲ ਹਾਂ", "met", undefined],
  ["ਅਸੀਂ ਇਕੱਠੇ ਹਾਂ", "met", undefined],
  ["ਅਸੀਂ ਸਾਰੇ ਇਕੱਠੇ ਹਾਂ", "met", undefined],
  ["ਅਸੀਂ ਇਕੱਠੇ ਬੈਠੇ ਹਾਂ", "met", undefined],
  ["ਸਾਰੇ ਇੱਥੇ ਹਨ", "met", undefined],
  ["ਸਾਰੇ ਆ ਗਏ ਹਨ", "met", undefined],
  ["ਅਸੀਂ ਸਾਰੇ ਇੱਥੇ ਹਾਂ", "met", undefined],
  ["ਤੂੰ ਦਿਖਾਈ ਨਹੀਂ ਦਿੰਦਾ", "cannot_find", undefined],
  ["ਮੈਨੂੰ ਤੂੰ ਦਿਖਾਈ ਨਹੀਂ ਦਿੰਦਾ", "cannot_find", undefined],
  ["ਕੋਈ ਦਿਖਾਈ ਨਹੀਂ ਦਿੰਦਾ", "cannot_find", undefined],
  ["ਪ੍ਰਵੇਸ਼ ਦੁਆਰ ਨਹੀਂ ਮਿਲ ਰਿਹਾ", "cannot_find", undefined],
  ["ਮੈਂ ਤੈਨੂੰ ਲੱਭ ਰਿਹਾ ਹਾਂ", "cannot_find", undefined],
  ["ਤੂੰ ਕਿੱਥੇ ਹੈਂ ?", "cannot_find", undefined],
  ["ਤੁਸੀਂ ਕਿੱਥੇ ਹੋ ?", "cannot_find", undefined],
  ["ਟੇਬਲ ਮਿਲ ਗਿਆ", "seated", undefined],
  ["ਸਾਡੇ ਕੋਲ ਟੇਬਲ ਹੈ", "seated", undefined],
  ["ਮੈਂ ਬੈਠਾ ਹਾਂ", "seated", undefined],
  ["ਅਸੀਂ ਬਾਹਰ ਬੈਠੇ ਹਾਂ", "seated", undefined],
  ["ਅਸੀਂ ਬੈਠੇ ਹਾਂ", "seated", undefined],
  ["ਮੈਂ ਆ ਗਿਆ ਹਾਂ", "arrived", undefined],
  ["ਅਸੀਂ ਆ ਗਏ ਹਾਂ", "arrived", undefined],
  ["ਮੈਂ ਇੱਥੇ ਹਾਂ", "arrived", undefined],
  ["ਅਸੀਂ ਇੱਥੇ ਹਾਂ", "arrived", undefined],
  ["ਮੈਂ ਤੇਰੀ ਉਡੀਕ ਕਰ ਰਿਹਾ ਹਾਂ", "arrived", undefined],
  ["ਮੈਂ ਪ੍ਰਵੇਸ਼ ਦੁਆਰ ਦੇ ਸਾਹਮਣੇ ਹਾਂ", "arrived", undefined],
  ["ਮੈਂ ਅੰਦਰ ਹਾਂ", "arrived", undefined],
  ["ਮੈਂ ਬਾਹਰ ਹਾਂ", "arrived", undefined],
  ["ਮੈਂ ਰਸਤੇ ਵਿੱਚ ਹਾਂ", "en_route", undefined],
  ["ਅਸੀਂ ਰਸਤੇ ਵਿੱਚ ਹਾਂ", "en_route", undefined],
  ["ਲਗਭਗ ਆ ਗਿਆ ਹਾਂ", "en_route", undefined],
  ["ਲਗਭਗ ਉੱਥੇ ਹਾਂ", "en_route", undefined],
  ["ਲਗਭਗ ਇੱਥੇ ਹਾਂ", "en_route", undefined],
  ["ਮੈਂ ਹੁਣੇ ਨਿਕਲਿਆ ਹਾਂ", "en_route", undefined],
  ["ਮੈਂ ਟੈਕਸੀ ਵਿੱਚ ਹਾਂ", "en_route", undefined],
  ["ਮੈਂ ਟੈਕਸੀ ਲੈ ਲਈ ਹੈ", "en_route", undefined],
  ["ਮੈਂ ਜਲਦੀ ਆਵਾਂਗਾ", "en_route", undefined],
  ["ਮੈਂ ਆ ਰਿਹਾ ਹਾਂ", "en_route", undefined],
  ["ਮੈਂ ਰਸਤੇ ਵਿੱਚ ਹਾਂ, ਦਸ ਮਿੰਟ ਵਿੱਚ", "en_route", 10],
  ["ਪੰਜ ਮਿੰਟ ਵਿੱਚ", "en_route", 5],
  ["ਪੱਚੀ ਮਿੰਟ ਵਿੱਚ", "en_route", 25],
  ["ਪੰਦਰਾਂ ਮਿੰਟ ਵਿੱਚ", "en_route", 15],
  ["ਤੀਹ ਮਿੰਟ ਵਿੱਚ", "en_route", 30],
  ["ਅੱਧੇ ਘੰਟੇ ਵਿੱਚ", "en_route", 30],
  ["ਇੱਕ ਘੰਟੇ ਵਿੱਚ", "en_route", 60],
  ["ਇੱਕ ਮਿੰਟ ਵਿੱਚ", "en_route", 1],
  ["ਦੋ ਮਿੰਟ ਵਿੱਚ", "en_route", 2],
  ["੫ ਮਿੰਟ ਵਿੱਚ", "en_route", 5],
  ["੧੦ ਮਿੰਟ ਵਿੱਚ", "en_route", 10],
  ["ਮੈਂ ਇੱਥੇ ਹਾਂ, ਦਸ ਮਿੰਟ ਵਿੱਚ", "en_route", 10],
  ["ਦਸ ਮਿੰਟ ਵਿੱਚ, ਮੈਂ ਇੱਥੇ ਹਾਂ", "en_route", 10],
  ["ਮੈਂ ਆ ਗਿਆ ਹਾਂ, ਮੈਂ ਤੇਰੀ ਉਡੀਕ ਕਰ ਰਿਹਾ ਹਾਂ", "arrived", undefined],
  ["ਅਸੀਂ ਸਾਰੇ ਇਕੱਠੇ ਹਾਂ", "met", undefined],
  ["ਦਸ ਮਿੰਟ ਵਿੱਚ ਪਹੁੰਚਾਂਗਾ", "en_route", 10],
  ["ਵੀਹ ਮਿੰਟ ਵਿੱਚ", "en_route", 20],
  ["ਪੰਤਾਲੀ ਮਿੰਟ ਵਿੱਚ", "en_route", 45],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["ਮੈਂ ਇੱਥੇ ਨਹੀਂ", undefined, undefined],
  ["ਇਹ ਜਗ੍ਹਾ ਬੰਦ ਨਹੀਂ", undefined, undefined],
  ["ਇਹ ਜਗ੍ਹਾ ਬੰਦ ਹੈ ?", undefined, undefined],
  ["ਇੱਥੇ ਭਰਿਆ ਹੋਇਆ ਹੈ ?", undefined, undefined],
  ["ਉਹ ਕਹਿੰਦਾ ਹੈ ਮੈਂ ਇੱਥੇ ਹਾਂ", undefined, undefined],
  ["ਸ਼ਾਇਦ ਮੈਂ ਆ ਗਿਆ ਹਾਂ", undefined, undefined],
  ["ਸ਼ਾਇਦ ਮੈਂ ਜਲਦੀ ਆਵਾਂਗਾ ਦਸ ਮਿੰਟ ਵਿੱਚ", undefined, undefined],
  ["ਮੈਂ ਕੱਲ੍ਹ ਇੱਥੇ ਹਾਂ", undefined, undefined],
  ["ਕੱਲ੍ਹ, ਮੈਂ ਇੱਥੇ ਹਾਂ", undefined, undefined],
  ["ਕੱਲ੍ਹ, ਇੱਥੇ ਭਰਿਆ ਹੋਇਆ ਹੈ", undefined, undefined],
  ["ਮੈਂ ਘਰ ਵਿੱਚ ਹਾਂ", undefined, undefined],
  ["ਖੁੱਲ੍ਹਿਆ ਹੈ", undefined, undefined],
  ["ਟੇਬਲ ਖਾਲੀ ਹੈ", undefined, undefined],
  ["ਅਸੀਂ ਕਦੋਂ ਮਿਲਾਂਗੇ ?", undefined, undefined],
  ["ਉਹ ਆ ਗਿਆ ਹੈ", undefined, undefined],
  ["ਉਹ ਆ ਗਏ ਹਨ", undefined, undefined],
  ["ਅਗਲੇ ਹਫ਼ਤੇ, ਮੈਂ ਇੱਥੇ ਹਾਂ", undefined, undefined]
] as const)("reads %j as %s", (body, state, etaMinutes) => {
  const got = parseArrivalText(body);
  if (state === undefined) {
    expect(got).toBeUndefined();
  } else if (etaMinutes === undefined) {
    expect(got?.state).toBe(state);
  } else {
    expect(got).toMatchObject({ state, etaMinutes });
  }
});

test.each(["ਸਾਰੇ ਇੱਥੇ ਹਨ", "ਸਾਰੇ ਆ ਗਏ ਹਨ", "ਅਸੀਂ ਸਾਰੇ ਇੱਥੇ ਹਾਂ"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
