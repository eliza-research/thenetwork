import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Slovak arrival cues read as their English equivalents, one
// table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Denials, questions, another
// person's arrival, past/future days and conditions stay no
// update; almost-arrived reads en route, never arrived.
test.each([
  ["miesto je zatvorené", "venue_closed", undefined],
  ["kaviareň je zatvorená", "venue_closed", undefined],
  ["reštaurácia je zatvorená", "venue_closed", undefined],
  ["bar je zatvorený", "venue_closed", undefined],
  ["je zatvorené", "venue_closed", undefined],
  ["zatvorené dnes", "venue_closed", undefined],
  ["ešte nie je otvorené", "venue_closed", undefined],
  ["dvere sú zamknuté", "venue_closed", undefined],
  ["nápis hovorí zatvorené", "venue_closed", undefined],
  ["tu je plno", "venue_full", undefined],
  ["je plno", "venue_full", undefined],
  ["nie sú voľné stoly", "venue_full", undefined],
  ["všetky stoly sú rezervované", "venue_full", undefined],
  ["dlhý rad", "venue_full", undefined],
  ["treba čakať hodinu", "venue_full", undefined],
  ["našiel som ťa", "met", undefined],
  ["našla som ťa", "met", undefined],
  ["som s tebou", "met", undefined],
  ["sme spolu", "met", undefined],
  ["sedíme spolu", "met", undefined],
  ["všetci sú tu", "met", undefined],
  ["všetci prišli", "met", undefined],
  ["sme všetci tu", "met", undefined],
  ["nemôžem ťa nájsť", "cannot_find", undefined],
  ["nevidím ťa", "cannot_find", undefined],
  ["nevidím nikoho", "cannot_find", undefined],
  ["nemôžem nájsť vchod", "cannot_find", undefined],
  ["hľadám ťa", "cannot_find", undefined],
  ["kde si ?", "cannot_find", undefined],
  ["kde ste ?", "cannot_find", undefined],
  ["našiel som stôl", "seated", undefined],
  ["našla som stôl", "seated", undefined],
  ["máme stôl", "seated", undefined],
  ["sedím", "seated", undefined],
  ["sedím vonku", "seated", undefined],
  ["sedíme vonku", "seated", undefined],
  ["sedíme", "seated", undefined],
  ["prišiel som", "arrived", undefined],
  ["prišla som", "arrived", undefined],
  ["prišli sme", "arrived", undefined],
  ["som tu", "arrived", undefined],
  ["sme tu", "arrived", undefined],
  ["čakám ťa", "arrived", undefined],
  ["som pri vchode", "arrived", undefined],
  ["som vnútri", "arrived", undefined],
  ["som vonku", "arrived", undefined],
  ["som na ceste", "en_route", undefined],
  ["sme na ceste", "en_route", undefined],
  ["takmer som prišiel", "en_route", undefined],
  ["takmer som prišla", "en_route", undefined],
  ["skoro som prišiel", "en_route", undefined],
  ["takmer tam", "en_route", undefined],
  ["práve som odišiel", "en_route", undefined],
  ["práve som odišla", "en_route", undefined],
  ["som v taxíku", "en_route", undefined],
  ["vzal som si taxík", "en_route", undefined],
  ["čoskoro budem tam", "en_route", undefined],
  ["prichádzam", "en_route", undefined],
  ["už idem", "en_route", undefined],
  ["čoskoro budem tam o desať minút", "en_route", 10],
  ["o päť minút", "en_route", 5],
  ["ešte desať minút", "en_route", 10],
  ["o dvadsaťpäť minút", "en_route", 25],
  ["o dvanásť minút", "en_route", 12],
  ["o tridsať minút", "en_route", 30],
  ["o pol hodiny", "en_route", 30],
  ["ešte pol hodiny", "en_route", 30],
  ["o hodinu", "en_route", 60],
  ["o jednu hodinu", "en_route", 60],
  ["o 5 minút", "en_route", 5],
  ["sme tam o dvadsať minút", "en_route", 20],
  ["som na ceste, ešte desať minút", "en_route", 10],
  ["som tu o desať minút", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["nie som tu", undefined, undefined],
  ["miesto nie je zatvorené dnes", undefined, undefined],
  ["miesto je zatvorené ?", undefined, undefined],
  ["tu je plno ?", undefined, undefined],
  ["ona hovorí som tu", undefined, undefined],
  ["ak som tu", undefined, undefined],
  ["ak čoskoro budem tam o desať minút", undefined, undefined],
  ["som tu zajtra", undefined, undefined],
  ["zajtra, som tu", undefined, undefined],
  ["je plno včera", undefined, undefined],
  ["som doma", undefined, undefined],
  ["je otvorené", undefined, undefined],
  ["sú voľné stoly", undefined, undefined],
  ["kedy sa stretneme ?", undefined, undefined],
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

test.each(["všetci sú tu", "všetci prišli", "sme všetci tu"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
