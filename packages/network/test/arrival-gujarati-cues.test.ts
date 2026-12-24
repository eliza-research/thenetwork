import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Gujarati arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Gujarati folds to its Latin
// consonant skeleton inside the reader (Gujarati consonants
// and vowel signs to Latin, virama dropped, Gujarati digits
// to ASCII), since \b is ASCII-only. Its script range is
// disjoint from Punjabi, so neither reader folds the other. Denials, questions,
// another person's arrival, past/future days and conditions
// stay no update; almost-arrived reads en route, never arrived.
test.each([
  ["આ જગ્યા બંધ છે", "venue_closed", undefined],
  ["કેફે બંધ છે", "venue_closed", undefined],
  ["રેસ્ટોરન્ટ બંધ છે", "venue_closed", undefined],
  ["બાર બંધ છે", "venue_closed", undefined],
  ["આજે બંધ છે", "venue_closed", undefined],
  ["હજી ખુલ્યું નથી", "venue_closed", undefined],
  ["દરવાજા પર તાળું છે", "venue_closed", undefined],
  ["બોર્ડ પર બંધ છે એમ લખ્યું છે", "venue_closed", undefined],
  ["બંધ છે", "venue_closed", undefined],
  ["અહીં ભરેલું છે", "venue_full", undefined],
  ["આ જગ્યા ભરેલી છે", "venue_full", undefined],
  ["એક પણ ટેબલ ખાલી નથી", "venue_full", undefined],
  ["બધા ટેબલ ભરેલા છે", "venue_full", undefined],
  ["લાંબી લાઈન છે", "venue_full", undefined],
  ["એક કલાક રાહ જોવી પડશે", "venue_full", undefined],
  ["મને તમે મળી ગયા", "met", undefined],
  ["હું તમારી સાથે છું", "met", undefined],
  ["આપણે સાથે છીએ", "met", undefined],
  ["આપણે બધા સાથે છીએ", "met", undefined],
  ["આપણે સાથે બેઠા છીએ", "met", undefined],
  ["બધા અહીં છે", "met", undefined],
  ["બધા આવી ગયા છે", "met", undefined],
  ["આપણે બધા અહીં છીએ", "met", undefined],
  ["તમે દેખાતા નથી", "cannot_find", undefined],
  ["મને તું દેખાતો નથી", "cannot_find", undefined],
  ["કોઈ દેખાતું નથી", "cannot_find", undefined],
  ["પ્રવેશદ્વાર મળતો નથી", "cannot_find", undefined],
  ["હું તને શોધી રહ્યો છું", "cannot_find", undefined],
  ["તું ક્યાં છે ?", "cannot_find", undefined],
  ["તમે ક્યાં છો ?", "cannot_find", undefined],
  ["ટેબલ મળી ગયું", "seated", undefined],
  ["આપણી પાસે ટેબલ છે", "seated", undefined],
  ["હું બેઠો છું", "seated", undefined],
  ["આપણે બહાર બેઠા છીએ", "seated", undefined],
  ["આપણે બેઠા છીએ", "seated", undefined],
  ["હું આવી ગયો છું", "arrived", undefined],
  ["આપણે આવી ગયા છીએ", "arrived", undefined],
  ["હું અહીં છું", "arrived", undefined],
  ["આપણે અહીં છીએ", "arrived", undefined],
  ["હું તારી રાહ જોઉં છું", "arrived", undefined],
  ["હું પ્રવેશદ્વાર સામે છું", "arrived", undefined],
  ["હું અંદર છું", "arrived", undefined],
  ["હું બહાર છું", "arrived", undefined],
  ["હું રસ્તામાં છું", "en_route", undefined],
  ["આપણે રસ્તામાં છીએ", "en_route", undefined],
  ["લગભગ આવી ગયો છું", "en_route", undefined],
  ["લગભગ ત્યાં છું", "en_route", undefined],
  ["લગભગ અહીં છું", "en_route", undefined],
  ["હું હમણાં જ નીકળ્યો છું", "en_route", undefined],
  ["હું ટેક્સીમાં છું", "en_route", undefined],
  ["મેં ટેક્સી લીધી છે", "en_route", undefined],
  ["હું જલ્દી આવીશ", "en_route", undefined],
  ["હું આવી રહ્યો છું", "en_route", undefined],
  ["હું રસ્તામાં છું, દસ મિનિટમાં", "en_route", 10],
  ["પાંચ મિનિટમાં", "en_route", 5],
  ["પચ્ચીસ મિનિટમાં", "en_route", 25],
  ["પંદર મિનિટમાં", "en_route", 15],
  ["ત્રીસ મિનિટમાં", "en_route", 30],
  ["અડધા કલાકમાં", "en_route", 30],
  ["એક કલાકમાં", "en_route", 60],
  ["એક મિનિટમાં", "en_route", 1],
  ["બે મિનિટમાં", "en_route", 2],
  ["૫ મિનિટમાં", "en_route", 5],
  ["૧૦ મિનિટમાં", "en_route", 10],
  ["હું અહીં છું, દસ મિનિટમાં", "en_route", 10],
  ["દસ મિનિટમાં, હું અહીં છું", "en_route", 10],
  ["હું આવી ગયો છું, હું તારી રાહ જોઉં છું", "arrived", undefined],
  ["આપણે બધા સાથે છીએ", "met", undefined],
  ["દસ મિનિટમાં પહોંચીશ", "en_route", 10],
  ["વીસ મિનિટમાં", "en_route", 20],
  ["પિસ્તાલીસ મિનિટમાં", "en_route", 45],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["હું અહીં નથી", undefined, undefined],
  ["આ જગ્યા બંધ નથી", undefined, undefined],
  ["આ જગ્યા બંધ છે ?", undefined, undefined],
  ["અહીં ભરેલું છે ?", undefined, undefined],
  ["તે કહે છે હું અહીં છું", undefined, undefined],
  ["કદાચ હું આવી ગયો છું", undefined, undefined],
  ["કદાચ હું જલ્દી આવીશ દસ મિનિટમાં", undefined, undefined],
  ["હું કાલે અહીં છું", undefined, undefined],
  ["કાલે, હું અહીં છું", undefined, undefined],
  ["કાલે, અહીં ભરેલું છે", undefined, undefined],
  ["હું ઘરે છું", undefined, undefined],
  ["ખુલ્લું છે", undefined, undefined],
  ["ટેબલ ખાલી છે", undefined, undefined],
  ["આપણે ક્યારે મળીશું ?", undefined, undefined],
  ["તે આવી ગયો છે", undefined, undefined],
  ["તેઓ આવી ગયા છે", undefined, undefined],
  ["આવતા અઠવાડિયે, હું અહીં છું", undefined, undefined]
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

test.each(["બધા અહીં છે", "બધા આવી ગયા છે", "આપણે બધા અહીં છીએ"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
