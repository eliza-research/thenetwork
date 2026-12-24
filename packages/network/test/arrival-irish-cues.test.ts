import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Irish arrival cues read as their English equivalents, one
// table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Denials, questions, another
// person's arrival, past/future days and conditions stay no
// update; almost-arrived reads en route, never arrived.
test.each([
  ["tá an áit dúnta", "venue_closed", undefined],
  ["tá an caifé dúnta", "venue_closed", undefined],
  ["tá an bialann dúnta", "venue_closed", undefined],
  ["tá an teach tábhairne dúnta", "venue_closed", undefined],
  ["tá sé dúnta", "venue_closed", undefined],
  ["níl sé oscailte fós", "venue_closed", undefined],
  ["tá an doras faoi ghlas", "venue_closed", undefined],
  ["dúnta inniu", "venue_closed", undefined],
  ["deir an comhartha dúnta", "venue_closed", undefined],
  ["tá sé lán go béal", "venue_full", undefined],
  ["tá sé lán", "venue_full", undefined],
  ["níl aon bhord saor", "venue_full", undefined],
  ["tá gach bord curtha in áirithe", "venue_full", undefined],
  ["scuaine fhada", "venue_full", undefined],
  ["caithfimid fanacht uair an chloig", "venue_full", undefined],
  ["fuair mé tú", "met", undefined],
  ["táim leat", "met", undefined],
  ["táimid le chéile", "met", undefined],
  ["ina suí le chéile", "met", undefined],
  ["tá gach duine anseo", "met", undefined],
  ["tá gach duine tagtha", "met", undefined],
  ["táimid go léir anseo", "met", undefined],
  ["ní féidir liom tú a fháil", "cannot_find", undefined],
  ["ní fheicim thú", "cannot_find", undefined],
  ["ní fheicim aon duine", "cannot_find", undefined],
  ["ní féidir liom an bealach isteach a fháil", "cannot_find", undefined],
  ["táim do do lorg", "cannot_find", undefined],
  ["cá bhfuil tú ?", "cannot_find", undefined],
  ["cá bhfuil sibh ?", "cannot_find", undefined],
  ["fuair mé bord", "seated", undefined],
  ["tá bord againn", "seated", undefined],
  ["táim i mo shuí", "seated", undefined],
  ["táim i mo shuí amuigh", "seated", undefined],
  ["táimid inár suí amuigh", "seated", undefined],
  ["táimid inár suí", "seated", undefined],
  ["shroich mé", "arrived", undefined],
  ["shroicheamar", "arrived", undefined],
  ["táim anseo", "arrived", undefined],
  ["táimid anseo", "arrived", undefined],
  ["táim ag fanacht leat", "arrived", undefined],
  ["táim ag an mbealach isteach", "arrived", undefined],
  ["táim istigh", "arrived", undefined],
  ["táim amuigh", "arrived", undefined],
  ["táim ar an mbealach", "en_route", undefined],
  ["táimid ar an mbealach", "en_route", undefined],
  ["beagnach ann", "en_route", undefined],
  ["beagnach tagtha", "en_route", undefined],
  ["táim díreach tar éis imeacht", "en_route", undefined],
  ["táim sa tacsaí", "en_route", undefined],
  ["fuair mé tacsaí", "en_route", undefined],
  ["beidh mé ann go luath", "en_route", undefined],
  ["táim ag teacht", "en_route", undefined],
  ["beidh mé ann i gceann deich nóiméad", "en_route", 10],
  ["i gceann cúig nóiméad", "en_route", 5],
  ["deich nóiméad eile", "en_route", 10],
  ["i gceann cúig is fiche nóiméad", "en_route", 25],
  ["i gceann dhá dhéag nóiméad", "en_route", 12],
  ["i gceann tríocha nóiméad", "en_route", 30],
  ["i gceann leathuair", "en_route", 30],
  ["leathuair eile", "en_route", 30],
  ["i gceann uair an chloig", "en_route", 60],
  ["i gceann 5 nóiméad", "en_route", 5],
  ["beidh muid ann i gceann fiche nóiméad", "en_route", 20],
  ["táim ar an mbealach, deich nóiméad eile", "en_route", 10],
  ["táim anseo i gceann deich nóiméad", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["nílim anseo", undefined, undefined],
  ["níl an áit dúnta inniu", undefined, undefined],
  ["tá an áit dúnta ?", undefined, undefined],
  ["tá sé lán ?", undefined, undefined],
  ["deir sí táim anseo", undefined, undefined],
  ["má táim anseo", undefined, undefined],
  ["má beidh mé ann i gceann deich nóiméad", undefined, undefined],
  ["táim anseo amárach", undefined, undefined],
  ["amárach, táim anseo", undefined, undefined],
  ["tá sé lán inné", undefined, undefined],
  ["táim sa bhaile", undefined, undefined],
  ["tá sé oscailte", undefined, undefined],
  ["tá boird shaora ann", undefined, undefined],
  ["cathain a bhuailfimid le chéile ?", undefined, undefined],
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

test.each(["tá gach duine anseo", "tá gach duine tagtha", "táimid go léir anseo"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
