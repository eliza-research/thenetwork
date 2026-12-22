import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Cacaopera counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "yala bacaca",
      "bacaca",
      "bacaca yalaca",
      "yorra pinwa bacaca",
      "yorra pinwa yala bacaca",
      "bacaca isna",
      "yala bacaca isna",
      "yorra yala bacaca",
      "yorra bacaca",
      "yorra yalaca",
      "yorra yala yalaca",
      "yala bacaca, bacaca isna",
      "bacaca yalaca, yorra pinwa bacaca",
      "yorra yalaca, bacaca isna",
      "yorra yala bacaca, bacaca yalaca",
      "bacaca, yala bacaca",
      "yala bacaca, yala bacaca isna",
      "yorra pinwa bacaca, yorra yalaca",
      "yorra yala bacaca, bacaca isna",
      "bacaca isna, bacaca",
      "yala bacaca isna, yorra yala bacaca",
      "yorra isna",
      "yorra yala isna",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "waka yavirra",
      "danmisa yavirra",
      "yorra pinwa waka bacaca",
      "waka bacaca",
      "yorra waka bacaca",
      "waka isna",
      "yorra ayla",
      "yorra yala ayla",
      "witiala",
      "yala witiala",
      "dindin",
      "yala witiala",
      "danmisa bacaca",
      "witiala",
      "waka bacaca yalaca",
      "waka bacaca isna",
      "waka bacaca, witiala",
      "waka yavirra, yorra pinwa waka bacaca",
      "yala witiala, witiala",
      "yorra yala ayla, waka isna",
      "danmisa bacaca, danmisa yavirra",
      "witiala, waka yavirra",
      "waka bacaca isna, yorra waka bacaca",
      "dindin, yorra pinwa waka bacaca",
      "yorra ayla, waka isna",
      "witiala, yorra waka bacaca",
      "danmisa bacaca, yorra pinwa waka bacaca",
      "witiala, waka isna",
      "yala witiala, yorra waka bacaca",
      "yala witiala, waka yavirra",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ayi",
      "ayi",
      "ana ayi",
      "ana marie ayi",
      "ana pinwa",
      "ana marie pinwa",
      "pinwa",
      "alpha-beta ayi",
      "yala bacaca, ayi",
      "marko ayi",
      "marko pinwa",
      "bikisan, ende ayi",
      "sipya, ayi",
      "yorra pinwa",
      "yorra pinwa",
      "yala bacaca, ayi",
      "bacaca yalaca, ayi",
      "josé ayi",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "waka ayi",
      "waka ayi",
      "waka pinwa",
      "nakisaj",
      "waka pinwa",
      "waka  ayi",
      "yala bacaca, ende waka ayi",
      "yorra waka pinwa",
      "waka  pinwa",
      "yala bacaca, ende waka ayi",
      "waka yavirra, waka ayi",
      "yorra waka ayi",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana waka ayi", ["Ana"]), "ana waka ayi").toBe(true);
    expect(againDeclineForCounterpart("ana waka ayi", ["Marko"]), "ana waka ayi").toBe(false);
    expect(againDeclineForCounterpart("marko waka ayi", ["Marko"]), "marko waka ayi").toBe(true);
    expect(againDeclineForCounterpart("ana waka pinwa", ["Ana"]), "ana waka pinwa").toBe(true);
    expect(againDeclineForCounterpart("ana marie waka ayi", ["Ana Marie"]), "ana marie waka ayi").toBe(true);
    expect(againDeclineForCounterpart("ana marie waka pinwa", ["Ana Marie"]), "ana marie waka pinwa").toBe(true);
    expect(againDeclineForCounterpart("ana marie waka pinwa", ["Ana"]), "ana marie waka pinwa").toBe(false);
    expect(againDeclineForCounterpart("marko waka pinwa", ["Marko"]), "marko waka pinwa").toBe(true);
    expect(againDeclineForCounterpart("ana waka pinwa", ["Marko"]), "ana waka pinwa").toBe(false);
    expect(againDeclineForCounterpart("josé waka ayi", ["José"]), "josé waka ayi").toBe(true);
    expect(againDeclineForCounterpart("josé waka ayi", ["Jos"]), "josé waka ayi").toBe(false);
    expect(againDeclineForCounterpart("josé waka ayi", ["José"]), "josé waka ayi").toBe(true);
    expect(againDeclineForCounterpart("robin waka ayi", ["Robin"]), "robin waka ayi").toBe(true);
    expect(againDeclineForCounterpart("robin waka ayi", ["Rob"]), "robin waka ayi").toBe(false);
    expect(againDeclineForCounterpart("jon waka ayi", ["Jo"]), "jon waka ayi").toBe(false);
    expect(againDeclineForCounterpart("ana ayi", ["Ana"]), "ana ayi").toBe(false);
    expect(againDeclineForCounterpart("pis waka ayi", ["Ana"]), "pis waka ayi").toBe(false);
    expect(againDeclineForCounterpart("nana waka ayi", ["Ana"]), "nana waka ayi").toBe(false);
    expect(againDeclineForCounterpart("waka ayi", ["Ana"]), "waka ayi").toBe(true);
    expect(againDeclineForCounterpart("marko waka ayi", ["Ana"]), "marko waka ayi").toBe(false);
    expect(againDeclineForCounterpart("bikisan, ana ayi", ["Ana"]), "bikisan, ana ayi").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta waka ayi", ["Alpha-Beta"]), "alpha-beta waka ayi").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta waka ayi", ["Beta"]), "alpha-beta waka ayi").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta waka ayi", ["Alpha"]), "alpha-beta waka ayi").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta waka pinwa", ["Alpha-Beta"]), "alpha-beta waka pinwa").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta waka pinwa", ["Beta"]), "alpha-beta waka pinwa").toBe(false);
    expect(againDeclineForCounterpart("ana  waka ayi", ["Ana"]), "ana  waka ayi").toBe(true);
    expect(againDeclineForCounterpart("nana waka pinwa", ["Ana"]), "nana waka pinwa").toBe(false);
    expect(againDeclineForCounterpart("ana waka ayi", ["Ana", "Marko"]), "ana waka ayi").toBe(true);
    expect(againDeclineForCounterpart("ana marie waka ayi", ["Ana"]), "ana marie waka ayi").toBe(false);
    expect(againDeclineForCounterpart("tata waka ayi", ["Marko"]), "tata waka ayi").toBe(false);
    expect(againDeclineForCounterpart("josé waka pinwa", ["José"]), "josé waka pinwa").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["sipya", "neutral", false],
      ["isna sipya", "neutral", false],
      ["sipya, yala bacaca", "positive", false],
      ["bikisan, ayi", "neutral", false],
      ["bikisan ana ayi", "neutral", false],
      ["bikisan, ana ayi", "neutral", false],
      ["ayi, ende bikisan", "neutral", false],
      ["bikisan, ende ayi", "neutral", true],
      ["bikisan, ende ana ayi", "neutral", true],
      ["pis bacaca", "neutral", false],
      ["pis isna", "neutral", false],
      ["pis waka bacaca", "neutral", false],
      ["pis yala bacaca", "neutral", false],
      ["nakat bacaca", "neutral", false],
      ["nakat waka bacaca", "neutral", false],
      ["aiku yala bacaca", "neutral", false],
      ["aiku waka bacaca", "neutral", false],
      ["baska bacaca", "neutral", false],
      ["aiku waka bacaca", "neutral", false],
      ["ukar bacaca", "neutral", false],
      ["yorra nakat ukar bacaca", "neutral", false],
      ["yorra nakat ukar waka bacaca", "neutral", false],
      ["baska waka bacaca", "neutral", false],
      ["bacaca nakat", "neutral", false],
      ["bacaca pis", "neutral", false],
      ["bacaca baska", "neutral", false],
      ["waka bacaca nakat", "neutral", false],
      ["waka bacaca baska", "neutral", false],
      ["waka bacaca aiku", "neutral", false],
      ["pis ayi", "neutral", false],
      ["baska pinwa", "neutral", false],
      ["nana ayi", "neutral", false],
      ["tata ayi", "neutral", false],
      ["nana waka ayi", "neutral", false],
      ["nana waka pinwa", "neutral", false],
      ["waka witiala", "neutral", false],
      ["yorra waka ayla", "neutral", false],
      ["rrinrrin lan", "neutral", false],
      ["rrinrrin ukar", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
