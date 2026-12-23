import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Ukrainian arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Cyrillic folds to Latin by
// transliteration inside the reader, since \b is ASCII-only.
// Denials, questions, another person's arrival, past/future
// days and conditions stay no update; almost-arrived reads
// en route, never arrived.
test.each([
  ["місце зачинене", "venue_closed", undefined],
  ["кав'ярня зачинена", "venue_closed", undefined],
  ["ресторан зачинений", "venue_closed", undefined],
  ["бар зачинений", "venue_closed", undefined],
  ["зачинено", "venue_closed", undefined],
  ["зачинено сьогодні", "venue_closed", undefined],
  ["ще не відчинено", "venue_closed", undefined],
  ["двері замкнені", "venue_closed", undefined],
  ["табличка каже зачинено", "venue_closed", undefined],
  ["тут повно", "venue_full", undefined],
  ["повно", "venue_full", undefined],
  ["немає вільних столів", "venue_full", undefined],
  ["усі столи заброньовані", "venue_full", undefined],
  ["довга черга", "venue_full", undefined],
  ["година очікування", "venue_full", undefined],
  ["знайшов тебе", "met", undefined],
  ["знайшла тебе", "met", undefined],
  ["я з тобою", "met", undefined],
  ["ми разом", "met", undefined],
  ["сидимо разом", "met", undefined],
  ["усі тут", "met", undefined],
  ["усі прибули", "met", undefined],
  ["ми усі тут", "met", undefined],
  ["не можу тебе знайти", "cannot_find", undefined],
  ["не бачу тебе", "cannot_find", undefined],
  ["не бачу нікого", "cannot_find", undefined],
  ["не можу знайти вхід", "cannot_find", undefined],
  ["шукаю тебе", "cannot_find", undefined],
  ["де ти ?", "cannot_find", undefined],
  ["де ви ?", "cannot_find", undefined],
  ["знайшов стіл", "seated", undefined],
  ["знайшла стіл", "seated", undefined],
  ["у нас є стіл", "seated", undefined],
  ["я сиджу", "seated", undefined],
  ["я сиджу надворі", "seated", undefined],
  ["ми сидимо надворі", "seated", undefined],
  ["ми сидимо", "seated", undefined],
  ["я прибув", "arrived", undefined],
  ["я прибула", "arrived", undefined],
  ["ми прибули", "arrived", undefined],
  ["я тут", "arrived", undefined],
  ["ми тут", "arrived", undefined],
  ["я чекаю на тебе", "arrived", undefined],
  ["я біля входу", "arrived", undefined],
  ["я всередині", "arrived", undefined],
  ["я надворі", "arrived", undefined],
  ["я в дорозі", "en_route", undefined],
  ["ми в дорозі", "en_route", undefined],
  ["я майже прибув", "en_route", undefined],
  ["я майже прибула", "en_route", undefined],
  ["майже там", "en_route", undefined],
  ["я щойно вийшов", "en_route", undefined],
  ["я щойно вийшла", "en_route", undefined],
  ["я в таксі", "en_route", undefined],
  ["взяв таксі", "en_route", undefined],
  ["взяла таксі", "en_route", undefined],
  ["скоро буду там", "en_route", undefined],
  ["я йду", "en_route", undefined],
  ["скоро буду там через десять хвилин", "en_route", 10],
  ["через п'ять хвилин", "en_route", 5],
  ["ще десять хвилин", "en_route", 10],
  ["через двадцять п'ять хвилин", "en_route", 25],
  ["через дванадцять хвилин", "en_route", 12],
  ["через тридцять хвилин", "en_route", 30],
  ["через півгодини", "en_route", 30],
  ["через годину", "en_route", 60],
  ["через одну годину", "en_route", 60],
  ["через 5 хвилин", "en_route", 5],
  ["я в дорозі, ще десять хвилин", "en_route", 10],
  ["я тут через десять хвилин", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["я не тут", undefined, undefined],
  ["не зачинено сьогодні", undefined, undefined],
  ["місце зачинене ?", undefined, undefined],
  ["тут повно ?", undefined, undefined],
  ["вона каже я тут", undefined, undefined],
  ["якщо я йду", undefined, undefined],
  ["якщо скоро буду там через десять хвилин", undefined, undefined],
  ["я тут завтра", undefined, undefined],
  ["завтра, я тут", undefined, undefined],
  ["тут повно вчора", undefined, undefined],
  ["я вдома", undefined, undefined],
  ["відчинено", undefined, undefined],
  ["є вільні столи", undefined, undefined],
  ["коли зустрічаємось ?", undefined, undefined],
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

test.each(["усі тут", "усі прибули", "ми усі тут"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
