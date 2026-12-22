import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Achi counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "lik utz",
      "utz",
      "ki'kot qanima",
      "utz ch'a'teem ruuk' achi",
      "lik utz ch'a'teem ruuk' achi",
      "ki'kot wanima",
      "lik ki'kot wanima",
      "lik utz achi",
      "utz achi",
      "utzilaj achi",
      "lik utzilaj achi",
      "lik utz, ki'kot wanima",
      "ki'kot qanima, utz ch'a'teem ruuk' achi",
      "utzilaj achi, ki'kot wanima",
      "lik utz achi, ki'kot qanima",
      "utz, lik utz",
      "lik utz, lik ki'kot wanima",
      "utz ch'a'teem ruuk' achi, utzilaj achi",
      "lik utz achi, ki'kot wanima",
      "ki'kot wanima, utz",
      "lik ki'kot wanima, lik utz achi",
      "utz winaq",
      "lik utz winaq",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "na junam taj",
      "ch'uti'n junam",
      "na utz ch'a'teem ruuk' achi taj",
      "na utz taj",
      "na utz achi taj",
      "na utzilaj taj",
      "itzel achi",
      "lik itzel achi",
      "b'iis wanima",
      "lik b'iis wanima",
      "k'ax",
      "lik b'iis",
      "ch'uti'n utz",
      "b'iis",
      "na ki'kot qanima taj",
      "na ki'kot wanima taj",
      "na utz taj, b'iis wanima",
      "na junam taj, na utz ch'a'teem ruuk' achi taj",
      "lik b'iis, b'iis wanima",
      "lik itzel achi, na utzilaj taj",
      "ch'uti'n utz, ch'uti'n junam",
      "b'iis wanima, na junam taj",
      "na ki'kot wanima taj, na utz achi taj",
      "k'ax, na utz ch'a'teem ruuk' achi taj",
      "itzel achi, na utzilaj taj",
      "b'iis wanima, na utz achi taj",
      "ch'uti'n utz, na utz ch'a'teem ruuk' achi taj",
      "b'iis, na utzilaj taj",
      "lik b'iis wanima, na utz achi taj",
      "lik b'iis, na junam taj",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "wil chik",
      "wil",
      "wil ana chik",
      "wil ana marie chik",
      "ch'a'teem ruuk' ana chik",
      "ch'a'teem ruuk' ana marie chik",
      "ch'a'teem ruuk' chik",
      "wil alpha-beta chik",
      "lik utz, wil",
      "wil marko chik",
      "ch'a'teem ruuk' marko chik",
      "na weta'm taj, pero wil chik",
      "maltyox, wil chik",
      "ch'a'teem ruuk' achi chik",
      "chik wil",
      "lik utz, wil chik",
      "ki'kot qanima, wil",
      "wil josé chik",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "na wil chik taj",
      "na wil taj",
      "na ch'a'teem ruuk' chik taj",
      "na chik taj",
      "chik na wil taj",
      "na  wil chik taj",
      "lik utz, pero na wil chik taj",
      "na ch'a'teem ruuk' achi chik taj",
      "na  ch'a'teem ruuk' chik taj",
      "lik utz, pero na wil taj",
      "na junam taj, na wil taj",
      "na wil achi chik taj",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("na wil ana chik taj", ["Ana"]), "na wil ana chik taj").toBe(true);
    expect(againDeclineForCounterpart("na wil ana chik taj", ["Marko"]), "na wil ana chik taj").toBe(false);
    expect(againDeclineForCounterpart("na wil marko chik taj", ["Marko"]), "na wil marko chik taj").toBe(true);
    expect(againDeclineForCounterpart("na ch'a'teem ruuk' ana chik taj", ["Ana"]), "na ch'a'teem ruuk' ana chik taj").toBe(true);
    expect(againDeclineForCounterpart("na wil ana marie chik taj", ["Ana Marie"]), "na wil ana marie chik taj").toBe(true);
    expect(againDeclineForCounterpart("na ch'a'teem ruuk' ana marie chik taj", ["Ana Marie"]), "na ch'a'teem ruuk' ana marie chik taj").toBe(true);
    expect(againDeclineForCounterpart("na ch'a'teem ruuk' ana marie chik taj", ["Ana"]), "na ch'a'teem ruuk' ana marie chik taj").toBe(false);
    expect(againDeclineForCounterpart("na ch'a'teem ruuk' marko chik taj", ["Marko"]), "na ch'a'teem ruuk' marko chik taj").toBe(true);
    expect(againDeclineForCounterpart("na ch'a'teem ruuk' ana chik taj", ["Marko"]), "na ch'a'teem ruuk' ana chik taj").toBe(false);
    expect(againDeclineForCounterpart("na wil josé chik taj", ["José"]), "na wil josé chik taj").toBe(true);
    expect(againDeclineForCounterpart("na wil josé chik taj", ["Jos"]), "na wil josé chik taj").toBe(false);
    expect(againDeclineForCounterpart("na wil taj josé chik", ["José"]), "na wil taj josé chik").toBe(true);
    expect(againDeclineForCounterpart("na wil robin chik taj", ["Robin"]), "na wil robin chik taj").toBe(true);
    expect(againDeclineForCounterpart("na wil robin chik taj", ["Rob"]), "na wil robin chik taj").toBe(false);
    expect(againDeclineForCounterpart("na wil jon chik taj", ["Jo"]), "na wil jon chik taj").toBe(false);
    expect(againDeclineForCounterpart("wil ana chik", ["Ana"]), "wil ana chik").toBe(false);
    expect(againDeclineForCounterpart("na wil pelikula chik taj", ["Ana"]), "na wil pelikula chik taj").toBe(false);
    expect(againDeclineForCounterpart("na wil naan chik taj", ["Ana"]), "na wil naan chik taj").toBe(false);
    expect(againDeclineForCounterpart("na wil chik taj", ["Ana"]), "na wil chik taj").toBe(true);
    expect(againDeclineForCounterpart("na wil marko chik taj", ["Ana"]), "na wil marko chik taj").toBe(false);
    expect(againDeclineForCounterpart("na weta'm taj, wil ana chik", ["Ana"]), "na weta'm taj, wil ana chik").toBe(false);
    expect(againDeclineForCounterpart("na wil alpha-beta chik taj", ["Alpha-Beta"]), "na wil alpha-beta chik taj").toBe(true);
    expect(againDeclineForCounterpart("na wil alpha-beta chik taj", ["Beta"]), "na wil alpha-beta chik taj").toBe(false);
    expect(againDeclineForCounterpart("na wil alpha-beta chik taj", ["Alpha"]), "na wil alpha-beta chik taj").toBe(false);
    expect(againDeclineForCounterpart("na ch'a'teem ruuk' alpha-beta chik taj", ["Alpha-Beta"]), "na ch'a'teem ruuk' alpha-beta chik taj").toBe(true);
    expect(againDeclineForCounterpart("na ch'a'teem ruuk' alpha-beta chik taj", ["Beta"]), "na ch'a'teem ruuk' alpha-beta chik taj").toBe(false);
    expect(againDeclineForCounterpart("na  wil ana chik taj", ["Ana"]), "na  wil ana chik taj").toBe(true);
    expect(againDeclineForCounterpart("na ch'a'teem ruuk' naan chik taj", ["Ana"]), "na ch'a'teem ruuk' naan chik taj").toBe(false);
    expect(againDeclineForCounterpart("na wil ana chik taj", ["Ana", "Marko"]), "na wil ana chik taj").toBe(true);
    expect(againDeclineForCounterpart("na wil ana marie chik taj", ["Ana"]), "na wil ana marie chik taj").toBe(false);
    expect(againDeclineForCounterpart("na wil maam chik taj", ["Marko"]), "na wil maam chik taj").toBe(false);
    expect(againDeclineForCounterpart("na ch'a'teem ruuk' josé chik taj", ["José"]), "na ch'a'teem ruuk' josé chik taj").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["maltyox", "neutral", false],
      ["maltyox chik", "neutral", false],
      ["maltyox, lik utz", "positive", false],
      ["na weta'm taj, wil chik", "neutral", false],
      ["na weta'm taj wil ana", "neutral", false],
      ["na weta'm taj, wil ana chik", "neutral", false],
      ["wil chik, pero na weta'm taj", "neutral", false],
      ["na weta'm taj, pero wil chik", "neutral", true],
      ["na weta'm taj, pero wil ana chik", "neutral", true],
      ["pelikula utz", "neutral", false],
      ["pelikula utzilaj", "neutral", false],
      ["pelikula na utz taj", "neutral", false],
      ["pelikula lik utz", "neutral", false],
      ["kape utz", "neutral", false],
      ["kape na utz taj", "neutral", false],
      ["oj lik utz", "neutral", false],
      ["oj na utz taj", "neutral", false],
      ["ojoom utz", "neutral", false],
      ["ya' na utz taj", "neutral", false],
      ["ja utz", "neutral", false],
      ["achi pa ja utz", "neutral", false],
      ["achi pa ja na utz taj", "neutral", false],
      ["ojoom na utz taj", "neutral", false],
      ["utz kape", "neutral", false],
      ["utz pelikula", "neutral", false],
      ["utz ojoom", "neutral", false],
      ["na utz kape taj", "neutral", false],
      ["na utz ojoom taj", "neutral", false],
      ["na utz oj taj", "neutral", false],
      ["wil pelikula chik", "neutral", false],
      ["ch'a'teem ruuk' ojoom chik", "neutral", false],
      ["wil naan chik", "neutral", false],
      ["wil maam chik", "neutral", false],
      ["na wil naan chik taj", "neutral", false],
      ["na ch'a'teem ruuk' naan chik taj", "neutral", false],
      ["na b'iis wanima taj", "neutral", false],
      ["na itzel achi taj", "neutral", false],
      ["chwa'q chaak", "neutral", false],
      ["chwa'q pa ja", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
