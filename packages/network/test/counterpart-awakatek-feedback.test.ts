import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Awakatek counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "wen b'a'n",
      "b'a'n",
      "b'a'n qk'u'j",
      "b'a'n yol tuk' yaaj",
      "wen b'a'n yol tuk' yaaj",
      "b'a'n nk'u'j",
      "wen b'a'n nk'u'j",
      "wen b'a'n yaaj",
      "b'a'n yaaj",
      "waja yaaj",
      "wen waja yaaj",
      "wen b'a'n, b'a'n nk'u'j",
      "b'a'n qk'u'j, b'a'n yol tuk' yaaj",
      "waja yaaj, b'a'n nk'u'j",
      "wen b'a'n yaaj, b'a'n qk'u'j",
      "b'a'n, wen b'a'n",
      "wen b'a'n, wen b'a'n nk'u'j",
      "b'a'n yol tuk' yaaj, waja yaaj",
      "wen b'a'n yaaj, b'a'n nk'u'j",
      "b'a'n nk'u'j, b'a'n",
      "wen b'a'n nk'u'j, wen b'a'n yaaj",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nti' iky",
      "ch'i'n iky",
      "nti' b'a'n yol tuk' yaaj",
      "nti' b'a'n",
      "nti' waja yaaj",
      "nti' waja",
      "myaab' yaaj",
      "wen myaab' yaaj",
      "yaab' nk'u'j",
      "wen yaab' nk'u'j",
      "ch'ixaw",
      "wen siky",
      "ch'i'n b'a'n",
      "siky",
      "nti' b'a'n qk'u'j",
      "nti' b'a'n nk'u'j",
      "nti' b'a'n, yaab' nk'u'j",
      "nti' iky, nti' b'a'n yol tuk' yaaj",
      "wen siky, yaab' nk'u'j",
      "wen myaab' yaaj, nti' waja",
      "ch'i'n b'a'n, ch'i'n iky",
      "yaab' nk'u'j, nti' iky",
      "nti' b'a'n nk'u'j, nti' waja yaaj",
      "ch'ixaw, nti' b'a'n yol tuk' yaaj",
      "myaab' yaaj, nti' waja",
      "yaab' nk'u'j, nti' waja yaaj",
      "ch'i'n b'a'n, nti' b'a'n yol tuk' yaaj",
      "siky, nti' waja",
      "wen yaab' nk'u'j, nti' waja yaaj",
      "wen siky, nti' iky",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "waja wil juntl",
      "waja wil",
      "waja wil ana juntl",
      "waja wil ana marie juntl",
      "waja yol tuk' ana juntl",
      "waja yol tuk' ana marie juntl",
      "waja yol tuk' juntl",
      "waja wil alpha-beta juntl",
      "wen b'a'n, waja wil",
      "waja wil marko juntl",
      "waja yol tuk' marko juntl",
      "nti' b'i'n, pero waja wil juntl",
      "tyoxh, waja wil juntl",
      "waja wil ana tla juntl",
      "juntl waja",
      "wen b'a'n, waja wil juntl",
      "b'a'n qk'u'j, waja wil",
      "waja wil josé juntl",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "nti' waja wil juntl",
      "nti' waja wil",
      "nti' waja yol tuk' juntl",
      "nti' juntl",
      "juntl nti' waja",
      "nti'  waja wil juntl",
      "wen b'a'n, pero nti' waja wil juntl",
      "nti' waja wil tla juntl",
      "nti'  waja yol tuk' juntl",
      "wen b'a'n, pero nti' waja wil",
      "nti' iky, nti' waja wil",
      "nti' waja wil juntl tla",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("nti' waja wil ana juntl", ["Ana"]), "nti' waja wil ana juntl").toBe(true);
    expect(againDeclineForCounterpart("nti' waja wil ana juntl", ["Marko"]), "nti' waja wil ana juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' waja wil marko juntl", ["Marko"]), "nti' waja wil marko juntl").toBe(true);
    expect(againDeclineForCounterpart("nti' waja yol tuk' ana juntl", ["Ana"]), "nti' waja yol tuk' ana juntl").toBe(true);
    expect(againDeclineForCounterpart("nti' waja wil ana marie juntl", ["Ana Marie"]), "nti' waja wil ana marie juntl").toBe(true);
    expect(againDeclineForCounterpart("nti' waja yol tuk' ana marie juntl", ["Ana Marie"]), "nti' waja yol tuk' ana marie juntl").toBe(true);
    expect(againDeclineForCounterpart("nti' waja yol tuk' ana marie juntl", ["Ana"]), "nti' waja yol tuk' ana marie juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' waja yol tuk' marko juntl", ["Marko"]), "nti' waja yol tuk' marko juntl").toBe(true);
    expect(againDeclineForCounterpart("nti' waja yol tuk' ana juntl", ["Marko"]), "nti' waja yol tuk' ana juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' waja wil josé juntl", ["José"]), "nti' waja wil josé juntl").toBe(true);
    expect(againDeclineForCounterpart("nti' waja wil josé juntl", ["Jos"]), "nti' waja wil josé juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' waja wil josé juntl", ["José"]), "nti' waja wil josé juntl").toBe(true);
    expect(againDeclineForCounterpart("nti' waja wil robin juntl", ["Robin"]), "nti' waja wil robin juntl").toBe(true);
    expect(againDeclineForCounterpart("nti' waja wil robin juntl", ["Rob"]), "nti' waja wil robin juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' waja wil jon juntl", ["Jo"]), "nti' waja wil jon juntl").toBe(false);
    expect(againDeclineForCounterpart("waja wil ana juntl", ["Ana"]), "waja wil ana juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' waja wil pelikula juntl", ["Ana"]), "nti' waja wil pelikula juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' waja wil ntxuu' juntl", ["Ana"]), "nti' waja wil ntxuu' juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' waja wil juntl", ["Ana"]), "nti' waja wil juntl").toBe(true);
    expect(againDeclineForCounterpart("nti' waja wil marko juntl", ["Ana"]), "nti' waja wil marko juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' b'i'n, waja wil ana juntl", ["Ana"]), "nti' b'i'n, waja wil ana juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' waja wil alpha-beta juntl", ["Alpha-Beta"]), "nti' waja wil alpha-beta juntl").toBe(true);
    expect(againDeclineForCounterpart("nti' waja wil alpha-beta juntl", ["Beta"]), "nti' waja wil alpha-beta juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' waja wil alpha-beta juntl", ["Alpha"]), "nti' waja wil alpha-beta juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' waja yol tuk' alpha-beta juntl", ["Alpha-Beta"]), "nti' waja yol tuk' alpha-beta juntl").toBe(true);
    expect(againDeclineForCounterpart("nti' waja yol tuk' alpha-beta juntl", ["Beta"]), "nti' waja yol tuk' alpha-beta juntl").toBe(false);
    expect(againDeclineForCounterpart("nti'  waja wil ana juntl", ["Ana"]), "nti'  waja wil ana juntl").toBe(true);
    expect(againDeclineForCounterpart("nti' waja yol tuk' ntxuu' juntl", ["Ana"]), "nti' waja yol tuk' ntxuu' juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' waja wil ana juntl", ["Ana", "Marko"]), "nti' waja wil ana juntl").toBe(true);
    expect(againDeclineForCounterpart("nti' waja wil ana marie juntl", ["Ana"]), "nti' waja wil ana marie juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' waja wil ntaaj juntl", ["Marko"]), "nti' waja wil ntaaj juntl").toBe(false);
    expect(againDeclineForCounterpart("nti' waja wil ana tla juntl", ["Ana"]), "nti' waja wil ana tla juntl").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["tyoxh", "neutral", false],
      ["tyoxh juntl", "neutral", false],
      ["tyoxh, wen b'a'n", "positive", false],
      ["nti' b'i'n, waja wil juntl", "neutral", false],
      ["nti' b'i'n waja wil", "neutral", false],
      ["nti' b'i'n, waja wil ana juntl", "neutral", false],
      ["waja wil juntl, pero nti' b'i'n", "neutral", false],
      ["nti' b'i'n, pero waja wil juntl", "neutral", true],
      ["nti' b'i'n, pero waja wil ana juntl", "neutral", true],
      ["pelikula b'a'n", "neutral", false],
      ["pelikula nti' b'a'n", "neutral", false],
      ["pelikula wen b'a'n", "neutral", false],
      ["kape b'a'n", "neutral", false],
      ["kape nti' b'a'n", "neutral", false],
      ["wab'j wen b'a'n", "neutral", false],
      ["wab'j nti' b'a'n", "neutral", false],
      ["son b'a'n", "neutral", false],
      ["a' nti' b'a'n", "neutral", false],
      ["ka'l b'a'n", "neutral", false],
      ["yaaj tzi ka'l b'a'n", "neutral", false],
      ["yaaj tzi ka'l nti' b'a'n", "neutral", false],
      ["son nti' b'a'n", "neutral", false],
      ["waja kape", "neutral", false],
      ["waja pelikula", "neutral", false],
      ["waja son", "neutral", false],
      ["nti' waja kape", "neutral", false],
      ["nti' waja son", "neutral", false],
      ["nti' waja wab'j", "neutral", false],
      ["waja wil pelikula juntl", "neutral", false],
      ["waja yol tuk' son juntl", "neutral", false],
      ["waja wil ntxuu' juntl", "neutral", false],
      ["waja wil ntaaj juntl", "neutral", false],
      ["nti' waja wil ntxuu' juntl", "neutral", false],
      ["nti' waja yol tuk' ntxuu' juntl", "neutral", false],
      ["nti' yaab' nk'u'j", "neutral", false],
      ["nti' myaab' yaaj", "neutral", false],
      ["nchi'j aq'untl", "neutral", false],
      ["nchi'j chin toj tzi ka'l", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
