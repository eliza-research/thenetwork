import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Lithuanian arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Denials, questions, another
// person's arrival, past/future days and conditions stay no
// update; almost-arrived reads en route, never arrived.
test.each([
  ["vieta uždaryta", "venue_closed", undefined],
  ["kavinė uždaryta", "venue_closed", undefined],
  ["restoranas uždarytas", "venue_closed", undefined],
  ["baras uždarytas", "venue_closed", undefined],
  ["uždaryta", "venue_closed", undefined],
  ["dar neatidaryta", "venue_closed", undefined],
  ["durys užrakintos", "venue_closed", undefined],
  ["uždaryta šiandien", "venue_closed", undefined],
  ["ženklas sako uždaryta", "venue_closed", undefined],
  ["čia pilna", "venue_full", undefined],
  ["pilna", "venue_full", undefined],
  ["nėra laisvų stalų", "venue_full", undefined],
  ["visi stalai rezervuoti", "venue_full", undefined],
  ["ilga eilė", "venue_full", undefined],
  ["reikia laukti valandą", "venue_full", undefined],
  ["radau tave", "met", undefined],
  ["esu su tavimi", "met", undefined],
  ["esame kartu", "met", undefined],
  ["sėdime kartu", "met", undefined],
  ["visi čia", "met", undefined],
  ["visi atvyko", "met", undefined],
  ["esame visi čia", "met", undefined],
  ["negaliu tavęs rasti", "cannot_find", undefined],
  ["nematau tavęs", "cannot_find", undefined],
  ["nematau nieko", "cannot_find", undefined],
  ["negaliu rasti įėjimo", "cannot_find", undefined],
  ["ieškau tavęs", "cannot_find", undefined],
  ["kur esi ?", "cannot_find", undefined],
  ["kur jūs ?", "cannot_find", undefined],
  ["radau stalą", "seated", undefined],
  ["turime stalą", "seated", undefined],
  ["sėdžiu", "seated", undefined],
  ["sėdžiu lauke", "seated", undefined],
  ["sėdime lauke", "seated", undefined],
  ["sėdime", "seated", undefined],
  ["atvykau", "arrived", undefined],
  ["atvykome", "arrived", undefined],
  ["esu čia", "arrived", undefined],
  ["esame čia", "arrived", undefined],
  ["laukiu tavęs", "arrived", undefined],
  ["esu prie įėjimo", "arrived", undefined],
  ["esu viduje", "arrived", undefined],
  ["esu lauke", "arrived", undefined],
  ["esu pakeliui", "en_route", undefined],
  ["esame pakeliui", "en_route", undefined],
  ["beveik atvykau", "en_route", undefined],
  ["beveik vietoje", "en_route", undefined],
  ["ką tik išėjau", "en_route", undefined],
  ["esu taksi", "en_route", undefined],
  ["paėmiau taksi", "en_route", undefined],
  ["būsiu ten greitai", "en_route", undefined],
  ["ateinu", "en_route", undefined],
  ["būsiu ten po dešimties minučių", "en_route", 10],
  ["po penkių minučių", "en_route", 5],
  ["dar dešimt minučių", "en_route", 10],
  ["po dvidešimt penkių minučių", "en_route", 25],
  ["po dvylikos minučių", "en_route", 12],
  ["po trisdešimties minučių", "en_route", 30],
  ["po pusvalandžio", "en_route", 30],
  ["dar pusvalandis", "en_route", 30],
  ["po valandos", "en_route", 60],
  ["po 5 minučių", "en_route", 5],
  ["būsime ten po dvidešimties minučių", "en_route", 20],
  ["esu pakeliui, dar dešimt minučių", "en_route", 10],
  ["esu čia po dešimties minučių", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["nesu čia", undefined, undefined],
  ["vieta ne uždaryta šiandien", undefined, undefined],
  ["vieta uždaryta ?", undefined, undefined],
  ["čia pilna ?", undefined, undefined],
  ["ji sako esu čia", undefined, undefined],
  ["jei esu čia", undefined, undefined],
  ["jei būsiu ten po dešimties minučių", undefined, undefined],
  ["esu čia rytoj", undefined, undefined],
  ["rytoj, esu čia", undefined, undefined],
  ["čia pilna vakar", undefined, undefined],
  ["esu namuose", undefined, undefined],
  ["vieta atidaryta", undefined, undefined],
  ["yra laisvų stalų", undefined, undefined],
  ["kada susitiksime ?", undefined, undefined],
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

test.each(["visi čia", "visi atvyko", "esame visi čia"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
