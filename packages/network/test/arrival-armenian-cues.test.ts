import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Armenian arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Armenian folds to Latin by
// transliteration inside the reader, since \b is ASCII-only.
// Denials, questions, another person's arrival, past/future
// days and conditions stay no update; almost-arrived reads
// en route, never arrived.
test.each([
  ["տեղը փակ է", "venue_closed", undefined],
  ["սրճարանը փակ է", "venue_closed", undefined],
  ["ռեստորանը փակ է", "venue_closed", undefined],
  ["բարը փակ է", "venue_closed", undefined],
  ["փակ է", "venue_closed", undefined],
  ["այսօր փակ է", "venue_closed", undefined],
  ["դեռ չի բացվել", "venue_closed", undefined],
  ["դուռը կողպված է", "venue_closed", undefined],
  ["ցուցանակը ասում է փակ", "venue_closed", undefined],
  ["այստեղ լիքն է", "venue_full", undefined],
  ["լիքն է", "venue_full", undefined],
  ["ազատ սեղաններ չկան", "venue_full", undefined],
  ["բոլոր սեղանները զբաղված են", "venue_full", undefined],
  ["երկար հերթ", "venue_full", undefined],
  ["մեկ ժամ սպասում", "venue_full", undefined],
  ["քեզ գտա", "met", undefined],
  ["ես քեզ հետ եմ", "met", undefined],
  ["մենք միասին ենք", "met", undefined],
  ["միասին ենք նստած", "met", undefined],
  ["բոլորը այստեղ են", "met", undefined],
  ["բոլորը հասան", "met", undefined],
  ["մենք բոլորս այստեղ ենք", "met", undefined],
  ["չեմ կարող քեզ գտնել", "cannot_find", undefined],
  ["քեզ չեմ տեսնում", "cannot_find", undefined],
  ["ոչ ոքի չեմ տեսնում", "cannot_find", undefined],
  ["չեմ կարող մուտքը գտնել", "cannot_find", undefined],
  ["քեզ եմ փնտրում", "cannot_find", undefined],
  ["որտեղ ես ?", "cannot_find", undefined],
  ["որտեղ եք ?", "cannot_find", undefined],
  ["սեղան գտա", "seated", undefined],
  ["սեղան ունենք", "seated", undefined],
  ["ես նստած եմ", "seated", undefined],
  ["դրսում ենք նստած", "seated", undefined],
  ["նստած ենք", "seated", undefined],
  ["հասա", "arrived", undefined],
  ["հասանք", "arrived", undefined],
  ["ես այստեղ եմ", "arrived", undefined],
  ["մենք այստեղ ենք", "arrived", undefined],
  ["քեզ սպասում եմ", "arrived", undefined],
  ["ես մուտքի առաջ եմ", "arrived", undefined],
  ["ես ներսում եմ", "arrived", undefined],
  ["ես դրսում եմ", "arrived", undefined],
  ["ես ճանապարհին եմ", "en_route", undefined],
  ["ճանապարհին եմ", "en_route", undefined],
  ["մենք ճանապարհին ենք", "en_route", undefined],
  ["գրեթե հասա", "en_route", undefined],
  ["գրեթե այնտեղ", "en_route", undefined],
  ["նոր եմ դուրս եկել", "en_route", undefined],
  ["ես տաքսիում եմ", "en_route", undefined],
  ["տաքսի վերցրի", "en_route", undefined],
  ["շուտով այնտեղ կլինեմ", "en_route", undefined],
  ["գալիս եմ", "en_route", undefined],
  ["շուտով այնտեղ կլինեմ տասը րոպեից", "en_route", 10],
  ["հինգ րոպեից", "en_route", 5],
  ["ևս տասը րոպե", "en_route", 10],
  ["քսանհինգ րոպեից", "en_route", 25],
  ["տասներկու րոպեից", "en_route", 12],
  ["երեսուն րոպեից", "en_route", 30],
  ["կես ժամից", "en_route", 30],
  ["մեկ ժամից", "en_route", 60],
  ["մեկ ժամ հետո", "en_route", 60],
  ["5 րոպեից", "en_route", 5],
  ["ճանապարհին եմ, ևս տասը րոպե", "en_route", 10],
  ["ես այստեղ եմ տասը րոպեից", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["ես այստեղ չեմ", undefined, undefined],
  ["այսօր փակ չէ", undefined, undefined],
  ["տեղը փակ է ?", undefined, undefined],
  ["այստեղ լիքն է ?", undefined, undefined],
  ["նա ասում է ես այստեղ եմ", undefined, undefined],
  ["եթե գալիս եմ", undefined, undefined],
  ["եթե շուտով այնտեղ կլինեմ տասը րոպեից", undefined, undefined],
  ["ես այստեղ եմ վաղը", undefined, undefined],
  ["վաղը, ես այստեղ եմ", undefined, undefined],
  ["այստեղ լիքն է երեկ", undefined, undefined],
  ["ես տանն եմ", undefined, undefined],
  ["բաց է", undefined, undefined],
  ["ազատ սեղաններ կան", undefined, undefined],
  ["երբ ենք հանդիպում ?", undefined, undefined],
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

test.each(["բոլորը այստեղ են", "բոլորը հասան", "մենք բոլորս այստեղ ենք"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
