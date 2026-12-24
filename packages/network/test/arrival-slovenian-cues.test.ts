import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Slovenian arrival cues read as their English equivalents, one
// table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Denials, questions, another
// person's arrival, past/future days and conditions stay no
// update; almost-arrived reads en route, never arrived.
test.each([
  ["kraj je zaprt", "venue_closed", undefined],
  ["kavarna je zaprta", "venue_closed", undefined],
  ["restavracija je zaprta", "venue_closed", undefined],
  ["bar je zaprt", "venue_closed", undefined],
  ["je zaprt", "venue_closed", undefined],
  ["zaprto danes", "venue_closed", undefined],
  ["še ni odprto", "venue_closed", undefined],
  ["vrata so zaklenjena", "venue_closed", undefined],
  ["napis pravi zaprto", "venue_closed", undefined],
  ["tukaj je polno", "venue_full", undefined],
  ["je polno", "venue_full", undefined],
  ["ni prostih miz", "venue_full", undefined],
  ["vse mize so rezervirane", "venue_full", undefined],
  ["dolga vrsta", "venue_full", undefined],
  ["treba je čakati eno uro", "venue_full", undefined],
  ["našel sem te", "met", undefined],
  ["našla sem te", "met", undefined],
  ["sem s tabo", "met", undefined],
  ["smo skupaj", "met", undefined],
  ["sedimo skupaj", "met", undefined],
  ["vsi so tukaj", "met", undefined],
  ["vsi so prispeli", "met", undefined],
  ["smo vsi tukaj", "met", undefined],
  ["ne morem te najti", "cannot_find", undefined],
  ["ne vidim te", "cannot_find", undefined],
  ["ne vidim nikogar", "cannot_find", undefined],
  ["ne najdem vhoda", "cannot_find", undefined],
  ["iščem te", "cannot_find", undefined],
  ["kje si ?", "cannot_find", undefined],
  ["kje ste ?", "cannot_find", undefined],
  ["našel sem mizo", "seated", undefined],
  ["našla sem mizo", "seated", undefined],
  ["imamo mizo", "seated", undefined],
  ["sedim", "seated", undefined],
  ["sedim zunaj", "seated", undefined],
  ["sedimo zunaj", "seated", undefined],
  ["sedimo", "seated", undefined],
  ["prispel sem", "arrived", undefined],
  ["prispela sem", "arrived", undefined],
  ["prispeli smo", "arrived", undefined],
  ["sem tukaj", "arrived", undefined],
  ["smo tukaj", "arrived", undefined],
  ["čakam te", "arrived", undefined],
  ["sem pri vhodu", "arrived", undefined],
  ["sem notri", "arrived", undefined],
  ["sem zunaj", "arrived", undefined],
  ["sem na poti", "en_route", undefined],
  ["smo na poti", "en_route", undefined],
  ["skoraj sem prispel", "en_route", undefined],
  ["skoraj sem prispela", "en_route", undefined],
  ["skoraj tam", "en_route", undefined],
  ["pravkar sem odšel", "en_route", undefined],
  ["pravkar sem odšla", "en_route", undefined],
  ["sem v taksiju", "en_route", undefined],
  ["vzel sem taksi", "en_route", undefined],
  ["kmalu bom tam", "en_route", undefined],
  ["prihajam", "en_route", undefined],
  ["kmalu bom tam čez deset minut", "en_route", 10],
  ["čez pet minut", "en_route", 5],
  ["še deset minut", "en_route", 10],
  ["čez petindvajset minut", "en_route", 25],
  ["čez dvanajst minut", "en_route", 12],
  ["čez trideset minut", "en_route", 30],
  ["čez pol ure", "en_route", 30],
  ["še pol ure", "en_route", 30],
  ["čez eno uro", "en_route", 60],
  ["čez 5 minut", "en_route", 5],
  ["smo tam čez dvajset minut", "en_route", 20],
  ["sem na poti, še deset minut", "en_route", 10],
  ["sem tukaj čez deset minut", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["nisem tukaj", undefined, undefined],
  ["kraj ni zaprt danes", undefined, undefined],
  ["kraj je zaprt ?", undefined, undefined],
  ["tukaj je polno ?", undefined, undefined],
  ["ona pravi sem tukaj", undefined, undefined],
  ["če sem tukaj", undefined, undefined],
  ["če kmalu bom tam čez deset minut", undefined, undefined],
  ["sem tukaj jutri", undefined, undefined],
  ["jutri, sem tukaj", undefined, undefined],
  ["je polno včeraj", undefined, undefined],
  ["sem doma", undefined, undefined],
  ["je odprto", undefined, undefined],
  ["so proste mize", undefined, undefined],
  ["kdaj se dobimo ?", undefined, undefined],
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

test.each(["vsi so tukaj", "vsi so prispeli", "smo vsi tukaj"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
