import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Bengali arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Bengali folds to its Latin
// consonant skeleton inside the reader (Bengali consonants
// and vowel signs to Latin, virama dropped, ড়/ঢ়/য় to
// r/rh/y, Bengali digits to ASCII), since \b is ASCII-only.
// Denials, questions, another person's arrival, past/future
// days and conditions stay no update; almost-arrived reads
// en route, never arrived.
test.each([
  ["এই জায়গা বন্ধ আছে", "venue_closed", undefined],
  ["ক্যাফে বন্ধ আছে", "venue_closed", undefined],
  ["রেস্তোরাঁ বন্ধ আছে", "venue_closed", undefined],
  ["বার বন্ধ আছে", "venue_closed", undefined],
  ["বন্ধ আছে", "venue_closed", undefined],
  ["আজ বন্ধ আছে", "venue_closed", undefined],
  ["এখনো খোলেনি", "venue_closed", undefined],
  ["দরজায় তালা আছে", "venue_closed", undefined],
  ["বোর্ডে বন্ধ লেখা আছে", "venue_closed", undefined],
  ["এখানে ভরা আছে", "venue_full", undefined],
  ["এই জায়গা ভরা আছে", "venue_full", undefined],
  ["কোনো টেবিল খালি নেই", "venue_full", undefined],
  ["সব টেবিল ভরা আছে", "venue_full", undefined],
  ["লম্বা লাইন আছে", "venue_full", undefined],
  ["এক ঘণ্টার অপেক্ষা", "venue_full", undefined],
  ["তোমাকে খুঁজে পেয়েছি", "met", undefined],
  ["আমি তোমার সাথে আছি", "met", undefined],
  ["আমরা একসাথে আছি", "met", undefined],
  ["আমরা একসাথে বসে আছি", "met", undefined],
  ["সবাই এখানে আছে", "met", undefined],
  ["সবাই পৌঁছে গেছে", "met", undefined],
  ["আমরা সবাই এখানে আছি", "met", undefined],
  ["তোমাকে পাচ্ছি না", "cannot_find", undefined],
  ["তোমাকে দেখতে পাচ্ছি না", "cannot_find", undefined],
  ["কাউকে দেখতে পাচ্ছি না", "cannot_find", undefined],
  ["প্রবেশদ্বার খুঁজে পাচ্ছি না", "cannot_find", undefined],
  ["তোমাকে খুঁজছি", "cannot_find", undefined],
  ["তুমি কোথায় ?", "cannot_find", undefined],
  ["আপনি কোথায় ?", "cannot_find", undefined],
  ["টেবিল পেয়ে গেছি", "seated", undefined],
  ["আমাদের টেবিল আছে", "seated", undefined],
  ["আমি বসে আছি", "seated", undefined],
  ["আমরা বাইরে বসে আছি", "seated", undefined],
  ["আমরা বসে আছি", "seated", undefined],
  ["আমি পৌঁছে গেছি", "arrived", undefined],
  ["আমরা পৌঁছে গেছি", "arrived", undefined],
  ["আমি এখানে আছি", "arrived", undefined],
  ["আমরা এখানে আছি", "arrived", undefined],
  ["তোমার জন্য অপেক্ষা করছি", "arrived", undefined],
  ["প্রবেশদ্বারের সামনে আছি", "arrived", undefined],
  ["আমি ভিতরে আছি", "arrived", undefined],
  ["আমি বাইরে আছি", "arrived", undefined],
  ["আমি রাস্তায় আছি", "en_route", undefined],
  ["আমরা রাস্তায় আছি", "en_route", undefined],
  ["প্রায় পৌঁছে গেছি", "en_route", undefined],
  ["প্রায় ওখানে আছি", "en_route", undefined],
  ["প্রায় এখানে আছি", "en_route", undefined],
  ["এইমাত্র বেরিয়েছি", "en_route", undefined],
  ["আমি ট্যাক্সিতে আছি", "en_route", undefined],
  ["ট্যাক্সি নিয়েছি", "en_route", undefined],
  ["শীঘ্রই পৌঁছাব", "en_route", undefined],
  ["আসছি", "en_route", undefined],
  ["আমি রাস্তায় আছি, দশ মিনিটে", "en_route", 10],
  ["পাঁচ মিনিটে", "en_route", 5],
  ["পঁচিশ মিনিটে", "en_route", 25],
  ["পনেরো মিনিটে", "en_route", 15],
  ["ত্রিশ মিনিটে", "en_route", 30],
  ["আধা ঘণ্টায়", "en_route", 30],
  ["এক ঘণ্টায়", "en_route", 60],
  ["এক মিনিটে", "en_route", 1],
  ["দুই মিনিটে", "en_route", 2],
  ["৫ মিনিটে", "en_route", 5],
  ["১০ মিনিটে", "en_route", 10],
  ["আমি এখানে আছি, দশ মিনিটে", "en_route", 10],
  ["দশ মিনিটে, আমি এখানে আছি", "en_route", 10],
  ["আমি পৌঁছে গেছি, তোমার জন্য অপেক্ষা করছি", "arrived", undefined],
  ["আমরা সবাই একসাথে আছি", "met", undefined],
  ["দশ মিনিটে পৌঁছাব", "en_route", 10],
  ["বিশ মিনিটে", "en_route", 20],
  ["পঁয়তাল্লিশ মিনিটে", "en_route", 45],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["আমি এখানে নেই", undefined, undefined],
  ["এই জায়গা বন্ধ নেই", undefined, undefined],
  ["এই জায়গা বন্ধ আছে ?", undefined, undefined],
  ["এখানে ভরা আছে ?", undefined, undefined],
  ["সে বলে আমি এখানে আছি", undefined, undefined],
  ["যদি আমি পৌঁছে গেছি", undefined, undefined],
  ["যদি শীঘ্রই পৌঁছাব দশ মিনিটে", undefined, undefined],
  ["আমি আগামীকাল এখানে আছি", undefined, undefined],
  ["আগামীকাল, আমি এখানে আছি", undefined, undefined],
  ["গতকাল এখানে ভরা ছিল", undefined, undefined],
  ["আমি বাড়িতে আছি", undefined, undefined],
  ["খোলা আছে", undefined, undefined],
  ["টেবিল খালি আছে", undefined, undefined],
  ["আমরা কবে দেখা করব ?", undefined, undefined],
  ["সে পৌঁছে গেছে", undefined, undefined],
  ["তারা পৌঁছে গেছে", undefined, undefined],
  ["আগামী সপ্তাহে, আমি এখানে আছি", undefined, undefined],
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

test.each(["সবাই এখানে আছে", "সবাই পৌঁছে গেছে", "আমরা সবাই এখানে আছি"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
