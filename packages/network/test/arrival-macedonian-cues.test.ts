import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Macedonian arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Cyrillic folds to Latin by
// transliteration inside the reader, since \b is ASCII-only.
// Denials, questions, another person's arrival, past/future
// days and conditions stay no update; almost-arrived reads
// en route, never arrived.
test.each([
  ["местото е затворено", "venue_closed", undefined],
  ["кафулето е затворено", "venue_closed", undefined],
  ["ресторанот е затворен", "venue_closed", undefined],
  ["барот е затворен", "venue_closed", undefined],
  ["е затворено", "venue_closed", undefined],
  ["затворено денес", "venue_closed", undefined],
  ["сѐ уште не е отворено", "venue_closed", undefined],
  ["вратата е заклучена", "venue_closed", undefined],
  ["таблата вели затворено", "venue_closed", undefined],
  ["тука е полно", "venue_full", undefined],
  ["е полно", "venue_full", undefined],
  ["нема слободни маси", "venue_full", undefined],
  ["сите маси се резервирани", "venue_full", undefined],
  ["долга редица", "venue_full", undefined],
  ["час чекање", "venue_full", undefined],
  ["те најдов", "met", undefined],
  ["јас сум со тебе", "met", undefined],
  ["заедно сме", "met", undefined],
  ["седиме заедно", "met", undefined],
  ["сите се тука", "met", undefined],
  ["сите стигнаа", "met", undefined],
  ["сите сме тука", "met", undefined],
  ["не можам да те најдам", "cannot_find", undefined],
  ["не те гледам", "cannot_find", undefined],
  ["не гледам никого", "cannot_find", undefined],
  ["не можам да го најдам влезот", "cannot_find", undefined],
  ["те барам", "cannot_find", undefined],
  ["каде си ?", "cannot_find", undefined],
  ["каде сте ?", "cannot_find", undefined],
  ["најдов маса", "seated", undefined],
  ["имаме маса", "seated", undefined],
  ["јас седам", "seated", undefined],
  ["јас седам надвор", "seated", undefined],
  ["седиме надвор", "seated", undefined],
  ["седиме", "seated", undefined],
  ["стигнав", "arrived", undefined],
  ["стигнавме", "arrived", undefined],
  ["јас сум тука", "arrived", undefined],
  ["ние сме тука", "arrived", undefined],
  ["те чекам", "arrived", undefined],
  ["јас сум пред влезот", "arrived", undefined],
  ["јас сум внатре", "arrived", undefined],
  ["јас сум надвор", "arrived", undefined],
  ["јас сум на пат", "en_route", undefined],
  ["на пат сум", "en_route", undefined],
  ["ние сме на пат", "en_route", undefined],
  ["речиси стигнав", "en_route", undefined],
  ["речиси таму", "en_route", undefined],
  ["тукушто тргнав", "en_route", undefined],
  ["јас сум во такси", "en_route", undefined],
  ["земав такси", "en_route", undefined],
  ["ќе бидам таму наскоро", "en_route", undefined],
  ["јас доаѓам", "en_route", undefined],
  ["ќе бидам таму наскоро за десет минути", "en_route", 10],
  ["за пет минути", "en_route", 5],
  ["уште десет минути", "en_route", 10],
  ["за дваесет и пет минути", "en_route", 25],
  ["за дванаесет минути", "en_route", 12],
  ["за триесет минути", "en_route", 30],
  ["за половина час", "en_route", 30],
  ["за час", "en_route", 60],
  ["за еден час", "en_route", 60],
  ["за 5 минути", "en_route", 5],
  ["јас сум на пат, уште десет минути", "en_route", 10],
  ["јас сум тука за десет минути", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["јас не сум тука", undefined, undefined],
  ["не е затворено денес", undefined, undefined],
  ["местото е затворено ?", undefined, undefined],
  ["тука е полно ?", undefined, undefined],
  ["таа вели јас сум тука", undefined, undefined],
  ["ако јас доаѓам", undefined, undefined],
  ["ако ќе бидам таму наскоро за десет минути", undefined, undefined],
  ["јас сум тука утре", undefined, undefined],
  ["утре, јас сум тука", undefined, undefined],
  ["тука е полно вчера", undefined, undefined],
  ["јас сум дома", undefined, undefined],
  ["отворено е", undefined, undefined],
  ["има слободни маси", undefined, undefined],
  ["кога се среќаваме ?", undefined, undefined],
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

test.each(["сите се тука", "сите стигнаа", "сите сме тука"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
