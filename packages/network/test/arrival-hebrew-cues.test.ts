import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Hebrew arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Hebrew folds to its Latin
// consonant skeleton inside the reader (final-letter
// forms included), since \b is ASCII-only. Denials,
// questions, another person's arrival, past/future days
// and conditions stay no update; almost-arrived reads
// en route, never arrived.
test.each([
  ["המקום סגור", "venue_closed", undefined],
  ["בית הקפה סגור", "venue_closed", undefined],
  ["המסעדה סגורה", "venue_closed", undefined],
  ["הבר סגור", "venue_closed", undefined],
  ["סגור", "venue_closed", undefined],
  ["סגור היום", "venue_closed", undefined],
  ["עדיין לא נפתח", "venue_closed", undefined],
  ["הדלת נעולה", "venue_closed", undefined],
  ["השלט אומר סגור", "venue_closed", undefined],
  ["כאן מלא", "venue_full", undefined],
  ["מלא כאן", "venue_full", undefined],
  ["המקום מלא", "venue_full", undefined],
  ["אין שולחנות פנויים", "venue_full", undefined],
  ["כל השולחנות תפוסים", "venue_full", undefined],
  ["תור ארוך", "venue_full", undefined],
  ["שעה המתנה", "venue_full", undefined],
  ["מצאתי אותך", "met", undefined],
  ["אני איתך", "met", undefined],
  ["אנחנו יחד", "met", undefined],
  ["יושבים יחד", "met", undefined],
  ["כולם כאן", "met", undefined],
  ["כולם הגיעו", "met", undefined],
  ["כולנו כאן", "met", undefined],
  ["כולמ כאן", "met", undefined],
  ["לא מוצא אותך", "cannot_find", undefined],
  ["לא מוצאת אותך", "cannot_find", undefined],
  ["לא רואה אותך", "cannot_find", undefined],
  ["לא רואה אף אחד", "cannot_find", undefined],
  ["לא מוצא את הכניסה", "cannot_find", undefined],
  ["מחפש אותך", "cannot_find", undefined],
  ["מחפשת אותך", "cannot_find", undefined],
  ["איפה אתה ?", "cannot_find", undefined],
  ["איפה את ?", "cannot_find", undefined],
  ["איפה אתם ?", "cannot_find", undefined],
  ["מצאתי שולחן", "seated", undefined],
  ["יש לנו שולחן", "seated", undefined],
  ["אני יושב", "seated", undefined],
  ["אני יושבת", "seated", undefined],
  ["יושבים בחוץ", "seated", undefined],
  ["יושבים", "seated", undefined],
  ["הגעתי", "arrived", undefined],
  ["הִגַּעְתִּי", "arrived", undefined],
  ["הגענו", "arrived", undefined],
  ["אני כאן", "arrived", undefined],
  ["אנחנו כאן", "arrived", undefined],
  ["מחכה לך", "arrived", undefined],
  ["אני מול הכניסה", "arrived", undefined],
  ["אני בפנים", "arrived", undefined],
  ["אני בחוץ", "arrived", undefined],
  ["אני בדרך", "en_route", undefined],
  ["אנחנו בדרך", "en_route", undefined],
  ["כמעט הגעתי", "en_route", undefined],
  ["כמעט כאן", "en_route", undefined],
  ["כמעט שם", "en_route", undefined],
  ["בדיוק יצאתי", "en_route", undefined],
  ["אני במונית", "en_route", undefined],
  ["לקחתי מונית", "en_route", undefined],
  ["אגיע בקרוב", "en_route", undefined],
  ["אני מגיע", "en_route", undefined],
  ["אני מגיעה", "en_route", undefined],
  ["אני בדרך, עוד עשר דקות", "en_route", 10],
  ["בעוד חמש דקות", "en_route", 5],
  ["עוד עשר דקות", "en_route", 10],
  ["בעוד עשרים וחמש דקות", "en_route", 25],
  ["בעוד שתים עשרה דקות", "en_route", 12],
  ["בעוד שלושים דקות", "en_route", 30],
  ["בעוד חצי שעה", "en_route", 30],
  ["בעוד שעה", "en_route", 60],
  ["בעוד דקה", "en_route", 1],
  ["בעוד שתי דקות", "en_route", 2],
  ["בעוד 5 דקות", "en_route", 5],
  ["אני כאן בעוד עשר דקות", "en_route", 10],
  ["עוד עשר דקות, אני כאן", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["אני לא כאן", undefined, undefined],
  ["לא הגעתי", undefined, undefined],
  ["לא סגור היום", undefined, undefined],
  ["המקום סגור ?", undefined, undefined],
  ["כאן מלא ?", undefined, undefined],
  ["היא אומרת אני כאן", undefined, undefined],
  ["אם אני מגיע", undefined, undefined],
  ["אם אגיע בקרוב בעוד עשר דקות", undefined, undefined],
  ["אני כאן מחר", undefined, undefined],
  ["מחר, אני כאן", undefined, undefined],
  ["כאן מלא אתמול", undefined, undefined],
  ["אני בבית", undefined, undefined],
  ["פתוח", undefined, undefined],
  ["יש שולחנות פנויים", undefined, undefined],
  ["מתי נפגשים ?", undefined, undefined],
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

test.each(["כולם כאן", "כולם הגיעו", "כולנו כאן"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
