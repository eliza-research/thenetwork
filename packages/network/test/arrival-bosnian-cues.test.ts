import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Bosnian arrival cues read as their English equivalents, one
// table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Denials, questions, another
// person's arrival, past/future days and conditions stay no
// update; almost-arrived reads en route, never arrived.
test.each([
  ["mjesto je zatvoreno", "venue_closed", undefined],
  ["kafić je zatvoren", "venue_closed", undefined],
  ["restoran je zatvoren", "venue_closed", undefined],
  ["bar je zatvoren", "venue_closed", undefined],
  ["je zatvoreno", "venue_closed", undefined],
  ["zatvoreno danas", "venue_closed", undefined],
  ["još nije otvoreno", "venue_closed", undefined],
  ["vrata su zaključana", "venue_closed", undefined],
  ["natpis kaže zatvoreno", "venue_closed", undefined],
  ["ovdje je puno", "venue_full", undefined],
  ["je puno", "venue_full", undefined],
  ["nema slobodnih stolova", "venue_full", undefined],
  ["svi stolovi su rezervisani", "venue_full", undefined],
  ["dugačak red", "venue_full", undefined],
  ["čeka se sat vremena", "venue_full", undefined],
  ["našao sam te", "met", undefined],
  ["našla sam te", "met", undefined],
  ["s tobom sam", "met", undefined],
  ["zajedno smo", "met", undefined],
  ["sjedimo zajedno", "met", undefined],
  ["svi su ovdje", "met", undefined],
  ["svi su stigli", "met", undefined],
  ["svi smo ovdje", "met", undefined],
  ["ne mogu te naći", "cannot_find", undefined],
  ["ne vidim te", "cannot_find", undefined],
  ["ne vidim nikoga", "cannot_find", undefined],
  ["ne mogu naći ulaz", "cannot_find", undefined],
  ["tražim te", "cannot_find", undefined],
  ["gdje si ?", "cannot_find", undefined],
  ["gdje ste ?", "cannot_find", undefined],
  ["našao sam sto", "seated", undefined],
  ["našla sam sto", "seated", undefined],
  ["imamo sto", "seated", undefined],
  ["sjedim", "seated", undefined],
  ["sjedim napolju", "seated", undefined],
  ["sjedimo napolju", "seated", undefined],
  ["sjedimo", "seated", undefined],
  ["stigao sam", "arrived", undefined],
  ["stigla sam", "arrived", undefined],
  ["stigli smo", "arrived", undefined],
  ["ovdje sam", "arrived", undefined],
  ["ovdje smo", "arrived", undefined],
  ["čekam te", "arrived", undefined],
  ["na ulazu sam", "arrived", undefined],
  ["unutra sam", "arrived", undefined],
  ["napolju sam", "arrived", undefined],
  ["na putu sam", "en_route", undefined],
  ["na putu smo", "en_route", undefined],
  ["skoro sam stigao", "en_route", undefined],
  ["skoro sam stigla", "en_route", undefined],
  ["skoro tamo", "en_route", undefined],
  ["upravo sam krenuo", "en_route", undefined],
  ["upravo sam krenula", "en_route", undefined],
  ["u taksiju sam", "en_route", undefined],
  ["uzeo sam taksi", "en_route", undefined],
  ["uskoro ću biti tamo", "en_route", undefined],
  ["dolazim", "en_route", undefined],
  ["stižem", "en_route", undefined],
  ["uskoro ću biti tamo za deset minuta", "en_route", 10],
  ["za pet minuta", "en_route", 5],
  ["još deset minuta", "en_route", 10],
  ["za dvadeset pet minuta", "en_route", 25],
  ["za dvanaest minuta", "en_route", 12],
  ["za trideset minuta", "en_route", 30],
  ["za pola sata", "en_route", 30],
  ["još pola sata", "en_route", 30],
  ["za sat vremena", "en_route", 60],
  ["za jedan sat", "en_route", 60],
  ["za 5 minuta", "en_route", 5],
  ["na putu sam, još deset minuta", "en_route", 10],
  ["ovdje sam za deset minuta", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["nisam ovdje", undefined, undefined],
  ["mjesto nije zatvoreno danas", undefined, undefined],
  ["mjesto je zatvoreno ?", undefined, undefined],
  ["ovdje je puno ?", undefined, undefined],
  ["ona kaže ovdje sam", undefined, undefined],
  ["ako dolazim", undefined, undefined],
  ["ako uskoro ću biti tamo za deset minuta", undefined, undefined],
  ["ovdje sam sutra", undefined, undefined],
  ["sutra, ovdje sam", undefined, undefined],
  ["ovdje je puno jučer", undefined, undefined],
  ["kod kuće sam", undefined, undefined],
  ["otvoreno je", undefined, undefined],
  ["ima slobodnih stolova", undefined, undefined],
  ["kad se vidimo ?", undefined, undefined],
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

test.each(["svi su ovdje", "svi su stigli", "svi smo ovdje"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
