import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Swahili arrival cues read as their English equivalents, one
// table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. First-person and venue reports.
// Denials, questions, another person's arrival, past/future days and
// conditions stay no update.
test.each([
  ["mahali pamefungwa", "venue_closed", undefined],
  ["mkahawa umefungwa", "venue_closed", undefined],
  ["mgahawa umefungwa", "venue_closed", undefined],
  ["baa imefungwa", "venue_closed", undefined],
  ["hapa pamefungwa", "venue_closed", undefined],
  ["pamefungwa", "venue_closed", undefined],
  ["imefungwa", "venue_closed", undefined],
  ["bado haijafunguliwa", "venue_closed", undefined],
  ["mlango umefungwa kwa kufuli", "venue_closed", undefined],
  ["imefungwa leo", "venue_closed", undefined],
  ["ishara inasema imefungwa", "venue_closed", undefined],
  ["imejaa", "venue_full", undefined],
  ["imejaa kabisa", "venue_full", undefined],
  ["hakuna meza tupu", "venue_full", undefined],
  ["meza zote zimehifadhiwa", "venue_full", undefined],
  ["foleni ndefu", "venue_full", undefined],
  ["mstari mrefu", "venue_full", undefined],
  ["kusubiri saa moja", "venue_full", undefined],
  ["tunapaswa kusubiri saa moja", "venue_full", undefined],
  ["tumekutana", "met", undefined],
  ["nimekuona", "met", undefined],
  ["niko na wewe", "met", undefined],
  ["tuko pamoja", "met", undefined],
  ["tumekaa pamoja", "met", undefined],
  ["kila mtu amefika", "met", undefined],
  ["wote wamefika", "met", undefined],
  ["sikuoni", "cannot_find", undefined],
  ["sioni mlango wa kuingilia", "cannot_find", undefined],
  ["sioni mtu", "cannot_find", undefined],
  ["nakutafuta", "cannot_find", undefined],
  ["bado hatujakutana", "cannot_find", undefined],
  ["bado sijakuona", "cannot_find", undefined],
  ["uko wapi ?", "cannot_find", undefined],
  ["mko wapi ?", "cannot_find", undefined],
  ["nimepata meza", "seated", undefined],
  ["tumepata meza", "seated", undefined],
  ["nimekaa", "seated", undefined],
  ["tumekaa nje", "seated", undefined],
  ["tumekaa", "seated", undefined],
  ["nimekaa chini", "seated", undefined],
  ["nimefika", "arrived", undefined],
  ["tumefika", "arrived", undefined],
  ["niko hapa", "arrived", undefined],
  ["tuko hapa", "arrived", undefined],
  ["ninakusubiri", "arrived", undefined],
  ["nasubiri mlangoni", "arrived", undefined],
  ["nimesimama mlangoni", "arrived", undefined],
  ["nimesimama karibu na mlango", "arrived", undefined],
  ["niko ndani", "arrived", undefined],
  ["niko nje", "arrived", undefined],
  ["niko njiani", "en_route", undefined],
  ["tuko njiani", "en_route", undefined],
  ["karibu kufika", "en_route", undefined],
  ["karibu nifike", "en_route", undefined],
  ["ndiyo nimeondoka", "en_route", undefined],
  ["nimeondoka sasa hivi", "en_route", undefined],
  ["niko kwenye teksi", "en_route", undefined],
  ["nimechukua teksi", "en_route", undefined],
  ["nitafika hivi karibuni", "en_route", undefined],
  ["nitafika karibuni", "en_route", undefined],
  ["nitafika baada ya dakika kumi", "en_route", 10],
  ["nitafika baada ya dakika tano", "en_route", 5],
  ["dakika kumi tu", "en_route", 10],
  ["dakika kumi zimebaki", "en_route", 10],
  ["nitafika baada ya dakika ishirini na tano", "en_route", 25],
  ["nitafika baada ya dakika kumi na mbili", "en_route", 12],
  ["nitafika baada ya nusu saa", "en_route", 30],
  ["nusu saa tu", "en_route", 30],
  ["nitafika baada ya saa moja", "en_route", 60],
  ["nitafika baada ya dakika 5", "en_route", 5],
  ["baada ya dakika ishirini", "en_route", 20],
  ["niko njiani, dakika kumi tu", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["bado sijafika", undefined, undefined],
  ["siko hapa", undefined, undefined],
  ["haijafungwa leo", undefined, undefined],
  ["imefungwa ?", undefined, undefined],
  ["imejaa ?", undefined, undefined],
  ["yeye amefika hapa", undefined, undefined],
  ["kama niko hapa", undefined, undefined],
  ["kama nitafika baada ya dakika kumi", undefined, undefined],
  ["niko hapa kesho", undefined, undefined],
  ["kesho, niko hapa", undefined, undefined],
  ["imejaa jana", undefined, undefined],
  ["niko nyumbani", undefined, undefined],
  ["imefunguliwa", undefined, undefined],
  ["kuna meza tupu", undefined, undefined],
  ["tutakutana lini ?", undefined, undefined],
  ["karibu kufika", "en_route", undefined],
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

test.each(["kila mtu amefika", "wote wamefika", "sote tuko hapa"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
