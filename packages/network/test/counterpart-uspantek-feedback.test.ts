import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Uspantek counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "sib'alaj qus",
      "qus",
      "qus qak'u'x",
      "qus tziij ruk' achi",
      "sib'alaj qus tziij ruk' achi",
      "qus nuk'u'x",
      "sib'alaj qus nuk'u'x",
      "sib'alaj qus achi",
      "qus achi",
      "kwaj achi",
      "sib'alaj kwaj achi",
      "sib'alaj qus, qus nuk'u'x",
      "qus qak'u'x, qus tziij ruk' achi",
      "kwaj achi, qus nuk'u'x",
      "sib'alaj qus achi, qus qak'u'x",
      "qus, sib'alaj qus",
      "sib'alaj qus, sib'alaj qus nuk'u'x",
      "qus tziij ruk' achi, kwaj achi",
      "sib'alaj qus achi, qus nuk'u'x",
      "qus nuk'u'x, qus",
      "sib'alaj qus nuk'u'x, sib'alaj qus achi",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "kita' junam",
      "jub'iq' junam",
      "kita' qus tziij ruk' achi",
      "kita' qus",
      "kita' kwaj achi",
      "kita' kwaj",
      "etzl achi",
      "sib'alaj etzl achi",
      "yaji'n nuk'u'x",
      "sib'alaj yaji'n nuk'u'x",
      "k'ixb'al",
      "sib'alaj kosb'al",
      "jub'iq' qus",
      "kosb'al",
      "kita' qus qak'u'x",
      "kita' qus nuk'u'x",
      "kita' qus, yaji'n nuk'u'x",
      "kita' junam, kita' qus tziij ruk' achi",
      "sib'alaj kosb'al, yaji'n nuk'u'x",
      "sib'alaj etzl achi, kita' kwaj",
      "jub'iq' qus, jub'iq' junam",
      "yaji'n nuk'u'x, kita' junam",
      "kita' qus nuk'u'x, kita' kwaj achi",
      "k'ixb'al, kita' qus tziij ruk' achi",
      "etzl achi, kita' kwaj",
      "yaji'n nuk'u'x, kita' kwaj achi",
      "jub'iq' qus, kita' qus tziij ruk' achi",
      "kosb'al, kita' kwaj",
      "sib'alaj yaji'n nuk'u'x, kita' kwaj achi",
      "sib'alaj kosb'al, kita' junam",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "kwaj il chik",
      "kwaj il",
      "kwaj il ana chik",
      "kwaj il ana marie chik",
      "kwaj tziij ruk' ana chik",
      "kwaj tziij ruk' ana marie chik",
      "kwaj tziij ruk' chik",
      "kwaj il alpha-beta chik",
      "sib'alaj qus, kwaj il",
      "kwaj il marko chik",
      "kwaj tziij ruk' marko chik",
      "kita' etamk, pero kwaj il chik",
      "k'omo, kwaj il chik",
      "kwaj il ana wi chik",
      "chik kwaj",
      "sib'alaj qus, kwaj il chik",
      "qus qak'u'x, kwaj il",
      "kwaj il josé chik",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "kita' kwaj il chik",
      "kita' kwaj il",
      "kita' kwaj tziij ruk' chik",
      "kita' chik",
      "chik kita' kwaj",
      "kita'  kwaj il chik",
      "sib'alaj qus, pero kita' kwaj il chik",
      "kita' kwaj il wi chik",
      "kita'  kwaj tziij ruk' chik",
      "sib'alaj qus, pero kita' kwaj il",
      "kita' junam, kita' kwaj il",
      "kita' kwaj il chik wi",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("kita' kwaj il ana chik", ["Ana"]), "kita' kwaj il ana chik").toBe(true);
    expect(againDeclineForCounterpart("kita' kwaj il ana chik", ["Marko"]), "kita' kwaj il ana chik").toBe(false);
    expect(againDeclineForCounterpart("kita' kwaj il marko chik", ["Marko"]), "kita' kwaj il marko chik").toBe(true);
    expect(againDeclineForCounterpart("kita' kwaj tziij ruk' ana chik", ["Ana"]), "kita' kwaj tziij ruk' ana chik").toBe(true);
    expect(againDeclineForCounterpart("kita' kwaj il ana marie chik", ["Ana Marie"]), "kita' kwaj il ana marie chik").toBe(true);
    expect(againDeclineForCounterpart("kita' kwaj tziij ruk' ana marie chik", ["Ana Marie"]), "kita' kwaj tziij ruk' ana marie chik").toBe(true);
    expect(againDeclineForCounterpart("kita' kwaj tziij ruk' ana marie chik", ["Ana"]), "kita' kwaj tziij ruk' ana marie chik").toBe(false);
    expect(againDeclineForCounterpart("kita' kwaj tziij ruk' marko chik", ["Marko"]), "kita' kwaj tziij ruk' marko chik").toBe(true);
    expect(againDeclineForCounterpart("kita' kwaj tziij ruk' ana chik", ["Marko"]), "kita' kwaj tziij ruk' ana chik").toBe(false);
    expect(againDeclineForCounterpart("kita' kwaj il josé chik", ["José"]), "kita' kwaj il josé chik").toBe(true);
    expect(againDeclineForCounterpart("kita' kwaj il josé chik", ["Jos"]), "kita' kwaj il josé chik").toBe(false);
    expect(againDeclineForCounterpart("kita' kwaj il josé chik", ["José"]), "kita' kwaj il josé chik").toBe(true);
    expect(againDeclineForCounterpart("kita' kwaj il robin chik", ["Robin"]), "kita' kwaj il robin chik").toBe(true);
    expect(againDeclineForCounterpart("kita' kwaj il robin chik", ["Rob"]), "kita' kwaj il robin chik").toBe(false);
    expect(againDeclineForCounterpart("kita' kwaj il jon chik", ["Jo"]), "kita' kwaj il jon chik").toBe(false);
    expect(againDeclineForCounterpart("kwaj il ana chik", ["Ana"]), "kwaj il ana chik").toBe(false);
    expect(againDeclineForCounterpart("kita' kwaj il pelikula chik", ["Ana"]), "kita' kwaj il pelikula chik").toBe(false);
    expect(againDeclineForCounterpart("kita' kwaj il nuchuuch chik", ["Ana"]), "kita' kwaj il nuchuuch chik").toBe(false);
    expect(againDeclineForCounterpart("kita' kwaj il chik", ["Ana"]), "kita' kwaj il chik").toBe(true);
    expect(againDeclineForCounterpart("kita' kwaj il marko chik", ["Ana"]), "kita' kwaj il marko chik").toBe(false);
    expect(againDeclineForCounterpart("kita' etamk, kwaj il ana chik", ["Ana"]), "kita' etamk, kwaj il ana chik").toBe(false);
    expect(againDeclineForCounterpart("kita' kwaj il alpha-beta chik", ["Alpha-Beta"]), "kita' kwaj il alpha-beta chik").toBe(true);
    expect(againDeclineForCounterpart("kita' kwaj il alpha-beta chik", ["Beta"]), "kita' kwaj il alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("kita' kwaj il alpha-beta chik", ["Alpha"]), "kita' kwaj il alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("kita' kwaj tziij ruk' alpha-beta chik", ["Alpha-Beta"]), "kita' kwaj tziij ruk' alpha-beta chik").toBe(true);
    expect(againDeclineForCounterpart("kita' kwaj tziij ruk' alpha-beta chik", ["Beta"]), "kita' kwaj tziij ruk' alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("kita'  kwaj il ana chik", ["Ana"]), "kita'  kwaj il ana chik").toBe(true);
    expect(againDeclineForCounterpart("kita' kwaj tziij ruk' nuchuuch chik", ["Ana"]), "kita' kwaj tziij ruk' nuchuuch chik").toBe(false);
    expect(againDeclineForCounterpart("kita' kwaj il ana chik", ["Ana", "Marko"]), "kita' kwaj il ana chik").toBe(true);
    expect(againDeclineForCounterpart("kita' kwaj il ana marie chik", ["Ana"]), "kita' kwaj il ana marie chik").toBe(false);
    expect(againDeclineForCounterpart("kita' kwaj il nuqaaj chik", ["Marko"]), "kita' kwaj il nuqaaj chik").toBe(false);
    expect(againDeclineForCounterpart("kita' kwaj il ana wi chik", ["Ana"]), "kita' kwaj il ana wi chik").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["k'omo", "neutral", false],
      ["k'omo chik", "neutral", false],
      ["k'omo, sib'alaj qus", "positive", false],
      ["kita' etamk, kwaj il chik", "neutral", false],
      ["kita' etamk kwaj il", "neutral", false],
      ["kita' etamk, kwaj il ana chik", "neutral", false],
      ["kwaj il chik, pero kita' etamk", "neutral", false],
      ["kita' etamk, pero kwaj il chik", "neutral", true],
      ["kita' etamk, pero kwaj il ana chik", "neutral", true],
      ["pelikula qus", "neutral", false],
      ["pelikula kita' qus", "neutral", false],
      ["pelikula sib'alaj qus", "neutral", false],
      ["kape qus", "neutral", false],
      ["kape kita' qus", "neutral", false],
      ["wa sib'alaj qus", "neutral", false],
      ["wa kita' qus", "neutral", false],
      ["son qus", "neutral", false],
      ["jaa' kita' qus", "neutral", false],
      ["jaa qus", "neutral", false],
      ["achi pa jaa qus", "neutral", false],
      ["achi pa jaa kita' qus", "neutral", false],
      ["son kita' qus", "neutral", false],
      ["kwaj kape", "neutral", false],
      ["kwaj pelikula", "neutral", false],
      ["kwaj son", "neutral", false],
      ["kita' kwaj kape", "neutral", false],
      ["kita' kwaj son", "neutral", false],
      ["kita' kwaj wa", "neutral", false],
      ["kwaj il pelikula chik", "neutral", false],
      ["kwaj tziij ruk' son chik", "neutral", false],
      ["kwaj il nuchuuch chik", "neutral", false],
      ["kwaj il nuqaaj chik", "neutral", false],
      ["kita' kwaj il nuchuuch chik", "neutral", false],
      ["kita' kwaj tziij ruk' nuchuuch chik", "neutral", false],
      ["kita' yaji'n nuk'u'x", "neutral", false],
      ["kita' etzl achi", "neutral", false],
      ["chweq chak", "neutral", false],
      ["chweq in pa jaa", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
