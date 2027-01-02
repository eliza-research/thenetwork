import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Arabic arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Arabic folds to its Latin
// consonant skeleton inside the reader (ة/ى to a,
// Arabic-Indic digits to ASCII), since \b is ASCII-only.
// Denials, questions, another person's arrival,
// past/future days and conditions stay no update;
// almost-arrived reads en route, never arrived.
test.each([
  ["المكان مغلق", "venue_closed", undefined],
  ["المقهى مغلق", "venue_closed", undefined],
  ["المطعم مغلق", "venue_closed", undefined],
  ["الحانة مغلقة", "venue_closed", undefined],
  ["مغلق", "venue_closed", undefined],
  ["مغلقه", "venue_closed", undefined],
  ["مغلق اليوم", "venue_closed", undefined],
  ["لم يفتح بعد", "venue_closed", undefined],
  ["الباب مقفل", "venue_closed", undefined],
  ["اللافتة تقول مغلق", "venue_closed", undefined],
  ["هنا ممتلئ", "venue_full", undefined],
  ["المكان ممتلئ", "venue_full", undefined],
  ["لا توجد طاولات فارغة", "venue_full", undefined],
  ["كل الطاولات محجوزة", "venue_full", undefined],
  ["طابور طويل", "venue_full", undefined],
  ["ساعة انتظار", "venue_full", undefined],
  ["وجدتك", "met", undefined],
  ["أنا معك", "met", undefined],
  ["نحن معا", "met", undefined],
  ["نجلس معا", "met", undefined],
  ["الجميع هنا", "met", undefined],
  ["الجميع وصل", "met", undefined],
  ["كلنا هنا", "met", undefined],
  ["لا أجدك", "cannot_find", undefined],
  ["لا أراك", "cannot_find", undefined],
  ["لا أرى أحدا", "cannot_find", undefined],
  ["لا أجد المدخل", "cannot_find", undefined],
  ["أبحث عنك", "cannot_find", undefined],
  ["أين أنت ؟", "cannot_find", undefined],
  ["أين أنتم ؟", "cannot_find", undefined],
  ["وجدت طاولة", "seated", undefined],
  ["لدينا طاولة", "seated", undefined],
  ["أنا جالس", "seated", undefined],
  ["أنا جالسة", "seated", undefined],
  ["نجلس في الخارج", "seated", undefined],
  ["نجلس", "seated", undefined],
  ["وصلت", "arrived", undefined],
  ["وَصَلْتُ", "arrived", undefined],
  ["وصلنا", "arrived", undefined],
  ["أنا هنا", "arrived", undefined],
  ["نحن هنا", "arrived", undefined],
  ["أنتظرك", "arrived", undefined],
  ["أنا أمام المدخل", "arrived", undefined],
  ["أنا في الداخل", "arrived", undefined],
  ["أنا في الخارج", "arrived", undefined],
  ["أنا في الطريق", "en_route", undefined],
  ["نحن في الطريق", "en_route", undefined],
  ["تقريبا وصلت", "en_route", undefined],
  ["تقريبا هنا", "en_route", undefined],
  ["تقريبا هناك", "en_route", undefined],
  ["غادرت للتو", "en_route", undefined],
  ["أنا في سيارة أجرة", "en_route", undefined],
  ["أخذت سيارة أجرة", "en_route", undefined],
  ["سأصل قريبا", "en_route", undefined],
  ["أنا قادم", "en_route", undefined],
  ["أنا قادمة", "en_route", undefined],
  ["أنا في الطريق، بعد عشر دقائق", "en_route", 10],
  ["بعد خمس دقائق", "en_route", 5],
  ["عشر دقائق أخرى", "en_route", 10],
  ["بعد خمس وعشرون دقيقة", "en_route", 25],
  ["بعد خمس عشرة دقيقة", "en_route", 15],
  ["بعد ثلاثين دقيقة", "en_route", 30],
  ["بعد نصف ساعة", "en_route", 30],
  ["بعد ساعة", "en_route", 60],
  ["بعد دقيقة", "en_route", 1],
  ["بعد دقيقتين", "en_route", 2],
  ["بعد ٥ دقائق", "en_route", 5],
  ["بعد ۱۰ دقائق", "en_route", 10],
  ["أنا هنا بعد عشر دقائق", "en_route", 10],
  ["عشر دقائق أخرى، أنا هنا", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["أنا لست هنا", undefined, undefined],
  ["ما وصلت", undefined, undefined],
  ["ليس مغلقا اليوم", undefined, undefined],
  ["المكان مغلق ؟", undefined, undefined],
  ["هنا ممتلئ ؟", undefined, undefined],
  ["هي تقول أنا هنا", undefined, undefined],
  ["إذا وصلت", undefined, undefined],
  ["إذا سأصل قريبا بعد عشر دقائق", undefined, undefined],
  ["أنا هنا غدا", undefined, undefined],
  ["غدا، أنا هنا", undefined, undefined],
  ["هنا ممتلئ أمس", undefined, undefined],
  ["أنا في البيت", undefined, undefined],
  ["مفتوح", undefined, undefined],
  ["توجد طاولات فارغة", undefined, undefined],
  ["متى نلتقي ؟", undefined, undefined],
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

test.each(["الجميع هنا", "الجميع وصل", "كلنا هنا"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
