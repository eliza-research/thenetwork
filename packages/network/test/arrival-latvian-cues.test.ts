import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Latvian arrival cues read as their English equivalents, one
// table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Denials, questions, another
// person's arrival, past/future days and conditions stay no
// update; almost-arrived reads en route, never arrived.
test.each([
  ["vieta ir slēgta", "venue_closed", undefined],
  ["kafejnīca ir slēgta", "venue_closed", undefined],
  ["restorāns ir slēgts", "venue_closed", undefined],
  ["bārs ir slēgts", "venue_closed", undefined],
  ["ir slēgts", "venue_closed", undefined],
  ["slēgts šodien", "venue_closed", undefined],
  ["vēl nav atvērts", "venue_closed", undefined],
  ["durvis ir aizslēgtas", "venue_closed", undefined],
  ["zīme saka slēgts", "venue_closed", undefined],
  ["šeit ir pilns", "venue_full", undefined],
  ["ir pilns", "venue_full", undefined],
  ["nav brīvu galdu", "venue_full", undefined],
  ["visi galdi ir rezervēti", "venue_full", undefined],
  ["gara rinda", "venue_full", undefined],
  ["jāgaida stunda", "venue_full", undefined],
  ["atradu tevi", "met", undefined],
  ["esmu ar tevi", "met", undefined],
  ["esam kopā", "met", undefined],
  ["sēžam kopā", "met", undefined],
  ["visi ir šeit", "met", undefined],
  ["visi ir ieradušies", "met", undefined],
  ["esam visi šeit", "met", undefined],
  ["nevaru tevi atrast", "cannot_find", undefined],
  ["neredzu tevi", "cannot_find", undefined],
  ["neredzu nevienu", "cannot_find", undefined],
  ["nevaru atrast ieeju", "cannot_find", undefined],
  ["meklēju tevi", "cannot_find", undefined],
  ["kur tu esi ?", "cannot_find", undefined],
  ["kur jūs esat ?", "cannot_find", undefined],
  ["atradu galdu", "seated", undefined],
  ["mums ir galds", "seated", undefined],
  ["sēžu", "seated", undefined],
  ["sēžu ārā", "seated", undefined],
  ["sēžam ārā", "seated", undefined],
  ["sēžam", "seated", undefined],
  ["ierados", "arrived", undefined],
  ["ieradāmies", "arrived", undefined],
  ["esmu šeit", "arrived", undefined],
  ["esam šeit", "arrived", undefined],
  ["gaidu tevi", "arrived", undefined],
  ["esmu pie ieejas", "arrived", undefined],
  ["esmu iekšā", "arrived", undefined],
  ["esmu ārā", "arrived", undefined],
  ["esmu ceļā", "en_route", undefined],
  ["esam ceļā", "en_route", undefined],
  ["gandrīz ierados", "en_route", undefined],
  ["gandrīz klāt", "en_route", undefined],
  ["tikko izgāju", "en_route", undefined],
  ["esmu taksī", "en_route", undefined],
  ["paņēmu taksi", "en_route", undefined],
  ["drīz būšu tur", "en_route", undefined],
  ["nāku", "en_route", undefined],
  ["drīz būšu tur pēc desmit minūtēm", "en_route", 10],
  ["pēc piecām minūtēm", "en_route", 5],
  ["vēl desmit minūtes", "en_route", 10],
  ["pēc divdesmit piecām minūtēm", "en_route", 25],
  ["pēc divpadsmit minūtēm", "en_route", 12],
  ["pēc trīsdesmit minūtēm", "en_route", 30],
  ["pēc pusstundas", "en_route", 30],
  ["vēl pusstunda", "en_route", 30],
  ["pēc stundas", "en_route", 60],
  ["pēc 5 minūtēm", "en_route", 5],
  ["esam tur pēc divdesmit minūtēm", "en_route", 20],
  ["esmu ceļā, vēl desmit minūtes", "en_route", 10],
  ["esmu šeit pēc desmit minūtēm", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["neesmu šeit", undefined, undefined],
  ["vieta nav slēgta šodien", undefined, undefined],
  ["vieta ir slēgta ?", undefined, undefined],
  ["šeit ir pilns ?", undefined, undefined],
  ["viņa saka esmu šeit", undefined, undefined],
  ["ja esmu šeit", undefined, undefined],
  ["ja drīz būšu tur pēc desmit minūtēm", undefined, undefined],
  ["esmu šeit rīt", undefined, undefined],
  ["rīt, esmu šeit", undefined, undefined],
  ["ir pilns vakar", undefined, undefined],
  ["esmu mājās", undefined, undefined],
  ["ir atvērts", undefined, undefined],
  ["ir brīvi galdi", undefined, undefined],
  ["kad tiksimies ?", undefined, undefined],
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

test.each(["visi ir šeit", "visi ir ieradušies", "esam visi šeit"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
