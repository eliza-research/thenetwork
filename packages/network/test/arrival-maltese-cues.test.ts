import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Maltese arrival cues read as their English equivalents, one
// table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Denials, questions, another
// person's arrival, past/future days and conditions stay no
// update; almost-arrived reads en route, never arrived.
test.each([
  ["il-post magħluq", "venue_closed", undefined],
  ["il-kafetterija magħluqa", "venue_closed", undefined],
  ["ir-ristorant magħluq", "venue_closed", undefined],
  ["il-bar magħluq", "venue_closed", undefined],
  ["magħluq", "venue_closed", undefined],
  ["magħluq illum", "venue_closed", undefined],
  ["għadu mhux miftuħ", "venue_closed", undefined],
  ["il-bieb msakkar", "venue_closed", undefined],
  ["is-sinjal jgħid magħluq", "venue_closed", undefined],
  ["hawn mimli", "venue_full", undefined],
  ["il-post mimli", "venue_full", undefined],
  ["mimli", "venue_full", undefined],
  ["ma hemmx imwejjed ħielsa", "venue_full", undefined],
  ["l-imwejjed kollha riservati", "venue_full", undefined],
  ["kju twil", "venue_full", undefined],
  ["stenna ta' siegħa", "venue_full", undefined],
  ["sibtek", "met", undefined],
  ["qiegħed miegħek", "met", undefined],
  ["qiegħda miegħek", "met", undefined],
  ["aħna flimkien", "met", undefined],
  ["qegħdin flimkien", "met", undefined],
  ["kulħadd hawn", "met", undefined],
  ["kulħadd wasal", "met", undefined],
  ["aħna lkoll hawn", "met", undefined],
  ["ma nistax insibek", "cannot_find", undefined],
  ["ma narakx", "cannot_find", undefined],
  ["ma nara lil ħadd", "cannot_find", undefined],
  ["ma nistax insib id-dħul", "cannot_find", undefined],
  ["qiegħed infittxek", "cannot_find", undefined],
  ["fejn int ?", "cannot_find", undefined],
  ["fejn intom ?", "cannot_find", undefined],
  ["sibt mejda", "seated", undefined],
  ["għandna mejda", "seated", undefined],
  ["qiegħed bilqiegħda", "seated", undefined],
  ["qiegħda bilqiegħda", "seated", undefined],
  ["qegħdin bilqiegħda", "seated", undefined],
  ["bilqiegħda barra", "seated", undefined],
  ["bilqiegħda ġewwa", "seated", undefined],
  ["wasalt", "arrived", undefined],
  ["wasalna", "arrived", undefined],
  ["qiegħed hawn", "arrived", undefined],
  ["qiegħda hawn", "arrived", undefined],
  ["aħna hawn", "arrived", undefined],
  ["nistenniek", "arrived", undefined],
  ["hawn jien", "arrived", undefined],
  ["qiegħed barra", "arrived", undefined],
  ["qiegħed ġewwa", "arrived", undefined],
  ["qiegħed fit-triq", "en_route", undefined],
  ["qiegħda fit-triq", "en_route", undefined],
  ["qegħdin fit-triq", "en_route", undefined],
  ["kważi wasalt", "en_route", undefined],
  ["kważi wasalna", "en_route", undefined],
  ["kważi hemm", "en_route", undefined],
  ["għadni kemm tlaqt", "en_route", undefined],
  ["qiegħed f'taxi", "en_route", undefined],
  ["se nkun hemm dalwaqt", "en_route", undefined],
  ["qiegħed ġej", "en_route", undefined],
  ["qiegħda ġejja", "en_route", undefined],
  ["se nkun hemm dalwaqt fi żmien għaxar minuti", "en_route", 10],
  ["fi żmien ħames minuti", "en_route", 5],
  ["għaxar minuti oħra", "en_route", 10],
  ["fi żmien ħamsa u għoxrin minuta", "en_route", 25],
  ["fi żmien tnax minuta", "en_route", 12],
  ["fi żmien tletin minuta", "en_route", 30],
  ["fi żmien nofs siegħa", "en_route", 30],
  ["nofs siegħa oħra", "en_route", 30],
  ["fi żmien siegħa", "en_route", 60],
  ["fi żmien siegħa waħda", "en_route", 60],
  ["fi żmien 5 minuti", "en_route", 5],
  ["qiegħed fit-triq, għaxar minuti oħra", "en_route", 10],
  ["qiegħed hawn fi żmien għaxar minuti", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["m'iniex hawn", undefined, undefined],
  ["il-post mhux magħluq illum", undefined, undefined],
  ["il-post magħluq ?", undefined, undefined],
  ["hawn mimli ?", undefined, undefined],
  ["hija qiegħda hawn", undefined, undefined],
  ["jekk qiegħed ġej", undefined, undefined],
  ["jekk se nkun hemm dalwaqt fi żmien għaxar minuti", undefined, undefined],
  ["qiegħed hawn għada", undefined, undefined],
  ["għada, qiegħed hawn", undefined, undefined],
  ["hawn mimli ilbieraħ", undefined, undefined],
  ["qiegħed id-dar", undefined, undefined],
  ["il-post miftuħ", undefined, undefined],
  ["hemm imwejjed ħielsa", undefined, undefined],
  ["meta niltaqgħu ?", undefined, undefined],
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

test.each(["kulħadd hawn", "kulħadd wasal", "aħna lkoll hawn"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
