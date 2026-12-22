import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Mam counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "nim b'a'n",
      "b'a'n",
      "qo tzalaj",
      "b'a'n yolin tuk' xjaal",
      "nim b'a'n yolin tuk' xjaal",
      "nchin tzalaj",
      "nim nchin tzalaj",
      "nim b'a'n xjaal",
      "b'a'n xjaal",
      "nwaj xjaal",
      "nim nwaj xjaal",
      "nim b'a'n, nchin tzalaj",
      "qo tzalaj, b'a'n yolin tuk' xjaal",
      "nwaj xjaal, nchin tzalaj",
      "nim b'a'n xjaal, qo tzalaj",
      "b'a'n, nim b'a'n",
      "nim b'a'n, nim nchin tzalaj",
      "b'a'n yolin tuk' xjaal, nwaj xjaal",
      "nim b'a'n xjaal, nchin tzalaj",
      "nchin tzalaj, b'a'n",
      "nim nchin tzalaj, nim b'a'n xjaal",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "mya junx",
      "ch'i'n junx",
      "mya b'a'n yolin tuk' xjaal",
      "mya b'a'n",
      "mya nwaj xjaal",
      "mya nwaj",
      "tx'u'j xjaal",
      "nim tx'u'j xjaal",
      "b'is nk'u'j",
      "nim b'is nk'u'j",
      "b'is",
      "nim kosb'il",
      "ch'i'n b'a'n",
      "kosb'il",
      "mya qo tzalaj",
      "mya nchin tzalaj",
      "mya b'a'n, b'is nk'u'j",
      "mya junx, mya b'a'n yolin tuk' xjaal",
      "nim kosb'il, b'is nk'u'j",
      "nim tx'u'j xjaal, mya nwaj",
      "ch'i'n b'a'n, ch'i'n junx",
      "b'is nk'u'j, mya junx",
      "mya nchin tzalaj, mya nwaj xjaal",
      "b'is, mya b'a'n yolin tuk' xjaal",
      "tx'u'j xjaal, mya nwaj",
      "b'is nk'u'j, mya nwaj xjaal",
      "ch'i'n b'a'n, mya b'a'n yolin tuk' xjaal",
      "kosb'il, mya nwaj",
      "nim b'is nk'u'j, mya nwaj xjaal",
      "nim kosb'il, mya junx",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "nwaj ka'yin juntl maj",
      "nwaj ka'yin",
      "nwaj ka'yin ana juntl maj",
      "nwaj ka'yin ana marie juntl maj",
      "nwaj yolin tuk' ana juntl maj",
      "nwaj yolin tuk' ana marie juntl maj",
      "nwaj yolin tuk' juntl maj",
      "nwaj ka'yin alpha-beta juntl maj",
      "nim b'a'n, nwaj ka'yin",
      "nwaj ka'yin marko juntl maj",
      "nwaj yolin tuk' marko juntl maj",
      "mya b'i'n wu'n, pero nwaj ka'yin juntl maj",
      "chjonte, nwaj ka'yin juntl maj",
      "nwaj ka'yin ana nchi'j juntl maj",
      "juntl maj nwaj",
      "nim b'a'n, nwaj ka'yin juntl maj",
      "qo tzalaj, nwaj ka'yin",
      "nwaj ka'yin josé juntl maj",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "mya nwaj ka'yin juntl maj",
      "mya nwaj ka'yin",
      "mya nwaj yolin tuk' juntl maj",
      "mya juntl maj",
      "juntl maj mya nwaj",
      "mya  nwaj ka'yin juntl maj",
      "nim b'a'n, pero mya nwaj ka'yin juntl maj",
      "mya nwaj ka'yin nchi'j juntl maj",
      "mya  nwaj yolin tuk' juntl maj",
      "nim b'a'n, pero mya nwaj ka'yin",
      "mya junx, mya nwaj ka'yin",
      "mya nwaj ka'yin juntl maj nchi'j",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("mya nwaj ka'yin ana juntl maj", ["Ana"]), "mya nwaj ka'yin ana juntl maj").toBe(true);
    expect(againDeclineForCounterpart("mya nwaj ka'yin ana juntl maj", ["Marko"]), "mya nwaj ka'yin ana juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya nwaj ka'yin marko juntl maj", ["Marko"]), "mya nwaj ka'yin marko juntl maj").toBe(true);
    expect(againDeclineForCounterpart("mya nwaj yolin tuk' ana juntl maj", ["Ana"]), "mya nwaj yolin tuk' ana juntl maj").toBe(true);
    expect(againDeclineForCounterpart("mya nwaj ka'yin ana marie juntl maj", ["Ana Marie"]), "mya nwaj ka'yin ana marie juntl maj").toBe(true);
    expect(againDeclineForCounterpart("mya nwaj yolin tuk' ana marie juntl maj", ["Ana Marie"]), "mya nwaj yolin tuk' ana marie juntl maj").toBe(true);
    expect(againDeclineForCounterpart("mya nwaj yolin tuk' ana marie juntl maj", ["Ana"]), "mya nwaj yolin tuk' ana marie juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya nwaj yolin tuk' marko juntl maj", ["Marko"]), "mya nwaj yolin tuk' marko juntl maj").toBe(true);
    expect(againDeclineForCounterpart("mya nwaj yolin tuk' ana juntl maj", ["Marko"]), "mya nwaj yolin tuk' ana juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya nwaj ka'yin josé juntl maj", ["José"]), "mya nwaj ka'yin josé juntl maj").toBe(true);
    expect(againDeclineForCounterpart("mya nwaj ka'yin josé juntl maj", ["Jos"]), "mya nwaj ka'yin josé juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya nwaj ka'yin josé juntl maj", ["José"]), "mya nwaj ka'yin josé juntl maj").toBe(true);
    expect(againDeclineForCounterpart("mya nwaj ka'yin robin juntl maj", ["Robin"]), "mya nwaj ka'yin robin juntl maj").toBe(true);
    expect(againDeclineForCounterpart("mya nwaj ka'yin robin juntl maj", ["Rob"]), "mya nwaj ka'yin robin juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya nwaj ka'yin jon juntl maj", ["Jo"]), "mya nwaj ka'yin jon juntl maj").toBe(false);
    expect(againDeclineForCounterpart("nwaj ka'yin ana juntl maj", ["Ana"]), "nwaj ka'yin ana juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya nwaj ka'yin pelikula juntl maj", ["Ana"]), "mya nwaj ka'yin pelikula juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya nwaj ka'yin witz'in juntl maj", ["Ana"]), "mya nwaj ka'yin witz'in juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya nwaj ka'yin juntl maj", ["Ana"]), "mya nwaj ka'yin juntl maj").toBe(true);
    expect(againDeclineForCounterpart("mya nwaj ka'yin marko juntl maj", ["Ana"]), "mya nwaj ka'yin marko juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya b'i'n wu'n, nwaj ka'yin ana juntl maj", ["Ana"]), "mya b'i'n wu'n, nwaj ka'yin ana juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya nwaj ka'yin alpha-beta juntl maj", ["Alpha-Beta"]), "mya nwaj ka'yin alpha-beta juntl maj").toBe(true);
    expect(againDeclineForCounterpart("mya nwaj ka'yin alpha-beta juntl maj", ["Beta"]), "mya nwaj ka'yin alpha-beta juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya nwaj ka'yin alpha-beta juntl maj", ["Alpha"]), "mya nwaj ka'yin alpha-beta juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya nwaj yolin tuk' alpha-beta juntl maj", ["Alpha-Beta"]), "mya nwaj yolin tuk' alpha-beta juntl maj").toBe(true);
    expect(againDeclineForCounterpart("mya nwaj yolin tuk' alpha-beta juntl maj", ["Beta"]), "mya nwaj yolin tuk' alpha-beta juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya  nwaj ka'yin ana juntl maj", ["Ana"]), "mya  nwaj ka'yin ana juntl maj").toBe(true);
    expect(againDeclineForCounterpart("mya nwaj yolin tuk' witz'in juntl maj", ["Ana"]), "mya nwaj yolin tuk' witz'in juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya nwaj ka'yin ana juntl maj", ["Ana", "Marko"]), "mya nwaj ka'yin ana juntl maj").toBe(true);
    expect(againDeclineForCounterpart("mya nwaj ka'yin ana marie juntl maj", ["Ana"]), "mya nwaj ka'yin ana marie juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya nwaj ka'yin ntzik juntl maj", ["Marko"]), "mya nwaj ka'yin ntzik juntl maj").toBe(false);
    expect(againDeclineForCounterpart("mya nwaj ka'yin ana nchi'j juntl maj", ["Ana"]), "mya nwaj ka'yin ana nchi'j juntl maj").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["chjonte", "neutral", false],
      ["chjonte juntl maj", "neutral", false],
      ["chjonte, nim b'a'n", "positive", false],
      ["mya b'i'n wu'n, nwaj ka'yin juntl maj", "neutral", false],
      ["mya b'i'n wu'n nwaj ka'yin", "neutral", false],
      ["mya b'i'n wu'n, nwaj ka'yin ana juntl maj", "neutral", false],
      ["nwaj ka'yin juntl maj, pero mya b'i'n wu'n", "neutral", false],
      ["mya b'i'n wu'n, pero nwaj ka'yin juntl maj", "neutral", true],
      ["mya b'i'n wu'n, pero nwaj ka'yin ana juntl maj", "neutral", true],
      ["pelikula b'a'n", "neutral", false],
      ["pelikula mya b'a'n", "neutral", false],
      ["pelikula nim b'a'n", "neutral", false],
      ["kape b'a'n", "neutral", false],
      ["kape mya b'a'n", "neutral", false],
      ["wab'j nim b'a'n", "neutral", false],
      ["wab'j mya b'a'n", "neutral", false],
      ["b'itz b'a'n", "neutral", false],
      ["jab' mya b'a'n", "neutral", false],
      ["jaa b'a'n", "neutral", false],
      ["xjaal tuj jaa b'a'n", "neutral", false],
      ["xjaal tuj jaa mya b'a'n", "neutral", false],
      ["b'itz mya b'a'n", "neutral", false],
      ["nwaj kape", "neutral", false],
      ["nwaj pelikula", "neutral", false],
      ["nwaj b'itz", "neutral", false],
      ["mya nwaj kape", "neutral", false],
      ["mya nwaj b'itz", "neutral", false],
      ["mya nwaj wab'j", "neutral", false],
      ["nwaj ka'yin pelikula juntl maj", "neutral", false],
      ["nwaj yolin tuk' b'itz juntl maj", "neutral", false],
      ["nwaj ka'yin witz'in juntl maj", "neutral", false],
      ["nwaj ka'yin ntzik juntl maj", "neutral", false],
      ["mya nwaj ka'yin witz'in juntl maj", "neutral", false],
      ["mya nwaj yolin tuk' witz'in juntl maj", "neutral", false],
      ["mya b'is nk'u'j", "neutral", false],
      ["mya tx'u'j xjaal", "neutral", false],
      ["nchi'j aq'untl", "neutral", false],
      ["nchi'j chin xi tuj jaa", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
