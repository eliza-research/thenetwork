import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Albanian arrival cues read as their English equivalents, one
// table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Denials, questions, another
// person's arrival, past/future days and conditions stay no
// update; almost-arrived reads en route, never arrived.
test.each([
  ["vendi është mbyllur", "venue_closed", undefined],
  ["kafeneja është mbyllur", "venue_closed", undefined],
  ["restoranti është mbyllur", "venue_closed", undefined],
  ["bari është mbyllur", "venue_closed", undefined],
  ["është mbyllur", "venue_closed", undefined],
  ["mbyllur sot", "venue_closed", undefined],
  ["nuk është hapur ende", "venue_closed", undefined],
  ["dera është e kyçur", "venue_closed", undefined],
  ["tabela thotë mbyllur", "venue_closed", undefined],
  ["është plot", "venue_full", undefined],
  ["nuk ka tavolina të lira", "venue_full", undefined],
  ["të gjitha tavolinat janë të rezervuara", "venue_full", undefined],
  ["radhë e gjatë", "venue_full", undefined],
  ["duhet të presim një orë", "venue_full", undefined],
  ["të gjeta", "met", undefined],
  ["jam me ty", "met", undefined],
  ["jemi bashkë", "met", undefined],
  ["ulur bashkë", "met", undefined],
  ["të gjithë janë këtu", "met", undefined],
  ["të gjithë kanë arritur", "met", undefined],
  ["jemi të gjithë këtu", "met", undefined],
  ["nuk mund të të gjej", "cannot_find", undefined],
  ["nuk të shoh", "cannot_find", undefined],
  ["nuk shoh askënd", "cannot_find", undefined],
  ["nuk mund të gjej hyrjen", "cannot_find", undefined],
  ["po të kërkoj", "cannot_find", undefined],
  ["ku je ?", "cannot_find", undefined],
  ["ku jeni ?", "cannot_find", undefined],
  ["gjeta tavolinë", "seated", undefined],
  ["gjeta një tavolinë", "seated", undefined],
  ["kemi tavolinë", "seated", undefined],
  ["jam ulur", "seated", undefined],
  ["jam ulur jashtë", "seated", undefined],
  ["jemi ulur jashtë", "seated", undefined],
  ["jemi ulur", "seated", undefined],
  ["arrita", "arrived", undefined],
  ["arritëm", "arrived", undefined],
  ["jam këtu", "arrived", undefined],
  ["jemi këtu", "arrived", undefined],
  ["po të pres", "arrived", undefined],
  ["jam te hyrja", "arrived", undefined],
  ["jam brenda", "arrived", undefined],
  ["jam jashtë", "arrived", undefined],
  ["jam në rrugë", "en_route", undefined],
  ["jemi në rrugë", "en_route", undefined],
  ["pothuajse arrita", "en_route", undefined],
  ["pothuajse aty", "en_route", undefined],
  ["sapo u nisa", "en_route", undefined],
  ["jam në taksi", "en_route", undefined],
  ["mora taksi", "en_route", undefined],
  ["do të jem aty shpejt", "en_route", undefined],
  ["po vij", "en_route", undefined],
  ["do të jem aty për dhjetë minuta", "en_route", 10],
  ["për pesë minuta", "en_route", 5],
  ["dhjetë minuta të tjera", "en_route", 10],
  ["për njëzet e pesë minuta", "en_route", 25],
  ["për dymbëdhjetë minuta", "en_route", 12],
  ["për tridhjetë minuta", "en_route", 30],
  ["për gjysmë ore", "en_route", 30],
  ["gjysmë ore tjetër", "en_route", 30],
  ["për një orë", "en_route", 60],
  ["për 5 minuta", "en_route", 5],
  ["jemi aty për njëzet minuta", "en_route", 20],
  ["jam në rrugë, dhjetë minuta të tjera", "en_route", 10],
  ["jam këtu për dhjetë minuta", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["nuk jam këtu", undefined, undefined],
  ["vendi nuk është mbyllur sot", undefined, undefined],
  ["vendi është mbyllur ?", undefined, undefined],
  ["është plot ?", undefined, undefined],
  ["ajo thotë jam këtu", undefined, undefined],
  ["nëse jam këtu", undefined, undefined],
  ["nëse do të jem aty për dhjetë minuta", undefined, undefined],
  ["jam këtu nesër", undefined, undefined],
  ["nesër, jam këtu", undefined, undefined],
  ["është plot dje", undefined, undefined],
  ["jam në shtëpi", undefined, undefined],
  ["është hapur", undefined, undefined],
  ["ka tavolina të lira", undefined, undefined],
  ["kur do të takohemi ?", undefined, undefined],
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

test.each(["të gjithë janë këtu", "të gjithë kanë arritur", "jemi të gjithë këtu"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
