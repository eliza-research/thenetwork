import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Serbian Cyrillic arrival cues read as their English
// equivalents, one table per state in meetup-coord.ts,
// mirroring the Spanish/Portuguese tables; the Latin-script
// Serbian reader is a separate family. Cyrillic folds to
// Latin by transliteration inside the reader, since \b is
// ASCII-only. Denials, questions, another person's arrival,
// past/future days and conditions stay no update;
// almost-arrived reads en route, never arrived.
test.each([
  ["место је затворено", "venue_closed", undefined],
  ["кафић је затворен", "venue_closed", undefined],
  ["ресторан је затворен", "venue_closed", undefined],
  ["бар је затворен", "venue_closed", undefined],
  ["је затворено", "venue_closed", undefined],
  ["затворено данас", "venue_closed", undefined],
  ["још није отворено", "venue_closed", undefined],
  ["врата су закључана", "venue_closed", undefined],
  ["табла каже затворено", "venue_closed", undefined],
  ["овде је пуно", "venue_full", undefined],
  ["је пуно", "venue_full", undefined],
  ["нема слободних столова", "venue_full", undefined],
  ["сви столови су резервисани", "venue_full", undefined],
  ["дугачак ред", "venue_full", undefined],
  ["сат чекања", "venue_full", undefined],
  ["нашао сам те", "met", undefined],
  ["нашла сам те", "met", undefined],
  ["ја сам с тобом", "met", undefined],
  ["заједно смо", "met", undefined],
  ["седимо заједно", "met", undefined],
  ["сви су овде", "met", undefined],
  ["сви су стигли", "met", undefined],
  ["сви смо овде", "met", undefined],
  ["не могу да те нађем", "cannot_find", undefined],
  ["не видим те", "cannot_find", undefined],
  ["не видим никога", "cannot_find", undefined],
  ["не могу да нађем улаз", "cannot_find", undefined],
  ["тражим те", "cannot_find", undefined],
  ["где си ?", "cannot_find", undefined],
  ["где сте ?", "cannot_find", undefined],
  ["нашао сам сто", "seated", undefined],
  ["нашла сам сто", "seated", undefined],
  ["имамо сто", "seated", undefined],
  ["ја седим", "seated", undefined],
  ["ја седим напољу", "seated", undefined],
  ["седимо напољу", "seated", undefined],
  ["седимо", "seated", undefined],
  ["стигао сам", "arrived", undefined],
  ["стигла сам", "arrived", undefined],
  ["стигли смо", "arrived", undefined],
  ["ја сам овде", "arrived", undefined],
  ["ту сам", "arrived", undefined],
  ["ми смо овде", "arrived", undefined],
  ["чекам те", "arrived", undefined],
  ["ја сам испред улаза", "arrived", undefined],
  ["ја сам унутра", "arrived", undefined],
  ["ја сам напољу", "arrived", undefined],
  ["ја сам на путу", "en_route", undefined],
  ["на путу сам", "en_route", undefined],
  ["ми смо на путу", "en_route", undefined],
  ["скоро сам стигао", "en_route", undefined],
  ["скоро сам стигла", "en_route", undefined],
  ["скоро тамо", "en_route", undefined],
  ["управо сам кренуо", "en_route", undefined],
  ["управо сам кренула", "en_route", undefined],
  ["ја сам у таксију", "en_route", undefined],
  ["узео сам такси", "en_route", undefined],
  ["узела сам такси", "en_route", undefined],
  ["ускоро ћу бити тамо", "en_route", undefined],
  ["ја долазим", "en_route", undefined],
  ["ускоро ћу бити тамо за десет минута", "en_route", 10],
  ["за пет минута", "en_route", 5],
  ["још десет минута", "en_route", 10],
  ["за двадесет и пет минута", "en_route", 25],
  ["за дванаест минута", "en_route", 12],
  ["за тридесет минута", "en_route", 30],
  ["за пола сата", "en_route", 30],
  ["за сат", "en_route", 60],
  ["за један сат", "en_route", 60],
  ["за 5 минута", "en_route", 5],
  ["на путу сам, још десет минута", "en_route", 10],
  ["ја сам овде за десет минута", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["ја нисам овде", undefined, undefined],
  ["није затворено данас", undefined, undefined],
  ["место је затворено ?", undefined, undefined],
  ["овде је пуно ?", undefined, undefined],
  ["она каже ја сам овде", undefined, undefined],
  ["ако ја долазим", undefined, undefined],
  ["ако ускоро ћу бити тамо за десет минута", undefined, undefined],
  ["ја сам овде сутра", undefined, undefined],
  ["сутра, ја сам овде", undefined, undefined],
  ["овде је пуно јуче", undefined, undefined],
  ["ја сам код куће", undefined, undefined],
  ["отворено је", undefined, undefined],
  ["има слободних столова", undefined, undefined],
  ["када се виђамо ?", undefined, undefined],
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

test.each(["сви су овде", "сви су стигли", "сви смо овде"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
