import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Chalchitek counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "wi'nin b'a'n",
      "b'a'n",
      "b'a'n qalma'aj",
      "b'a'n yol tuk' wunaq",
      "wi'nin b'a'n yol tuk' wunaq",
      "b'a'n walma'aj",
      "wi'nin b'a'n walma'aj",
      "wi'nin b'a'n wunaq",
      "b'a'n wunaq",
      "ajxq'e'linl wunaq",
      "wi'nin ajxq'e'linl wunaq",
      "wi'nin b'a'n, b'a'n walma'aj",
      "b'a'n qalma'aj, b'a'n yol tuk' wunaq",
      "ajxq'e'linl wunaq, b'a'n walma'aj",
      "wi'nin b'a'n wunaq, b'a'n qalma'aj",
      "b'a'n, wi'nin b'a'n",
      "wi'nin b'a'n, wi'nin b'a'n walma'aj",
      "b'a'n yol tuk' wunaq, ajxq'e'linl wunaq",
      "wi'nin b'a'n wunaq, b'a'n walma'aj",
      "b'a'n walma'aj, b'a'n",
      "wi'nin b'a'n walma'aj, wi'nin b'a'n wunaq",
      "b'a'n wunaq",
      "wi'nin b'a'n wunaq",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "kyi' q'u'j",
      "ch'i'n q'u'j",
      "kyi' b'a'n yol tuk' wunaq",
      "kyi' b'a'n",
      "kyi' b'a'n wunaq",
      "kyi' yub'e'n",
      "ma' wunaq",
      "wi'nin ma' wunaq",
      "xob'e'n walma'aj",
      "wi'nin xob'e'n walma'aj",
      "tz'o'tz",
      "wi'nin xob'e'n",
      "ch'i'n b'a'n",
      "xob'e'n",
      "kyi' b'a'n qalma'aj",
      "kyi' b'a'n walma'aj",
      "kyi' b'a'n, xob'e'n walma'aj",
      "kyi' q'u'j, kyi' b'a'n yol tuk' wunaq",
      "wi'nin xob'e'n, xob'e'n walma'aj",
      "wi'nin ma' wunaq, kyi' yub'e'n",
      "ch'i'n b'a'n, ch'i'n q'u'j",
      "xob'e'n walma'aj, kyi' q'u'j",
      "kyi' b'a'n walma'aj, kyi' b'a'n wunaq",
      "tz'o'tz, kyi' b'a'n yol tuk' wunaq",
      "ma' wunaq, kyi' yub'e'n",
      "xob'e'n walma'aj, kyi' b'a'n wunaq",
      "ch'i'n b'a'n, kyi' b'a'n yol tuk' wunaq",
      "xob'e'n, kyi' yub'e'n",
      "wi'nin xob'e'n walma'aj, kyi' b'a'n wunaq",
      "wi'nin xob'e'n, kyi' q'u'j",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "wil juntl",
      "wil",
      "wil ana juntl",
      "wil ana marie juntl",
      "yol tuk' ana juntl",
      "yol tuk' ana marie juntl",
      "yol tuk' juntl",
      "wil alpha-beta juntl",
      "wi'nin b'a'n, wil",
      "wil marko juntl",
      "yol tuk' marko juntl",
      "kyi' tajtzqe'n, pero wil juntl",
      "tyoxh, wil juntl",
      "yol tuk' wunaq juntl",
      "juntl wil",
      "wi'nin b'a'n, wil juntl",
      "b'a'n qalma'aj, wil",
      "wil josé juntl",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "kyi' wil juntl",
      "kyi' wil",
      "kyi' yol tuk' juntl",
      "kyi' juntl",
      "juntl kyi' wil",
      "kyi'  wil juntl",
      "wi'nin b'a'n, pero kyi' wil juntl",
      "kyi' yol tuk' wunaq juntl",
      "kyi'  yol tuk' juntl",
      "wi'nin b'a'n, pero kyi' wil",
      "kyi' q'u'j, kyi' wil",
      "kyi' wil wunaq juntl",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("kyi' wil ana juntl", ["Ana"]), "kyi' wil ana juntl").toBe(true);
    expect(againDeclineForCounterpart("kyi' wil ana juntl", ["Marko"]), "kyi' wil ana juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' wil marko juntl", ["Marko"]), "kyi' wil marko juntl").toBe(true);
    expect(againDeclineForCounterpart("kyi' yol tuk' ana juntl", ["Ana"]), "kyi' yol tuk' ana juntl").toBe(true);
    expect(againDeclineForCounterpart("kyi' wil ana marie juntl", ["Ana Marie"]), "kyi' wil ana marie juntl").toBe(true);
    expect(againDeclineForCounterpart("kyi' yol tuk' ana marie juntl", ["Ana Marie"]), "kyi' yol tuk' ana marie juntl").toBe(true);
    expect(againDeclineForCounterpart("kyi' yol tuk' ana marie juntl", ["Ana"]), "kyi' yol tuk' ana marie juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' yol tuk' marko juntl", ["Marko"]), "kyi' yol tuk' marko juntl").toBe(true);
    expect(againDeclineForCounterpart("kyi' yol tuk' ana juntl", ["Marko"]), "kyi' yol tuk' ana juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' wil josé juntl", ["José"]), "kyi' wil josé juntl").toBe(true);
    expect(againDeclineForCounterpart("kyi' wil josé juntl", ["Jos"]), "kyi' wil josé juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' wil josé juntl", ["José"]), "kyi' wil josé juntl").toBe(true);
    expect(againDeclineForCounterpart("kyi' wil robin juntl", ["Robin"]), "kyi' wil robin juntl").toBe(true);
    expect(againDeclineForCounterpart("kyi' wil robin juntl", ["Rob"]), "kyi' wil robin juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' wil jon juntl", ["Jo"]), "kyi' wil jon juntl").toBe(false);
    expect(againDeclineForCounterpart("wil ana juntl", ["Ana"]), "wil ana juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' wil pelikula juntl", ["Ana"]), "kyi' wil pelikula juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' wil na' juntl", ["Ana"]), "kyi' wil na' juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' wil juntl", ["Ana"]), "kyi' wil juntl").toBe(true);
    expect(againDeclineForCounterpart("kyi' wil marko juntl", ["Ana"]), "kyi' wil marko juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' tajtzqe'n, wil ana juntl", ["Ana"]), "kyi' tajtzqe'n, wil ana juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' wil alpha-beta juntl", ["Alpha-Beta"]), "kyi' wil alpha-beta juntl").toBe(true);
    expect(againDeclineForCounterpart("kyi' wil alpha-beta juntl", ["Beta"]), "kyi' wil alpha-beta juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' wil alpha-beta juntl", ["Alpha"]), "kyi' wil alpha-beta juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' yol tuk' alpha-beta juntl", ["Alpha-Beta"]), "kyi' yol tuk' alpha-beta juntl").toBe(true);
    expect(againDeclineForCounterpart("kyi' yol tuk' alpha-beta juntl", ["Beta"]), "kyi' yol tuk' alpha-beta juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi'  wil ana juntl", ["Ana"]), "kyi'  wil ana juntl").toBe(true);
    expect(againDeclineForCounterpart("kyi' yol tuk' na' juntl", ["Ana"]), "kyi' yol tuk' na' juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' wil ana juntl", ["Ana", "Marko"]), "kyi' wil ana juntl").toBe(true);
    expect(againDeclineForCounterpart("kyi' wil ana marie juntl", ["Ana"]), "kyi' wil ana marie juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' wil ta'ky'e'x juntl", ["Marko"]), "kyi' wil ta'ky'e'x juntl").toBe(false);
    expect(againDeclineForCounterpart("kyi' yol tuk' josé juntl", ["José"]), "kyi' yol tuk' josé juntl").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["tyoxh", "neutral", false],
      ["tyoxh juntl", "neutral", false],
      ["tyoxh, wi'nin b'a'n", "positive", false],
      ["kyi' tajtzqe'n, wil juntl", "neutral", false],
      ["kyi' tajtzqe'n wil ana", "neutral", false],
      ["kyi' tajtzqe'n, wil ana juntl", "neutral", false],
      ["wil juntl, pero kyi' tajtzqe'n", "neutral", false],
      ["kyi' tajtzqe'n, pero wil juntl", "neutral", true],
      ["kyi' tajtzqe'n, pero wil ana juntl", "neutral", true],
      ["pelikula b'a'n", "neutral", false],
      ["pelikula yub'e'n", "neutral", false],
      ["pelikula kyi' b'a'n", "neutral", false],
      ["pelikula wi'nin b'a'n", "neutral", false],
      ["kape b'a'n", "neutral", false],
      ["kape kyi' b'a'n", "neutral", false],
      ["lo'b'aj wi'nin b'a'n", "neutral", false],
      ["lo'b'aj kyi' b'a'n", "neutral", false],
      ["b'etz b'a'n", "neutral", false],
      ["a' kyi' b'a'n", "neutral", false],
      ["ka'l b'a'n", "neutral", false],
      ["wunaq tzi ka'l b'a'n", "neutral", false],
      ["wunaq tzi ka'l kyi' b'a'n", "neutral", false],
      ["b'etz kyi' b'a'n", "neutral", false],
      ["b'a'n kape", "neutral", false],
      ["b'a'n pelikula", "neutral", false],
      ["b'a'n b'etz", "neutral", false],
      ["kyi' b'a'n kape", "neutral", false],
      ["kyi' b'a'n b'etz", "neutral", false],
      ["kyi' b'a'n lo'b'aj", "neutral", false],
      ["wil pelikula juntl", "neutral", false],
      ["yol tuk' b'etz juntl", "neutral", false],
      ["wil na' juntl", "neutral", false],
      ["wil ta'ky'e'x juntl", "neutral", false],
      ["kyi' wil na' juntl", "neutral", false],
      ["kyi' yol tuk' na' juntl", "neutral", false],
      ["kyi' xob'e'n walma'aj", "neutral", false],
      ["kyi' ma' wunaq", "neutral", false],
      ["eqlen aq'un", "neutral", false],
      ["eqlen tzi ka'l", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
