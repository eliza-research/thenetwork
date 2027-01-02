import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Basque arrival cues read as their English equivalents, one
// table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Denials, questions, another
// person's arrival, past/future days and conditions stay no
// update; almost-arrived reads en route, never arrived.
test.each([
  ["lekua itxita dago", "venue_closed", undefined],
  ["kafetegia itxita dago", "venue_closed", undefined],
  ["jatetxea itxita dago", "venue_closed", undefined],
  ["taberna itxita dago", "venue_closed", undefined],
  ["atea giltzaz itxita dago", "venue_closed", undefined],
  ["oraindik ez da ireki", "venue_closed", undefined],
  ["gaur itxita dago", "venue_closed", undefined],
  ["itxita dago", "venue_closed", undefined],
  ["guztiz beteta dago", "venue_full", undefined],
  ["beteta dago", "venue_full", undefined],
  ["ez dago mahai librerik", "venue_full", undefined],
  ["mahai guztiak erreserbatuta daude", "venue_full", undefined],
  ["ilara luzea dago", "venue_full", undefined],
  ["ordu bat itxaron behar dugu", "venue_full", undefined],
  ["ordu bat itxaron behar da", "venue_full", undefined],
  ["jada aurkitu zaitut", "met", undefined],
  ["aurkitu zaitut", "met", undefined],
  ["zurekin nago", "met", undefined],
  ["elkarrekin gaude", "met", undefined],
  ["elkarrekin eserita gaude", "met", undefined],
  ["denak iritsi dira", "met", undefined],
  ["guztiok hemen gaude", "met", undefined],
  ["denok hemen gaude", "met", undefined],
  ["oraindik ez zaitut aurkitu", "cannot_find", undefined],
  ["ez zaitut aurkitzen", "cannot_find", undefined],
  ["ez zaitut ikusten", "cannot_find", undefined],
  ["ez dut inor ikusten", "cannot_find", undefined],
  ["ez dut sarrera aurkitzen", "cannot_find", undefined],
  ["zure bila nabil", "cannot_find", undefined],
  ["non zaude ?", "cannot_find", undefined],
  ["non zaudete ?", "cannot_find", undefined],
  ["jada mahaia daukat", "seated", undefined],
  ["mahaia daukagu", "seated", undefined],
  ["eserita nago", "seated", undefined],
  ["eserita nago kanpoan", "seated", undefined],
  ["kanpoan eserita gaude", "seated", undefined],
  ["eserita gaude", "seated", undefined],
  ["jada iritsi naiz", "arrived", undefined],
  ["iritsi naiz", "arrived", undefined],
  ["iritsi gara", "arrived", undefined],
  ["hemen nago", "arrived", undefined],
  ["hemen gaude", "arrived", undefined],
  ["zure zain nago", "arrived", undefined],
  ["sarreran zain nago", "arrived", undefined],
  ["sarreran nago", "arrived", undefined],
  ["barruan nago", "arrived", undefined],
  ["kanpoan nago", "arrived", undefined],
  ["bidean nago", "en_route", undefined],
  ["bidean gaude", "en_route", undefined],
  ["ia iritsi naiz", "en_route", undefined],
  ["ia hemen nago", "en_route", undefined],
  ["oraintxe atera naiz", "en_route", undefined],
  ["taxian nago", "en_route", undefined],
  ["taxia hartu dut", "en_route", undefined],
  ["berehala iritsiko naiz", "en_route", undefined],
  ["laster iritsiko naiz", "en_route", undefined],
  ["banoa", "en_route", undefined],
  ["hamar minutu barru iritsiko naiz", "en_route", 10],
  ["bost minutuan iritsiko naiz", "en_route", 5],
  ["hamar minutu barru", "en_route", 10],
  ["hogeita bost minutu barru", "en_route", 25],
  ["hamabi minutu barru", "en_route", 12],
  ["hogeita hamabost minutu barru", "en_route", 35],
  ["berrogeita hamar minutu barru", "en_route", 50],
  ["ordu erdi barru", "en_route", 30],
  ["ordu erdian iritsiko naiz", "en_route", 30],
  ["ordu batean iritsiko naiz", "en_route", 60],
  ["ordu bat barru", "en_route", 60],
  ["5 minutu barru", "en_route", 5],
  ["hogei minutu barru iritsiko gara", "en_route", 20],
  ["bidean nago, hamar minutu barru", "en_route", 10],
  ["hemen nago hamar minutu barru", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["oraindik ez naiz iritsi", undefined, undefined],
  ["ez nago hemen", undefined, undefined],
  ["ez dago itxita gaur", undefined, undefined],
  ["itxita dago ?", undefined, undefined],
  ["beteta dago ?", undefined, undefined],
  ["bera iritsi da", undefined, undefined],
  ["hemen banago", undefined, undefined],
  ["baldin hamar minutu barru iritsiko banaiz", undefined, undefined],
  ["hemen nago bihar", undefined, undefined],
  ["bihar, hemen nago", undefined, undefined],
  ["beteta dago atzo", undefined, undefined],
  ["etxean nago", undefined, undefined],
  ["irekita dago", undefined, undefined],
  ["mahai libreak daude", undefined, undefined],
  ["noiz elkartuko gara ?", undefined, undefined],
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

test.each(["denak iritsi dira", "guztiok hemen gaude", "denok hemen gaude"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
