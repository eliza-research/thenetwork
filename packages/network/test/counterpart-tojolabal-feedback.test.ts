import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Tojolabal counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "jel lek",
      "lek",
      "lek jk'ujoltik",
      "lek k'uman sok winik",
      "jel lek k'uman sok winik",
      "lek jk'ujol",
      "jel lek jk'ujol",
      "jel lek winik",
      "lek winik",
      "tsamal winik",
      "jel tsamal winik",
      "jel lek, lek jk'ujol",
      "lek jk'ujoltik, lek k'uman sok winik",
      "tsamal winik, lek jk'ujol",
      "jel lek winik, lek jk'ujoltik",
      "lek, jel lek",
      "jel lek, jel lek jk'ujol",
      "lek k'uman sok winik, tsamal winik",
      "jel lek winik, lek jk'ujol",
      "lek jk'ujol, lek",
      "jel lek jk'ujol, jel lek winik",
      "lekil winik",
      "jel lekil winik",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "mi jmojuk",
      "t'un jmoj",
      "mi lekuk k'uman sok winik",
      "mi lekuk",
      "mi lekuk winik",
      "mi lekiluk",
      "malo winik",
      "jel malo winik",
      "yaj jk'ujol",
      "jel yaj jk'ujol",
      "ak'ub'al",
      "jel yaj",
      "t'un lek",
      "yaj",
      "mi lekuk jk'ujoltik",
      "mi lekuk jk'ujol",
      "mi lekuk, yaj jk'ujol",
      "mi jmojuk, mi lekuk k'uman sok winik",
      "jel yaj, yaj jk'ujol",
      "jel malo winik, mi lekiluk",
      "t'un lek, t'un jmoj",
      "yaj jk'ujol, mi jmojuk",
      "mi lekuk jk'ujol, mi lekuk winik",
      "ak'ub'al, mi lekuk k'uman sok winik",
      "malo winik, mi lekiluk",
      "yaj jk'ujol, mi lekuk winik",
      "t'un lek, mi lekuk k'uman sok winik",
      "yaj, mi lekiluk",
      "jel yaj jk'ujol, mi lekuk winik",
      "jel yaj, mi jmojuk",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "xa il",
      "xa il",
      "xa il ana",
      "xa il ana marie",
      "xa k'uman sok ana",
      "xa k'uman sok ana marie",
      "xa k'uman sok",
      "xa il alpha-beta",
      "jel lek, xa il",
      "xa il marko",
      "xa k'uman sok marko",
      "mi nab'en, pero xa il",
      "ts'akatal, xa il",
      "xa k'uman sok winik",
      "xa k'uman sok winik",
      "jel lek, xa il",
      "lek jk'ujoltik, xa il",
      "xa il josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "mi xa iluk",
      "mi iluk",
      "mi xa k'umanuk sok",
      "mi xauk",
      "xa mi iluk",
      "mi  xa iluk",
      "jel lek, pero mi xa iluk",
      "mi xa k'umanuk sok winik",
      "mi  xa k'umanuk sok",
      "jel lek, pero mi iluk",
      "mi jmojuk, mi iluk",
      "mi xa iluk winik",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("mi xa iluk ana", ["Ana"]), "mi xa iluk ana").toBe(true);
    expect(againDeclineForCounterpart("mi xa iluk ana", ["Marko"]), "mi xa iluk ana").toBe(false);
    expect(againDeclineForCounterpart("mi xa iluk marko", ["Marko"]), "mi xa iluk marko").toBe(true);
    expect(againDeclineForCounterpart("mi xa k'umanuk sok ana", ["Ana"]), "mi xa k'umanuk sok ana").toBe(true);
    expect(againDeclineForCounterpart("mi xa iluk ana marie", ["Ana Marie"]), "mi xa iluk ana marie").toBe(true);
    expect(againDeclineForCounterpart("mi xa k'umanuk sok ana marie", ["Ana Marie"]), "mi xa k'umanuk sok ana marie").toBe(true);
    expect(againDeclineForCounterpart("mi xa k'umanuk sok ana marie", ["Ana"]), "mi xa k'umanuk sok ana marie").toBe(false);
    expect(againDeclineForCounterpart("mi xa k'umanuk sok marko", ["Marko"]), "mi xa k'umanuk sok marko").toBe(true);
    expect(againDeclineForCounterpart("mi xa k'umanuk sok ana", ["Marko"]), "mi xa k'umanuk sok ana").toBe(false);
    expect(againDeclineForCounterpart("mi xa iluk josé", ["José"]), "mi xa iluk josé").toBe(true);
    expect(againDeclineForCounterpart("mi xa iluk josé", ["Jos"]), "mi xa iluk josé").toBe(false);
    expect(againDeclineForCounterpart("mi xa iluk josé", ["José"]), "mi xa iluk josé").toBe(true);
    expect(againDeclineForCounterpart("mi xa iluk robin", ["Robin"]), "mi xa iluk robin").toBe(true);
    expect(againDeclineForCounterpart("mi xa iluk robin", ["Rob"]), "mi xa iluk robin").toBe(false);
    expect(againDeclineForCounterpart("mi xa iluk jon", ["Jo"]), "mi xa iluk jon").toBe(false);
    expect(againDeclineForCounterpart("xa il ana", ["Ana"]), "xa il ana").toBe(false);
    expect(againDeclineForCounterpart("mi xa iluk ju'un", ["Ana"]), "mi xa iluk ju'un").toBe(false);
    expect(againDeclineForCounterpart("mi xa iluk nan", ["Ana"]), "mi xa iluk nan").toBe(false);
    expect(againDeclineForCounterpart("mi xa iluk", ["Ana"]), "mi xa iluk").toBe(true);
    expect(againDeclineForCounterpart("mi xa iluk marko", ["Ana"]), "mi xa iluk marko").toBe(false);
    expect(againDeclineForCounterpart("mi nab'en, xa il ana", ["Ana"]), "mi nab'en, xa il ana").toBe(false);
    expect(againDeclineForCounterpart("mi xa iluk alpha-beta", ["Alpha-Beta"]), "mi xa iluk alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("mi xa iluk alpha-beta", ["Beta"]), "mi xa iluk alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mi xa iluk alpha-beta", ["Alpha"]), "mi xa iluk alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mi xa k'umanuk sok alpha-beta", ["Alpha-Beta"]), "mi xa k'umanuk sok alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("mi xa k'umanuk sok alpha-beta", ["Beta"]), "mi xa k'umanuk sok alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mi  xa iluk ana", ["Ana"]), "mi  xa iluk ana").toBe(true);
    expect(againDeclineForCounterpart("mi xa k'umanuk sok nan", ["Ana"]), "mi xa k'umanuk sok nan").toBe(false);
    expect(againDeclineForCounterpart("mi xa iluk ana", ["Ana", "Marko"]), "mi xa iluk ana").toBe(true);
    expect(againDeclineForCounterpart("mi xa iluk ana marie", ["Ana"]), "mi xa iluk ana marie").toBe(false);
    expect(againDeclineForCounterpart("mi xa iluk tat", ["Marko"]), "mi xa iluk tat").toBe(false);
    expect(againDeclineForCounterpart("mi xa k'umanuk sok josé", ["José"]), "mi xa k'umanuk sok josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ts'akatal", "neutral", false],
      ["xa ts'akatal", "neutral", false],
      ["ts'akatal, jel lek", "positive", false],
      ["mi nab'en, xa il", "neutral", false],
      ["mi nab'en il ana", "neutral", false],
      ["mi nab'en, xa il ana", "neutral", false],
      ["xa il, pero mi nab'en", "neutral", false],
      ["mi nab'en, pero xa il", "neutral", true],
      ["mi nab'en, pero xa il ana", "neutral", true],
      ["ju'un lek", "neutral", false],
      ["ju'un lekil", "neutral", false],
      ["ju'un mi lekuk", "neutral", false],
      ["ju'un jel lek", "neutral", false],
      ["waj lek", "neutral", false],
      ["waj mi lekuk", "neutral", false],
      ["ja' jel lek", "neutral", false],
      ["ja' mi lekuk", "neutral", false],
      ["nichim lek", "neutral", false],
      ["ja' mi lekuk", "neutral", false],
      ["na'itz lek", "neutral", false],
      ["winik waj na'itz lek", "neutral", false],
      ["winik waj na'itz mi lekuk", "neutral", false],
      ["nichim mi lekuk", "neutral", false],
      ["lek waj", "neutral", false],
      ["lek ju'un", "neutral", false],
      ["lek nichim", "neutral", false],
      ["mi lekuk waj", "neutral", false],
      ["mi lekuk nichim", "neutral", false],
      ["mi lekuk ja'", "neutral", false],
      ["xa il ju'un", "neutral", false],
      ["xa k'uman sok nichim", "neutral", false],
      ["xa il nan", "neutral", false],
      ["xa il tat", "neutral", false],
      ["mi xa iluk nan", "neutral", false],
      ["mi xa k'umanuk sok nan", "neutral", false],
      ["mi yajuk jk'ujol", "neutral", false],
      ["mi malouk winik", "neutral", false],
      ["ejkel a'tel", "neutral", false],
      ["ejkel b'a na'itz", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
