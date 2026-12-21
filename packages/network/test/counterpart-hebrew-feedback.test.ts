import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Hebrew counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "היה ממש כיף", "נהניתי מאוד",
      "היה ממש טוב", "שמחתי להכיר אותך",
      "היה קל לדבר", "השיחה הייתה מצוינת",
      "הסתדרנו מצוין", "היה לנו הרבה במשותף",
      "צחקנו הרבה", "הוא מאוד נחמד",
      "היא מאוד נחמדה", "הוא מצחיק",
      "היא מצחיקה", "הרגשתי בנוח",
      "הזמן עבר מהר", "התרשמתי מאוד",
      "המפגש היה מצוין", "היה ממש נעים",
      "השיחה זרמה מצוין", "כימיה טובה מאוד",
      "תחומי עניין משותפים", "שמחתי לפגוש אותך",
      "הרגשתי טוב מאוד", "היה כיף מאוד",
      "שמחתי להכיר אותו",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "לא הסתדרנו בכלל", "לא הסתדרנו",
      "אין כימיה", "לא הייתה כימיה",
      "אין לנו שום דבר במשותף", "אין שום דבר במשותף",
      "אין תחומי עניין משותפים", "השיחה לא הייתה טובה",
      "הוא לא הסגנון שלי", "היא לא הסגנון שלי",
      "לא הטיפוס שלי", "לא נהניתי בכלל",
      "לא היה כיף בכלל", "השיחה הייתה משעממת",
      "המפגש היה משעמם", "היה משעמם",
      "הרגשתי לא בנוח", "אווירה מוזרה",
      "המצב היה מוזר", "הוא לא מנומס",
      "היא לא מנומסת", "הוא היה גס רוח",
      "המפגש היה נורא", "ככה ככה",
      "לא היה על מה לדבר", "השיחה לא זרמה",
      "הרגשתי לחוץ", "הרגשתי לחוצה",
      "לא נהניתי", "המפגש לא היה טוב",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "רוצה להיפגש שוב", "אשמח להיפגש שוב",
      "רוצה לפגוש אותך שוב", "רוצה לפגוש אותו שוב",
      "רוצה לפגוש את Ana שוב", "רוצה לפגוש את Ana Maria שוב",
      "בהחלט רוצה להיפגש שוב", "רוצה לדבר שוב",
      "אשמח לדבר שוב", "בוא ניפגש שוב", "ניפגש שוב",
      "היה ממש כיף ובוא ניפגש שוב",
      "אשמח להיפגש בפעם הבאה", "רוצה להיפגש עם Ana שוב",
      "רוצה לדבר עם Ana שוב", "אשמח להיפגש איתך שוב",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "לא רוצה להיפגש שוב", "לא רוצה להיפגש עוד",
      "לא רוצה להיפגש", "לא רוצה להיפגש יותר",
      "לא רוצה לפגוש אותך שוב", "פעם אחת מספיקה",
      "פעם אחת מספיק", "לא מתכנן להיפגש שוב",
      "לא מתכננת להיפגש שוב", "לא רוצה להיפגש איתו שוב",
      "לא רוצה להיפגש  שוב", "לא רוצה לדבר שוב",
      "לא רוצה לדבר עוד", "לא רוצה לפגוש אותה שוב",
      "לא רוצה להיפגש איתה שוב", "לא חושב שניפגש שוב",
      "לא רוצה שניפגש שוב", "לא ארצה שניפגש שוב",
      "לא ניפגש שוב", "אני לא רוצה שניפגש שוב",
      "היה ממש כיף אבל לא רוצה שניפגש שוב",
      "הוא מאוד נחמד אבל לא ניפגש שוב",
      "היה ממש כיף אבל לא ארצה שניפגש שוב",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("לא רוצה לפגוש את Ana שוב", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את Ana שוב", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את Marko שוב", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("לא רוצה לדבר עם Ana שוב", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את Ana Maria שוב", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את Ana Maria שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("לא רוצה להיפגש עם Ana Maria שוב", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את José שוב", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את José שוב", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את José שוב", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את Robin שוב", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את Robin שוב", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את Jon שוב", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("רוצה לפגוש את Ana שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("רוצה לראות סרט שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את אחי שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("לא רוצה לפגוש אותך שוב", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את Marko שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את Minh שוב", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("לא רוצה לדבר עם Minh שוב", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("לא בטוח שארצה לפגוש את Ana שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את אחותי שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("לא רוצה לפגוש את מר Ana שוב", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("לא רוצה לדבר עם אחי שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("לא ארצה לדבר עם אחי שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("לא ארצה לדבר עם אחותי שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("לא רוצה לדבר עם חברה שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("לא ארצה להיפגש עם אחי שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("לא ארצה לפגוש את אחי שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("לא ארצה לדבר עם Ana שוב", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("לא ארצה לדבר עם Ana שוב", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("לא ארצה לפגוש את Ana שוב", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("לא ארצה לפגוש את Ana שוב", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("לא רוצה לדבר עם Ana שוב", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("לא בטוח שאני רוצה לפגוש את Ana שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("לא בטוח שרוצה לפגוש אותך שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("אני לא בטוח שניפגש שוב", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("לא רוצה שניפגש שוב", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("לא ניפגש שוב", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["תודה", "neutral", false],
      ["תודה רבה", "neutral", false],
      ["תודה רבה לך", "neutral", false],
      ["אולי רוצה להיפגש שוב", "neutral", false],
      ["אולי ארצה להיפגש שוב", "neutral", false],
      ["אולי אשמח להיפגש שוב", "neutral", false],
      ["אולי רוצה לפגוש את Ana שוב", "neutral", false],
      ["לא בטוח שארצה להיפגש שוב", "neutral", false],
      ["לא בטוחה שארצה להיפגש שוב", "neutral", false],
      ["לא בטוח שארצה לפגוש את Ana שוב", "neutral", false],
      ["רוצה להיפגש שוב אבל לא בטוח", "neutral", false],
      ["לא בטוח אם ארצה לדבר שוב", "neutral", false],
      ["אולי ניפגש שוב", "neutral", false],
      ["אני לא בטוח שניפגש שוב", "neutral", false],
      ["לא בטוח שניפגש שוב", "neutral", false],
      ["לא בטוחה שניפגש שוב", "neutral", false],
      ["לא בטוח שאני רוצה להיפגש שוב", "neutral", false],
      ["לא בטוחה שאני רוצה להיפגש שוב", "neutral", false],
      ["לא בטוח אם אני ארצה להיפגש שוב", "neutral", false],
      ["לא בטוח שאני רוצה לדבר שוב", "neutral", false],
      ["לא בטוח שאני רוצה לפגוש את Ana שוב", "neutral", false],
      ["לא בטוח שרוצה לפגוש אותך שוב", "neutral", false],
      ["לא בטוח שארצה לפגוש אותך שוב", "neutral", false],
      ["לא בטוח שרוצה לפגוש אותו שוב", "neutral", false],
      ["לא בטוח שרוצה לפגוש אותה שוב", "neutral", false],
      ["לא בטוח שאני רוצה לפגוש אותך שוב", "neutral", false],
      ["אולי אני רוצה להיפגש שוב", "neutral", false],
      ["אולי רוצה לפגוש אותך שוב", "neutral", false],
      ["רוצה לפגוש אותך שוב אבל לא בטוח", "neutral", false],
      ["לא בטוח אבל אני רוצה להיפגש שוב", "neutral", true],
      ["לא בטוח אבל רוצה לפגוש אותך שוב", "neutral", true],
      ["לא בטוח אבל רוצה להיפגש שוב", "neutral", true],
      ["לא בטוח אבל רוצה לפגוש את Ana שוב", "neutral", true],
      ["הקפה היה מצוין", "neutral", false],
      ["האוכל היה מצוין", "neutral", false],
      ["הסרט היה מצוין", "neutral", false],
      ["הסרט היה משעמם", "neutral", false],
      ["המוזיקה הייתה מצוינת", "neutral", false],
      ["מזג האוויר היה מצוין", "neutral", false],
      ["מזג האוויר היה נורא", "neutral", false],
      ["המלצר היה מאוד נחמד", "neutral", false],
      ["המלצר לא מנומס", "neutral", false],
      ["המלצרית לא מנומסת", "neutral", false],
      ["העובד מאוד נחמד", "neutral", false],
      ["הצוות לא מנומס", "neutral", false],
      ["המסעדה הייתה מצוינת", "neutral", false],
      ["המסעדה הייתה נוראה", "neutral", false],
      ["הכיסא היה קשה מאוד", "neutral", false],
      ["אוהב קפה", "neutral", false],
      ["לא אוהב קפה", "neutral", false],
      ["אוהבת מוזיקה", "neutral", false],
      ["אוהב להאזין למוזיקה", "neutral", false],
      ["אוהב לצפות בסרט", "neutral", false],
      ["רוצה לראות סרט שוב", "neutral", false],
      ["לא רוצה לפגוש את אחי שוב", "neutral", false],
      ["לא רוצה לפגוש את אחותי שוב", "neutral", false],
      ["לא רוצה לדבר עם אחי שוב", "neutral", false],
      ["לא ארצה לדבר עם אחי שוב", "neutral", false],
      ["לא ארצה לדבר עם אחותי שוב", "neutral", false],
      ["לא רוצה לדבר עם חברה שוב", "neutral", false],
      ["לא ארצה להיפגש עם אחי שוב", "neutral", false],
      ["לא ארצה לפגוש את אחי שוב", "neutral", false],
      ["השיחה לא הייתה משעממת", "neutral", false],
      ["לא הרגשתי לחוץ", "neutral", false],
      ["הוא לא היה גס רוח", "neutral", false],
      ["המצב לא היה מוזר", "neutral", false],
      ["המפגש לא היה נורא", "neutral", false],
      ["אני עייף", "neutral", false],
      ["אני רעב", "neutral", false],
      ["מחר יש עבודה", "neutral", false],
      ["נתראה מחר", "neutral", false],
      ["חוזר הביתה", "neutral", false],
      ["היום יורד גשם", "neutral", false],
      ["מחר יש עוד עבודה", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
