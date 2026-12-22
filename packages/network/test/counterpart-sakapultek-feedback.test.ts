import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Sakapultek counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "qas utz",
      "utz",
      "utz qak'ux",
      "utz tziij ruk' achi",
      "qas utz tziij ruk' achi",
      "utz nuk'ux",
      "qas utz nuk'ux",
      "qas utz achi",
      "utz achi",
      "kwaj achi",
      "qas kwaj achi",
      "qas utz, utz nuk'ux",
      "utz qak'ux, utz tziij ruk' achi",
      "kwaj achi, utz nuk'ux",
      "qas utz achi, utz qak'ux",
      "utz, qas utz",
      "qas utz, qas utz nuk'ux",
      "utz tziij ruk' achi, kwaj achi",
      "qas utz achi, utz nuk'ux",
      "utz nuk'ux, utz",
      "qas utz nuk'ux, qas utz achi",
      "q'os achi",
      "qas q'os achi",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ke' junaam taj",
      "jub'a' junaam",
      "ke' utz tziij ruk' achi taj",
      "ke' utz taj",
      "ke' kwaj achi taj",
      "ke' kwaj taj",
      "itzel achi",
      "qas itzel achi",
      "yawa' nuk'ux",
      "qas yawa' nuk'ux",
      "k'ixb'al",
      "qas kosb'al",
      "jub'a' utz",
      "kosb'al",
      "ke' utz qak'ux taj",
      "ke' utz nuk'ux taj",
      "ke' utz taj, yawa' nuk'ux",
      "ke' junaam taj, ke' utz tziij ruk' achi taj",
      "qas kosb'al, yawa' nuk'ux",
      "qas itzel achi, ke' kwaj taj",
      "jub'a' utz, jub'a' junaam",
      "yawa' nuk'ux, ke' junaam taj",
      "ke' utz nuk'ux taj, ke' kwaj achi taj",
      "k'ixb'al, ke' utz tziij ruk' achi taj",
      "itzel achi, ke' kwaj taj",
      "yawa' nuk'ux, ke' kwaj achi taj",
      "jub'a' utz, ke' utz tziij ruk' achi taj",
      "kosb'al, ke' kwaj taj",
      "qas yawa' nuk'ux, ke' kwaj achi taj",
      "qas kosb'al, ke' junaam taj",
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
      "qas utz, kwaj il",
      "kwaj il marko chik",
      "kwaj tziij ruk' marko chik",
      "ke' weta'm taj, pero kwaj il chik",
      "maltyox, kwaj il chik",
      "kwaj il ana wi chik",
      "chik kwaj",
      "qas utz, kwaj il chik",
      "utz qak'ux, kwaj il",
      "kwaj il josé chik",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ke' kwaj il chik taj",
      "ke' kwaj il taj",
      "ke' kwaj tziij ruk' chik taj",
      "ke' chik taj",
      "chik ke' kwaj taj",
      "ke'  kwaj il chik taj",
      "qas utz, pero ke' kwaj il chik taj",
      "ke' kwaj il wi chik taj",
      "ke'  kwaj tziij ruk' chik taj",
      "qas utz, pero ke' kwaj il taj",
      "ke' junaam taj, ke' kwaj il taj",
      "ke' kwaj il chik wi taj",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ke' kwaj il ana chik taj", ["Ana"]), "ke' kwaj il ana chik taj").toBe(true);
    expect(againDeclineForCounterpart("ke' kwaj il ana chik taj", ["Marko"]), "ke' kwaj il ana chik taj").toBe(false);
    expect(againDeclineForCounterpart("ke' kwaj il marko chik taj", ["Marko"]), "ke' kwaj il marko chik taj").toBe(true);
    expect(againDeclineForCounterpart("ke' kwaj tziij ruk' ana chik taj", ["Ana"]), "ke' kwaj tziij ruk' ana chik taj").toBe(true);
    expect(againDeclineForCounterpart("ke' kwaj il ana marie chik taj", ["Ana Marie"]), "ke' kwaj il ana marie chik taj").toBe(true);
    expect(againDeclineForCounterpart("ke' kwaj tziij ruk' ana marie chik taj", ["Ana Marie"]), "ke' kwaj tziij ruk' ana marie chik taj").toBe(true);
    expect(againDeclineForCounterpart("ke' kwaj tziij ruk' ana marie chik taj", ["Ana"]), "ke' kwaj tziij ruk' ana marie chik taj").toBe(false);
    expect(againDeclineForCounterpart("ke' kwaj tziij ruk' marko chik taj", ["Marko"]), "ke' kwaj tziij ruk' marko chik taj").toBe(true);
    expect(againDeclineForCounterpart("ke' kwaj tziij ruk' ana chik taj", ["Marko"]), "ke' kwaj tziij ruk' ana chik taj").toBe(false);
    expect(againDeclineForCounterpart("ke' kwaj il josé chik taj", ["José"]), "ke' kwaj il josé chik taj").toBe(true);
    expect(againDeclineForCounterpart("ke' kwaj il josé chik taj", ["Jos"]), "ke' kwaj il josé chik taj").toBe(false);
    expect(againDeclineForCounterpart("ke' kwaj il josé chik taj", ["José"]), "ke' kwaj il josé chik taj").toBe(true);
    expect(againDeclineForCounterpart("ke' kwaj il robin chik taj", ["Robin"]), "ke' kwaj il robin chik taj").toBe(true);
    expect(againDeclineForCounterpart("ke' kwaj il robin chik taj", ["Rob"]), "ke' kwaj il robin chik taj").toBe(false);
    expect(againDeclineForCounterpart("ke' kwaj il jon chik taj", ["Jo"]), "ke' kwaj il jon chik taj").toBe(false);
    expect(againDeclineForCounterpart("kwaj il ana chik", ["Ana"]), "kwaj il ana chik").toBe(false);
    expect(againDeclineForCounterpart("ke' kwaj il pelikula chik taj", ["Ana"]), "ke' kwaj il pelikula chik taj").toBe(false);
    expect(againDeclineForCounterpart("ke' kwaj il chuchxeel chik taj", ["Ana"]), "ke' kwaj il chuchxeel chik taj").toBe(false);
    expect(againDeclineForCounterpart("ke' kwaj il chik taj", ["Ana"]), "ke' kwaj il chik taj").toBe(true);
    expect(againDeclineForCounterpart("ke' kwaj il marko chik taj", ["Ana"]), "ke' kwaj il marko chik taj").toBe(false);
    expect(againDeclineForCounterpart("ke' weta'm taj, kwaj il ana chik", ["Ana"]), "ke' weta'm taj, kwaj il ana chik").toBe(false);
    expect(againDeclineForCounterpart("ke' kwaj il alpha-beta chik taj", ["Alpha-Beta"]), "ke' kwaj il alpha-beta chik taj").toBe(true);
    expect(againDeclineForCounterpart("ke' kwaj il alpha-beta chik taj", ["Beta"]), "ke' kwaj il alpha-beta chik taj").toBe(false);
    expect(againDeclineForCounterpart("ke' kwaj il alpha-beta chik taj", ["Alpha"]), "ke' kwaj il alpha-beta chik taj").toBe(false);
    expect(againDeclineForCounterpart("ke' kwaj tziij ruk' alpha-beta chik taj", ["Alpha-Beta"]), "ke' kwaj tziij ruk' alpha-beta chik taj").toBe(true);
    expect(againDeclineForCounterpart("ke' kwaj tziij ruk' alpha-beta chik taj", ["Beta"]), "ke' kwaj tziij ruk' alpha-beta chik taj").toBe(false);
    expect(againDeclineForCounterpart("ke'  kwaj il ana chik taj", ["Ana"]), "ke'  kwaj il ana chik taj").toBe(true);
    expect(againDeclineForCounterpart("ke' kwaj tziij ruk' chuchxeel chik taj", ["Ana"]), "ke' kwaj tziij ruk' chuchxeel chik taj").toBe(false);
    expect(againDeclineForCounterpart("ke' kwaj il ana chik taj", ["Ana", "Marko"]), "ke' kwaj il ana chik taj").toBe(true);
    expect(againDeclineForCounterpart("ke' kwaj il ana marie chik taj", ["Ana"]), "ke' kwaj il ana marie chik taj").toBe(false);
    expect(againDeclineForCounterpart("ke' kwaj il maam chik taj", ["Marko"]), "ke' kwaj il maam chik taj").toBe(false);
    expect(againDeclineForCounterpart("ke' kwaj il ana wi chik taj", ["Ana"]), "ke' kwaj il ana wi chik taj").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["maltyox", "neutral", false],
      ["maltyox chik", "neutral", false],
      ["maltyox, qas utz", "positive", false],
      ["ke' weta'm taj, kwaj il chik", "neutral", false],
      ["ke' weta'm kwaj il taj", "neutral", false],
      ["ke' weta'm taj, kwaj il ana chik", "neutral", false],
      ["kwaj il chik, pero ke' weta'm taj", "neutral", false],
      ["ke' weta'm taj, pero kwaj il chik", "neutral", true],
      ["ke' weta'm taj, pero kwaj il ana chik", "neutral", true],
      ["pelikula utz", "neutral", false],
      ["pelikula q'os", "neutral", false],
      ["pelikula ke' utz taj", "neutral", false],
      ["pelikula qas utz", "neutral", false],
      ["kape utz", "neutral", false],
      ["kape ke' utz taj", "neutral", false],
      ["wa qas utz", "neutral", false],
      ["wa ke' utz taj", "neutral", false],
      ["son utz", "neutral", false],
      ["jaa' ke' utz taj", "neutral", false],
      ["jaa utz", "neutral", false],
      ["achi pa jaa utz", "neutral", false],
      ["achi pa jaa ke' utz taj", "neutral", false],
      ["son ke' utz taj", "neutral", false],
      ["kwaj kape", "neutral", false],
      ["kwaj pelikula", "neutral", false],
      ["kwaj son", "neutral", false],
      ["ke' kwaj kape taj", "neutral", false],
      ["ke' kwaj son taj", "neutral", false],
      ["ke' kwaj wa taj", "neutral", false],
      ["kwaj il pelikula chik", "neutral", false],
      ["kwaj tziij ruk' son chik", "neutral", false],
      ["kwaj il chuchxeel chik", "neutral", false],
      ["kwaj il maam chik", "neutral", false],
      ["ke' kwaj il chuchxeel chik taj", "neutral", false],
      ["ke' kwaj tziij ruk' chuchxeel chik taj", "neutral", false],
      ["ke' yawa' nuk'ux taj", "neutral", false],
      ["ke' itzel achi taj", "neutral", false],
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
