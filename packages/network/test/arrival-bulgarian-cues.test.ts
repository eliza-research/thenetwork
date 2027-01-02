import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Bulgarian arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Cyrillic folds to Latin by
// transliteration inside the reader, since \b is ASCII-only.
// Denials, questions, another person's arrival, past/future
// days and conditions stay no update; almost-arrived reads
// en route, never arrived.
test.each([
  ["мястото е затворено", "venue_closed", undefined],
  ["кафенето е затворено", "venue_closed", undefined],
  ["ресторантът е затворен", "venue_closed", undefined],
  ["барът е затворен", "venue_closed", undefined],
  ["е затворено", "venue_closed", undefined],
  ["затворено днес", "venue_closed", undefined],
  ["все още не е отворено", "venue_closed", undefined],
  ["вратата е заключена", "venue_closed", undefined],
  ["табелата казва затворено", "venue_closed", undefined],
  ["тук е пълно", "venue_full", undefined],
  ["е пълно", "venue_full", undefined],
  ["няма свободни маси", "venue_full", undefined],
  ["всички маси са резервирани", "venue_full", undefined],
  ["дълга опашка", "venue_full", undefined],
  ["час чакане", "venue_full", undefined],
  ["намерих те", "met", undefined],
  ["аз съм с теб", "met", undefined],
  ["заедно сме", "met", undefined],
  ["седим заедно", "met", undefined],
  ["всички са тук", "met", undefined],
  ["всички пристигнаха", "met", undefined],
  ["всички сме тук", "met", undefined],
  ["не мога да те намеря", "cannot_find", undefined],
  ["не те виждам", "cannot_find", undefined],
  ["не виждам никого", "cannot_find", undefined],
  ["не мога да намеря входа", "cannot_find", undefined],
  ["търся те", "cannot_find", undefined],
  ["къде си ?", "cannot_find", undefined],
  ["къде сте ?", "cannot_find", undefined],
  ["намерих маса", "seated", undefined],
  ["имаме маса", "seated", undefined],
  ["аз седя", "seated", undefined],
  ["аз седя навън", "seated", undefined],
  ["седим навън", "seated", undefined],
  ["седим", "seated", undefined],
  ["аз пристигнах", "arrived", undefined],
  ["ние пристигнахме", "arrived", undefined],
  ["аз съм тук", "arrived", undefined],
  ["ние сме тук", "arrived", undefined],
  ["аз те чакам", "arrived", undefined],
  ["аз съм при входа", "arrived", undefined],
  ["аз съм вътре", "arrived", undefined],
  ["аз съм навън", "arrived", undefined],
  ["аз съм на път", "en_route", undefined],
  ["на път съм", "en_route", undefined],
  ["ние сме на път", "en_route", undefined],
  ["аз почти пристигнах", "en_route", undefined],
  ["почти там", "en_route", undefined],
  ["тъкмо тръгнах", "en_route", undefined],
  ["аз съм в такси", "en_route", undefined],
  ["взех такси", "en_route", undefined],
  ["ще бъда там скоро", "en_route", undefined],
  ["аз идвам", "en_route", undefined],
  ["ще бъда там скоро след десет минути", "en_route", 10],
  ["след пет минути", "en_route", 5],
  ["десет минути още", "en_route", 10],
  ["след двадесет и пет минути", "en_route", 25],
  ["след дванадесет минути", "en_route", 12],
  ["след тридесет минути", "en_route", 30],
  ["след половин час", "en_route", 30],
  ["след час", "en_route", 60],
  ["след един час", "en_route", 60],
  ["след 5 минути", "en_route", 5],
  ["аз съм на път, десет минути още", "en_route", 10],
  ["аз съм тук след десет минути", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["аз не съм тук", undefined, undefined],
  ["не е затворено днес", undefined, undefined],
  ["мястото е затворено ?", undefined, undefined],
  ["тук е пълно ?", undefined, undefined],
  ["тя казва аз съм тук", undefined, undefined],
  ["ако аз идвам", undefined, undefined],
  ["ако ще бъда там скоро след десет минути", undefined, undefined],
  ["аз съм тук утре", undefined, undefined],
  ["утре, аз съм тук", undefined, undefined],
  ["тук е пълно вчера", undefined, undefined],
  ["аз съм вкъщи", undefined, undefined],
  ["отворено е", undefined, undefined],
  ["има свободни маси", undefined, undefined],
  ["кога се срещаме ?", undefined, undefined],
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

test.each(["всички са тук", "всички пристигнаха", "всички сме тук"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
