import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Urdu counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "مل کر بہت اچھا لگا", "اس سے مل کر بہت اچھا لگا",
      "ملاقات بہت اچھی تھی", "بات چیت بہت اچھی تھی",
      "شام بہت اچھی تھی", "ملاقات مزے دار تھی",
      "بہت مزہ آیا", "ہمارے درمیان بہت مطابقت ہے",
      "ہمارے درمیان بہت کچھ مشترک ہے", "اس سے بات کرنا آسان تھا",
      "ہم بہت ہنسے", "وہ بہت مہربان ہے",
      "وہ بہت دوستانہ ہے", "وہ بہت مزے دار ہے",
      "سب کچھ اچھا رہا", "ساتھ اچھا وقت گزرا",
      "مجھے وہ بہت پسند آیا", "وہ مجھے پسند ہے",
      "مل کر خوشی ہوئی", "مجھے سکون محسوس ہوا",
      "ملاقات اچھی تھی", "شام مزے دار تھی",
      "وہ مہربان تھا", "اس سے مل کر خوشی ہوئی",
      "مجھے وہ پسند آئی",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ہمارے درمیان کوئی مطابقت نہیں", "ہمارے درمیان کوئی تعلق نہیں بنا",
      "ہمارے درمیان کچھ مشترک نہیں", "ہمارے درمیان زیادہ کچھ مشترک نہیں",
      "وہ میری پسند کا نہیں", "مل کر اچھا نہیں لگا",
      "مجھے وہ پسند نہیں آیا", "وہ مجھے پسند نہیں",
      "ملاقات اچھی نہیں تھی", "ملاقات مزے دار نہیں تھی",
      "ملاقات بورنگ تھی", "بات چیت بورنگ تھی",
      "ماحول عجیب تھا", "مجھے بے چینی محسوس ہوئی",
      "میں بے چین تھا", "وہ بدتمیز تھا",
      "وہ بہت بدتمیز ہے", "وہ مہربان نہیں ہے",
      "ملاقات بہت بری تھی", "کچھ خاص نہیں تھا",
      "شام اچھی نہیں تھی", "بات چیت اچھی نہیں تھی",
      "وہ دوستانہ نہیں ہے", "ملاقات بہت بورنگ تھی",
      "بات چیت بہت بورنگ تھی", "ماحول بہت عجیب تھا",
      "مجھے بہت بے چینی محسوس ہوئی", "وہ بدتمیز تھی",
      "ہمارے درمیان کوئی مطابقت نہیں، وہ میری پسند کا نہیں",
      "مجھے بے چینی محسوس ہوئی، ماحول عجیب تھا",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "میں اس سے دوبارہ ملنا چاہتا ہوں", "میں اس سے دوبارہ ملنا چاہتی ہوں",
      "میں دوبارہ ملنا چاہتا ہوں", "چلو دوبارہ ملتے ہیں",
      "میں Ana سے دوبارہ ملنا چاہتا ہوں", "میں دوبارہ Ana سے ملنا چاہتا ہوں",
      "میں یہ دوبارہ کرنا چاہتا ہوں", "امید ہے ہم دوبارہ ملیں گے",
      "ملاقات بہت اچھی تھی، میں اس سے دوبارہ ملنا چاہتا ہوں",
      "میں Marko سے دوبارہ ملنا چاہتا ہوں", "میں Ana Maria سے دوبارہ ملنا چاہتا ہوں",
      "میں دوبارہ اس سے ملنا چاہتا ہوں", "امید ہے دوبارہ ملیں گے",
      // No repeat adverb (دوبارہ/پھر): a plain want-to-meet
      // in counterpart feedback is still a meet-again.
      "میں اس سے ملنا چاہتا ہوں", "میں اس سے ملنا چاہتی ہوں",
      "میں Ana سے ملنا چاہتا ہوں", "میں Ana Maria سے ملنا چاہتا ہوں",
      "میں ملنا چاہتا ہوں", "چلو ملتے ہیں",
      "امید ہے ہم ملیں گے", "امید ہے ملیں گے",
      "ملاقات بہت اچھی تھی، میں اس سے ملنا چاہتا ہوں",
      "میں یہ پھر کرنا چاہتا ہوں",
      // A hedge in the previous clause/sentence does not
      // swallow this one: ؟ and ؛ end the hedge gap, and a
      // contrast clause still reads as a yes.
      "شاید کل؟ میں اس سے دوبارہ ملنا چاہتا ہوں",
      "شاید کل؛ میں اس سے دوبارہ ملنا چاہتا ہوں",
      "شاید کل؟ میں یہ دوبارہ کرنا چاہتا ہوں",
      "مجھے یقین نہیں، لیکن میں یہ دوبارہ کرنا چاہتا ہوں",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "میں اس سے دوبارہ نہیں ملنا چاہتا", "میں اس سے دوبارہ ملنا نہیں چاہتا",
      "میں دوبارہ نہیں ملنا چاہتا", "ایک بار کافی ہے",
      "اس سے دوبارہ ملنے کا کوئی ارادہ نہیں", "میں یہ دوبارہ نہیں کرنا چاہتا",
      "میں  اس  سے  دوبارہ  نہیں  ملنا  چاہتا", "میں دوبارہ اس سے نہیں ملنا چاہتا",
      "اس سے دوبارہ ملنے کا کوئی ارادہ نہیں۔", "میں اس سے دوبارہ نہیں ملنا چاہتی",
      "میں دوبارہ ملنا نہیں چاہتا", "ایک بار کافی ہے۔",
      "میں اس سے پھر نہیں ملنا چاہتا", "میں اس سے دوبارہ نہیں ملنا چاہتا۔",
      "میں دوبارہ نہیں ملنا چاہتی", "میں اس سے دوبارہ ملنا نہیں چاہتی",
      // No repeat adverb, either negation position: a plain
      // "I don't want to meet them" still declines.
      "میں اس سے نہیں ملنا چاہتا", "میں اس سے ملنا نہیں چاہتا",
      "میں نہیں ملنا چاہتا", "میں ملنا نہیں چاہتا",
      "اس سے ملنے کا کوئی ارادہ نہیں", "میں اس سے نہیں ملنا چاہتی",
      "میں  اس  سے  نہیں  ملنا  چاہتا", "میں اس سے نہیں ملنا چاہتا۔",
      // Doing it again, negation after کرنا as before it.
      "میں یہ دوبارہ کرنا نہیں چاہتا ہوں", "میں یہ پھر کرنا نہیں چاہتی",
      "میں یہ دوبارہ کرنا نہیں چاہتا",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(feedbackOf(sample).sentiment, sample).not.toBe("positive");
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
    // Praise plus an adverb-free refusal still declines.
    expect(feedbackOf("وہ بہت مہربان ہے، لیکن میں اس سے نہیں ملنا چاہتا").again).toBe(false);
    expect(againDeclineForCounterpart("وہ بہت مہربان ہے، لیکن میں اس سے نہیں ملنا چاہتا", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("میں یہ دوبارہ کرنا نہیں چاہتا ہوں", ["Ana"])).toBe(true);
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("میں Ana سے دوبارہ نہیں ملنا چاہتا", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("میں Ana سے دوبارہ نہیں ملنا چاہتا", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("میں Marko سے دوبارہ نہیں ملنا چاہتا", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("میں دوبارہ Ana سے نہیں ملنا چاہتا", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("میں Ana سے دوبارہ ملنا نہیں چاہتا", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("میں Ana Maria سے دوبارہ نہیں ملنا چاہتا", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("میں Ana Maria سے دوبارہ نہیں ملنا چاہتا", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("میں دوبارہ Ana Maria سے نہیں ملنا چاہتا", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("میں José سے دوبارہ نہیں ملنا چاہتا", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("میں José سے دوبارہ نہیں ملنا چاہتا", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("میں José سے دوبارہ نہیں ملنا چاہتا", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("میں Robin سے دوبارہ نہیں ملنا چاہتا", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("میں Robin سے دوبارہ نہیں ملنا چاہتا", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("میں Jon سے دوبارہ نہیں ملنا چاہتا", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("میں Ana سے دوبارہ ملنا چاہتا ہوں", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("میں فلم دوبارہ نہیں دیکھنا چاہتا", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("میں اپنے بھائی سے دوبارہ نہیں ملنا چاہتا", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("میں اس سے دوبارہ نہیں ملنا چاہتا", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("میں Marko سے دوبارہ نہیں ملنا چاہتا", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("میں Minh سے دوبارہ نہیں ملنا چاہتا", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("میں دوبارہ Minh سے نہیں ملنا چاہتا", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("شاید میں Ana سے دوبارہ ملنا چاہتا ہوں", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("میں اپنی بہن سے دوبارہ نہیں ملنا چاہتا", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("میں Ana سے دوبارہ نہیں ملنا چاہتی", ["Ana"])).toBe(true);
    // Named declines without the repeat adverb decline only
    // that counterpart, in either negation position.
    expect(againDeclineForCounterpart("میں Ana سے نہیں ملنا چاہتا", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("میں Ana سے نہیں ملنا چاہتا", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("میں Ana سے ملنا نہیں چاہتا", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("میں Ana Maria سے نہیں ملنا چاہتا", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("میں Ana Maria سے نہیں ملنا چاہتا", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("میں José سے نہیں ملنا چاہتا", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("میں José سے نہیں ملنا چاہتا", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("میں Robin سے نہیں ملنا چاہتا", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("میں Ana سے ملنا چاہتا ہوں", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("میں اپنے بھائی سے نہیں ملنا چاہتا", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("میں اپنی بہن سے نہیں ملنا چاہتا", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("میں اس سے نہیں ملنا چاہتا", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["دوبارہ شکریہ", "neutral", false],
      ["بہت شکریہ", "neutral", false],
      ["شکریہ", "neutral", false],
      ["مجھے یقین نہیں کہ میں اس سے دوبارہ ملنا چاہتا ہوں", "neutral", false],
      ["شاید میں اس سے دوبارہ ملنا چاہتا ہوں", "neutral", false],
      ["شاید میں Ana سے دوبارہ ملنا چاہتا ہوں", "neutral", false],
      ["مجھے یقین نہیں کہ میں Ana سے دوبارہ ملنا چاہتا ہوں", "neutral", false],
      ["شاید میں دوبارہ Ana سے ملنا چاہتا ہوں", "neutral", false],
      ["میں Ana سے دوبارہ ملنا چاہتا ہوں، لیکن مجھے یقین نہیں", "neutral", false],
      ["مجھے یقین نہیں، لیکن میں اس سے دوبارہ ملنا چاہتا ہوں", "neutral", true],
      ["مجھے یقین نہیں، لیکن میں Ana سے دوبارہ ملنا چاہتا ہوں", "neutral", true],
      ["مجھے کافی پسند ہے", "neutral", false],
      ["مجھے کھانا پسند ہے", "neutral", false],
      ["مجھے گانا پسند ہے", "neutral", false],
      ["مجھے فلم پسند ہے", "neutral", false],
      ["مجھے کافی پسند نہیں", "neutral", false],
      ["کافی مجھے پسند ہے", "neutral", false],
      ["گانا مجھے پسند نہیں", "neutral", false],
      ["مجھے کافی بہت پسند ہے", "neutral", false],
      ["ملاقات بورنگ نہیں تھی", "neutral", false],
      ["بات چیت بورنگ نہیں تھی", "neutral", false],
      ["وہ بدتمیز نہیں تھا", "neutral", false],
      ["مجھے بے چینی محسوس نہیں ہوئی", "neutral", false],
      ["ملاقات بری نہیں تھی", "neutral", false],
      ["ماحول عجیب نہیں تھا", "neutral", false],
      ["فلم بورنگ تھی", "neutral", false],
      ["کھانا بہت اچھا تھا", "neutral", false],
      ["موسم اچھا تھا", "neutral", false],
      ["عملہ بدتمیز تھا", "neutral", false],
      ["عملہ مہربان تھا", "neutral", false],
      ["ملازمین بدتمیز تھے", "neutral", false],
      ["میں فلم دوبارہ دیکھنا چاہتا ہوں", "neutral", false],
      ["میں فلم دوبارہ نہیں دیکھنا چاہتا", "neutral", false],
      ["میں تھکا ہوا ہوں", "neutral", false],
      ["ایک اور کافی", "neutral", false],
      ["وہ کل آ رہا ہے", "neutral", false],
      ["مجھے یقین نہیں", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["فلم بہت اچھی تھی", "neutral", false],
      ["کرسی سخت تھی", "neutral", false],
      ["it was great, بہت شکریہ", "positive", false],
      ["کافی بہت اچھی تھی", "neutral", false],
      ["موسم برا تھا", "neutral", false],
      ["ریسٹورنٹ بہت اچھا تھا", "neutral", false],
      ["فلم عجیب تھی", "neutral", false],
      ["گانا بورنگ تھا", "neutral", false],
      // Adverb-free neighbours: hedges and unrelated people
      // stay unread, a contrast clause still reads as a yes.
      ["شاید میں اس سے ملنا چاہتا ہوں", "neutral", false],
      ["مجھے یقین نہیں کہ میں اس سے ملنا چاہتا ہوں", "neutral", false],
      ["شاید میں Ana سے ملنا چاہتا ہوں", "neutral", false],
      ["میں Ana سے ملنا چاہتا ہوں، لیکن مجھے یقین نہیں", "neutral", false],
      ["مجھے یقین نہیں، لیکن میں اس سے ملنا چاہتا ہوں", "neutral", true],
      ["میں اپنے بھائی سے ملنا چاہتا ہوں", "neutral", false],
      ["میں اپنی بہن سے نہیں ملنا چاہتا", "neutral", false],
      ["میں دوست سے ملنا چاہتا ہوں", "neutral", false],
      ["میں فلم دیکھنا چاہتا ہوں", "neutral", false],
      // Uncertainty about doing it again is not a yes, in
      // either hedge position.
      ["شاید میں یہ دوبارہ کرنا چاہتا ہوں", "neutral", false],
      ["شاید میں یہ پھر کرنا چاہتی ہوں", "neutral", false],
      ["مجھے یقین نہیں کہ میں یہ دوبارہ کرنا چاہتا ہوں", "neutral", false],
      ["میں یہ دوبارہ کرنا چاہتا ہوں، مگر مجھے یقین نہیں", "neutral", false],
      ["میں یہ دوبارہ کرنا چاہتا ہوں، لیکن مجھے یقین نہیں", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
