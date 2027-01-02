import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Urdu arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Urdu folds to its Latin
// consonant skeleton inside the reader (ے to e, ھ/ہ to h,
// ٹ/ڈ/ڑ to t/d/r, Eastern Arabic digits to ASCII), since
// \b is ASCII-only. Denials, questions, another person's
// arrival, past/future days and conditions stay no
// update; almost-arrived reads en route, never arrived.
test.each([
  ["یہ جگہ بند ہے", "venue_closed", undefined],
  ["کیفے بند ہے", "venue_closed", undefined],
  ["ریستوراں بند ہے", "venue_closed", undefined],
  ["بار بند ہے", "venue_closed", undefined],
  ["بند ہے", "venue_closed", undefined],
  ["آج بند ہے", "venue_closed", undefined],
  ["ابھی کھلا نہیں ہے", "venue_closed", undefined],
  ["دروازے پر تالا ہے", "venue_closed", undefined],
  ["بورڈ پر بند لکھا ہے", "venue_closed", undefined],
  ["یہاں بھرا ہوا ہے", "venue_full", undefined],
  ["یہ جگہ بھری ہوئی ہے", "venue_full", undefined],
  ["کوئی میز خالی نہیں ہے", "venue_full", undefined],
  ["تمام میزیں بھری ہوئی ہیں", "venue_full", undefined],
  ["لمبی قطار ہے", "venue_full", undefined],
  ["ایک گھنٹے کا انتظار ہے", "venue_full", undefined],
  ["تمہیں ڈھونڈ لیا", "met", undefined],
  ["میں تمہارے ساتھ ہوں", "met", undefined],
  ["ہم ساتھ ہیں", "met", undefined],
  ["ہم ساتھ بیٹھے ہیں", "met", undefined],
  ["سب یہاں ہیں", "met", undefined],
  ["سب پہنچ گئے", "met", undefined],
  ["ہم سب یہاں ہیں", "met", undefined],
  ["تم نہیں مل رہے", "cannot_find", undefined],
  ["تم نظر نہیں آ رہے", "cannot_find", undefined],
  ["کوئی نظر نہیں آ رہا", "cannot_find", undefined],
  ["داخلی راستہ نہیں مل رہا", "cannot_find", undefined],
  ["تمہیں ڈھونڈ رہا ہوں", "cannot_find", undefined],
  ["تمہیں ڈھونڈ رہی ہوں", "cannot_find", undefined],
  ["تم کہاں ہو ؟", "cannot_find", undefined],
  ["آپ کہاں ہیں ؟", "cannot_find", undefined],
  ["میز مل گئی", "seated", undefined],
  ["ہمارے پاس میز ہے", "seated", undefined],
  ["میں بیٹھا ہوں", "seated", undefined],
  ["میں بیٹھی ہوں", "seated", undefined],
  ["ہم باہر بیٹھے ہیں", "seated", undefined],
  ["ہم بیٹھے ہیں", "seated", undefined],
  ["میں پہنچ گیا", "arrived", undefined],
  ["میں پہنچ گئی", "arrived", undefined],
  ["ہم پہنچ گئے", "arrived", undefined],
  ["میں یہاں ہوں", "arrived", undefined],
  ["ہم یہاں ہیں", "arrived", undefined],
  ["تمہارا انتظار کر رہا ہوں", "arrived", undefined],
  ["تمہارا انتظار کر رہی ہوں", "arrived", undefined],
  ["داخلی دروازے کے سامنے ہوں", "arrived", undefined],
  ["میں اندر ہوں", "arrived", undefined],
  ["میں باہر ہوں", "arrived", undefined],
  ["میں راستے میں ہوں", "en_route", undefined],
  ["ہم راستے میں ہیں", "en_route", undefined],
  ["تقریباً پہنچ گیا", "en_route", undefined],
  ["تقریباً وہاں ہوں", "en_route", undefined],
  ["ابھی نکلا ہوں", "en_route", undefined],
  ["ابھی نکلی ہوں", "en_route", undefined],
  ["میں ٹیکسی میں ہوں", "en_route", undefined],
  ["ٹیکسی لے لی ہے", "en_route", undefined],
  ["جلد پہنچوں گا", "en_route", undefined],
  ["جلد پہنچوں گی", "en_route", undefined],
  ["آ رہا ہوں", "en_route", undefined],
  ["آ رہی ہوں", "en_route", undefined],
  ["میں راستے میں ہوں، دس منٹ میں", "en_route", 10],
  ["پانچ منٹ میں", "en_route", 5],
  ["پچیس منٹ میں", "en_route", 25],
  ["پندرہ منٹ میں", "en_route", 15],
  ["تیس منٹ میں", "en_route", 30],
  ["آدھے گھنٹے میں", "en_route", 30],
  ["ایک گھنٹے میں", "en_route", 60],
  ["ایک منٹ میں", "en_route", 1],
  ["دو منٹ میں", "en_route", 2],
  ["۵ منٹ میں", "en_route", 5],
  ["۱۰ منٹ میں", "en_route", 10],
  ["میں یہاں ہوں، دس منٹ میں", "en_route", 10],
  ["دس منٹ میں، میں یہاں ہوں", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["میں یہاں نہیں ہوں", undefined, undefined],
  ["یہ جگہ بند نہیں ہے", undefined, undefined],
  ["یہ جگہ بند ہے ؟", undefined, undefined],
  ["یہاں بھرا ہوا ہے ؟", undefined, undefined],
  ["وہ کہتا ہے میں یہاں ہوں", undefined, undefined],
  ["اگر میں پہنچ گیا", undefined, undefined],
  ["اگر جلد پہنچوں گا دس منٹ میں", undefined, undefined],
  ["میں کل یہاں ہوں گا", undefined, undefined],
  ["کل، میں یہاں ہوں", undefined, undefined],
  ["یہاں کل بھرا ہوا تھا", undefined, undefined],
  ["میں گھر پر ہوں", undefined, undefined],
  ["کھلا ہے", undefined, undefined],
  ["میز خالی ہے", undefined, undefined],
  ["ہم کب ملیں گے ؟", undefined, undefined],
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

test.each(["سب یہاں ہیں", "سب پہنچ گئے", "ہم سب یہاں ہیں"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
