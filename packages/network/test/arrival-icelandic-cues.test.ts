import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Icelandic arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Denials, questions, another
// person's arrival, past/future days and conditions stay no
// update; almost-arrived reads en route, never arrived.
test.each([
  ["staðurinn er lokaður", "venue_closed", undefined],
  ["kaffihúsið er lokað", "venue_closed", undefined],
  ["veitingastaðurinn er lokaður", "venue_closed", undefined],
  ["barinn er lokaður", "venue_closed", undefined],
  ["er lokað", "venue_closed", undefined],
  ["lokað í dag", "venue_closed", undefined],
  ["ekki opið enn", "venue_closed", undefined],
  ["hurðin er læst", "venue_closed", undefined],
  ["skiltið segir lokað", "venue_closed", undefined],
  ["hér er fullt", "venue_full", undefined],
  ["er fullt", "venue_full", undefined],
  ["engin laus borð", "venue_full", undefined],
  ["öll borðin eru frátekin", "venue_full", undefined],
  ["löng biðröð", "venue_full", undefined],
  ["klukkutíma bið", "venue_full", undefined],
  ["ég fann þig", "met", undefined],
  ["ég er með þér", "met", undefined],
  ["við erum saman", "met", undefined],
  ["sitjum saman", "met", undefined],
  ["allir eru hér", "met", undefined],
  ["allir eru komnir", "met", undefined],
  ["við erum öll hér", "met", undefined],
  ["ég finn þig ekki", "cannot_find", undefined],
  ["ég sé þig ekki", "cannot_find", undefined],
  ["ég sé engan", "cannot_find", undefined],
  ["ég finn ekki innganginn", "cannot_find", undefined],
  ["ég er að leita að þér", "cannot_find", undefined],
  ["hvar ertu ?", "cannot_find", undefined],
  ["hvar eruð þið ?", "cannot_find", undefined],
  ["ég fann borð", "seated", undefined],
  ["við höfum borð", "seated", undefined],
  ["ég sit", "seated", undefined],
  ["ég sit úti", "seated", undefined],
  ["sitjum úti", "seated", undefined],
  ["sitjum", "seated", undefined],
  ["ég er kominn", "arrived", undefined],
  ["ég er komin", "arrived", undefined],
  ["við erum komin", "arrived", undefined],
  ["ég er hér", "arrived", undefined],
  ["við erum hér", "arrived", undefined],
  ["ég bíð eftir þér", "arrived", undefined],
  ["ég er við innganginn", "arrived", undefined],
  ["ég er inni", "arrived", undefined],
  ["ég er úti", "arrived", undefined],
  ["ég er á leiðinni", "en_route", undefined],
  ["við erum á leiðinni", "en_route", undefined],
  ["ég er næstum kominn", "en_route", undefined],
  ["ég er næstum komin", "en_route", undefined],
  ["næstum þarna", "en_route", undefined],
  ["ég var að leggja af stað", "en_route", undefined],
  ["ég er í leigubíl", "en_route", undefined],
  ["ég tók leigubíl", "en_route", undefined],
  ["ég verð þarna bráðum", "en_route", undefined],
  ["ég er að koma", "en_route", undefined],
  ["ég verð þarna bráðum eftir tíu mínútur", "en_route", 10],
  ["eftir fimm mínútur", "en_route", 5],
  ["tíu mínútur í viðbót", "en_route", 10],
  ["eftir tuttugu og fimm mínútur", "en_route", 25],
  ["eftir tólf mínútur", "en_route", 12],
  ["eftir þrjátíu mínútur", "en_route", 30],
  ["eftir hálftíma", "en_route", 30],
  ["eftir klukkutíma", "en_route", 60],
  ["eftir eina klukkustund", "en_route", 60],
  ["eftir 5 mínútur", "en_route", 5],
  ["ég er á leiðinni, tíu mínútur í viðbót", "en_route", 10],
  ["ég er hér eftir tíu mínútur", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["ég er ekki hér", undefined, undefined],
  ["ekki lokað í dag", undefined, undefined],
  ["staðurinn er lokaður ?", undefined, undefined],
  ["hér er fullt ?", undefined, undefined],
  ["hún segir ég er hér", undefined, undefined],
  ["ef ég er að koma", undefined, undefined],
  ["ef ég verð þarna bráðum eftir tíu mínútur", undefined, undefined],
  ["ég er hér á morgun", undefined, undefined],
  ["á morgun, ég er hér", undefined, undefined],
  ["hér er fullt í gær", undefined, undefined],
  ["ég er heima", undefined, undefined],
  ["opnað er", undefined, undefined],
  ["það eru laus borð", undefined, undefined],
  ["hvenær hittumst við ?", undefined, undefined],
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

test.each(["allir eru hér", "allir eru komnir", "við erum öll hér"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
