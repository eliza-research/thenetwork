import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Esperanto arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Denials, questions, another
// person's arrival, past/future days and conditions stay no
// update; almost-arrived reads en route, never arrived.
test.each([
  ["la loko estas fermita", "venue_closed", undefined],
  ["la kafejo estas fermita", "venue_closed", undefined],
  ["la restoracio estas fermita", "venue_closed", undefined],
  ["la trinkejo estas fermita", "venue_closed", undefined],
  ["estas fermita", "venue_closed", undefined],
  ["fermita hodiaŭ", "venue_closed", undefined],
  ["ankoraŭ ne malfermita", "venue_closed", undefined],
  ["la pordo estas ŝlosita", "venue_closed", undefined],
  ["la ŝildo diras fermita", "venue_closed", undefined],
  ["ĉi tie estas plene", "venue_full", undefined],
  ["estas plene", "venue_full", undefined],
  ["neniuj liberaj tabloj", "venue_full", undefined],
  ["ĉiuj tabloj estas rezervitaj", "venue_full", undefined],
  ["longa vico", "venue_full", undefined],
  ["horo da atendado", "venue_full", undefined],
  ["mi trovis vin", "met", undefined],
  ["mi estas kun vi", "met", undefined],
  ["ni estas kune", "met", undefined],
  ["ni sidas kune", "met", undefined],
  ["ĉiuj estas ĉi tie", "met", undefined],
  ["ĉiuj alvenis", "met", undefined],
  ["ni ĉiuj estas ĉi tie", "met", undefined],
  ["mi ne povas trovi vin", "cannot_find", undefined],
  ["mi ne vidas vin", "cannot_find", undefined],
  ["mi ne vidas iun", "cannot_find", undefined],
  ["mi ne povas trovi la enirejon", "cannot_find", undefined],
  ["mi serĉas vin", "cannot_find", undefined],
  ["kie vi estas ?", "cannot_find", undefined],
  ["mi trovis tablon", "seated", undefined],
  ["ni havas tablon", "seated", undefined],
  ["mi sidas", "seated", undefined],
  ["mi sidas ekstere", "seated", undefined],
  ["ni sidas ekstere", "seated", undefined],
  ["ni sidas", "seated", undefined],
  ["mi alvenis", "arrived", undefined],
  ["ni alvenis", "arrived", undefined],
  ["mi estas ĉi tie", "arrived", undefined],
  ["ni estas ĉi tie", "arrived", undefined],
  ["mi atendas vin", "arrived", undefined],
  ["mi estas ĉe la enirejo", "arrived", undefined],
  ["mi estas interne", "arrived", undefined],
  ["mi estas ekstere", "arrived", undefined],
  ["mi estas survoje", "en_route", undefined],
  ["ni estas survoje", "en_route", undefined],
  ["mi preskaŭ alvenis", "en_route", undefined],
  ["preskaŭ tie", "en_route", undefined],
  ["mi ĵus foriris", "en_route", undefined],
  ["mi estas en taksio", "en_route", undefined],
  ["mi prenis taksion", "en_route", undefined],
  ["mi estos tie baldaŭ", "en_route", undefined],
  ["mi venas", "en_route", undefined],
  ["mi estos tie baldaŭ post dek minutoj", "en_route", 10],
  ["post kvin minutoj", "en_route", 5],
  ["dek minutoj pli", "en_route", 10],
  ["post dudek kvin minutoj", "en_route", 25],
  ["post dek du minutoj", "en_route", 12],
  ["post tridek minutoj", "en_route", 30],
  ["post duonhoro", "en_route", 30],
  ["post unu horo", "en_route", 60],
  ["post 5 minutoj", "en_route", 5],
  ["mi estas survoje, dek minutoj pli", "en_route", 10],
  ["mi estas ĉi tie post dek minutoj", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["mi ne estas ĉi tie", undefined, undefined],
  ["la loko ne estas fermita hodiaŭ", undefined, undefined],
  ["la loko estas fermita ?", undefined, undefined],
  ["ĉi tie estas plene ?", undefined, undefined],
  ["li diras mi estas ĉi tie", undefined, undefined],
  ["se mi venas", undefined, undefined],
  ["se mi estos tie baldaŭ post dek minutoj", undefined, undefined],
  ["mi estas ĉi tie morgaŭ", undefined, undefined],
  ["morgaŭ, mi estas ĉi tie", undefined, undefined],
  ["ĉi tie estas plene hieraŭ", undefined, undefined],
  ["mi estas hejme", undefined, undefined],
  ["estas malfermita", undefined, undefined],
  ["estas liberaj tabloj", undefined, undefined],
  ["kiam ni renkontiĝos ?", undefined, undefined],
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

test.each(["ĉiuj estas ĉi tie", "ĉiuj alvenis", "ni ĉiuj estas ĉi tie"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
