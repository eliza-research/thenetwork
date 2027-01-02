import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Welsh arrival cues read as their English equivalents, one
// table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Denials, questions, another
// person's arrival, past/future days and conditions stay no
// update; almost-arrived reads en route, never arrived.
test.each([
  ["mae'r lle ar gau", "venue_closed", undefined],
  ["mae'r caffi ar gau", "venue_closed", undefined],
  ["mae'r bwyty ar gau", "venue_closed", undefined],
  ["mae'r dafarn ar gau", "venue_closed", undefined],
  ["mae ar gau", "venue_closed", undefined],
  ["wedi cau", "venue_closed", undefined],
  ["heb agor eto", "venue_closed", undefined],
  ["mae'r drws wedi'i gloi", "venue_closed", undefined],
  ["ar gau heddiw", "venue_closed", undefined],
  ["arwydd yn dweud ar gau", "venue_closed", undefined],
  ["mae'n llawn dop", "venue_full", undefined],
  ["mae'n llawn", "venue_full", undefined],
  ["dim byrddau rhydd", "venue_full", undefined],
  ["mae pob bwrdd wedi'i archebu", "venue_full", undefined],
  ["ciw hir", "venue_full", undefined],
  ["rhaid aros awr", "venue_full", undefined],
  ["mae'n rhaid aros awr", "venue_full", undefined],
  ["dwi wedi dod o hyd i ti", "met", undefined],
  ["wedi dod o hyd i ti", "met", undefined],
  ["dwi gyda ti", "met", undefined],
  ["ry'n ni gyda'n gilydd", "met", undefined],
  ["eistedd gyda'n gilydd", "met", undefined],
  ["mae pawb yma", "met", undefined],
  ["pawb wedi cyrraedd", "met", undefined],
  ["ry'n ni i gyd yma", "met", undefined],
  ["dwi ddim yn gallu dod o hyd i ti", "cannot_find", undefined],
  ["alla i ddim dod o hyd i ti", "cannot_find", undefined],
  ["dwi ddim yn dy weld di", "cannot_find", undefined],
  ["dwi ddim yn gweld neb", "cannot_find", undefined],
  ["dwi ddim yn gallu dod o hyd i'r fynedfa", "cannot_find", undefined],
  ["dwi'n chwilio amdanat ti", "cannot_find", undefined],
  ["ble wyt ti ?", "cannot_find", undefined],
  ["ble ydych chi ?", "cannot_find", undefined],
  ["dwi wedi cael bwrdd", "seated", undefined],
  ["mae gennym ni fwrdd", "seated", undefined],
  ["mae gennyn ni fwrdd", "seated", undefined],
  ["dwi'n eistedd", "seated", undefined],
  ["dwi'n eistedd tu allan", "seated", undefined],
  ["ry'n ni'n eistedd tu allan", "seated", undefined],
  ["ry'n ni'n eistedd", "seated", undefined],
  ["dwi wedi cyrraedd", "arrived", undefined],
  ["ry'n ni wedi cyrraedd", "arrived", undefined],
  ["dwi yma", "arrived", undefined],
  ["dw i yma", "arrived", undefined],
  ["ry'n ni yma", "arrived", undefined],
  ["dwi'n aros amdanat ti", "arrived", undefined],
  ["dwi wrth y fynedfa", "arrived", undefined],
  ["dwi tu mewn", "arrived", undefined],
  ["dwi tu allan", "arrived", undefined],
  ["dwi ar y ffordd", "en_route", undefined],
  ["ry'n ni ar y ffordd", "en_route", undefined],
  ["bron â chyrraedd", "en_route", undefined],
  ["bron yna", "en_route", undefined],
  ["dwi newydd adael", "en_route", undefined],
  ["dwi yn y tacsi", "en_route", undefined],
  ["wedi cael tacsi", "en_route", undefined],
  ["bydda i yno'n fuan", "en_route", undefined],
  ["dwi'n dod", "en_route", undefined],
  ["bydda i yno mewn deg munud", "en_route", 10],
  ["mewn pum munud", "en_route", 5],
  ["deg munud arall", "en_route", 10],
  ["mewn pump ar hugain munud", "en_route", 25],
  ["mewn deuddeg munud", "en_route", 12],
  ["mewn deg ar hugain munud", "en_route", 30],
  ["mewn hanner awr", "en_route", 30],
  ["hanner awr arall", "en_route", 30],
  ["mewn awr", "en_route", 60],
  ["mewn 5 munud", "en_route", 5],
  ["ry'n ni yno mewn ugain munud", "en_route", 20],
  ["dwi ar y ffordd, deg munud arall", "en_route", 10],
  ["dwi yma mewn deg munud", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["dydw i ddim yma", undefined, undefined],
  ["mae'r lle ddim ar gau heddiw", undefined, undefined],
  ["mae'r lle ar gau ?", undefined, undefined],
  ["mae'n llawn ?", undefined, undefined],
  ["mae hi'n dweud dwi yma", undefined, undefined],
  ["os dwi yma", undefined, undefined],
  ["os bydda i yno mewn deg munud", undefined, undefined],
  ["dwi yma yfory", undefined, undefined],
  ["yfory, dwi yma", undefined, undefined],
  ["mae'n llawn ddoe", undefined, undefined],
  ["dwi gartref", undefined, undefined],
  ["mae ar agor", undefined, undefined],
  ["mae byrddau rhydd", undefined, undefined],
  ["pryd byddwn ni'n cwrdd ?", undefined, undefined],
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

test.each(["mae pawb yma", "pawb wedi cyrraedd", "ry'n ni i gyd yma"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
