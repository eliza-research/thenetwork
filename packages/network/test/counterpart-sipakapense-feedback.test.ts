import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Sipakapense counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "k'a utz",
      "utz",
      "utz qanma'",
      "utz yol ruk' achi",
      "k'a utz yol ruk' achi",
      "utz wanma'",
      "k'a utz wanma'",
      "k'a utz achi",
      "utz achi",
      "kwaj achi",
      "k'a kwaj achi",
      "k'a utz, utz wanma'",
      "utz qanma', utz yol ruk' achi",
      "kwaj achi, utz wanma'",
      "k'a utz achi, utz qanma'",
      "utz, k'a utz",
      "k'a utz, k'a utz wanma'",
      "utz yol ruk' achi, kwaj achi",
      "k'a utz achi, utz wanma'",
      "utz wanma', utz",
      "k'a utz wanma', k'a utz achi",
      "q'us achi",
      "k'a q'us achi",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "qal junam",
      "qi'n junam",
      "qal utz yol ruk' achi",
      "qal utz",
      "qal kwaj achi",
      "qal kwaj",
      "etzel achi",
      "k'a etzel achi",
      "b'iis wanma'",
      "k'a b'iis wanma'",
      "k'ix",
      "k'a b'iis",
      "qi'n utz",
      "b'iis",
      "qal utz qanma'",
      "qal utz wanma'",
      "qal utz, b'iis wanma'",
      "qal junam, qal utz yol ruk' achi",
      "k'a b'iis, b'iis wanma'",
      "k'a etzel achi, qal kwaj",
      "qi'n utz, qi'n junam",
      "b'iis wanma', qal junam",
      "qal utz wanma', qal kwaj achi",
      "k'ix, qal utz yol ruk' achi",
      "etzel achi, qal kwaj",
      "b'iis wanma', qal kwaj achi",
      "qi'n utz, qal utz yol ruk' achi",
      "b'iis, qal kwaj",
      "k'a b'iis wanma', qal kwaj achi",
      "k'a b'iis, qal junam",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "kwaj wil chik",
      "kwaj wil",
      "kwaj wil ana chik",
      "kwaj wil ana marie chik",
      "kwaj yol ruk' ana chik",
      "kwaj yol ruk' ana marie chik",
      "kwaj yol ruk' chik",
      "kwaj wil alpha-beta chik",
      "k'a utz, kwaj wil",
      "kwaj wil marko chik",
      "kwaj yol ruk' marko chik",
      "qal weta'm, nu'j kwaj wil chik",
      "mintyox, kwaj wil chik",
      "kwaj yol ruk' achi chik",
      "chik kwaj",
      "k'a utz, kwaj wil chik",
      "utz qanma', kwaj wil",
      "kwaj wil josé chik",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "qal kwaj wil chik",
      "qal kwaj wil",
      "qal kwaj yol ruk' chik",
      "qal chik",
      "chik qal kwaj",
      "qal  kwaj wil chik",
      "k'a utz, nu'j qal kwaj wil chik",
      "qal kwaj yol ruk' achi chik",
      "qal  kwaj yol ruk' chik",
      "k'a utz, nu'j qal kwaj wil",
      "qal junam, qal kwaj wil",
      "qal kwaj wil achi chik",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("qal kwaj wil ana chik", ["Ana"]), "qal kwaj wil ana chik").toBe(true);
    expect(againDeclineForCounterpart("qal kwaj wil ana chik", ["Marko"]), "qal kwaj wil ana chik").toBe(false);
    expect(againDeclineForCounterpart("qal kwaj wil marko chik", ["Marko"]), "qal kwaj wil marko chik").toBe(true);
    expect(againDeclineForCounterpart("qal kwaj yol ruk' ana chik", ["Ana"]), "qal kwaj yol ruk' ana chik").toBe(true);
    expect(againDeclineForCounterpart("qal kwaj wil ana marie chik", ["Ana Marie"]), "qal kwaj wil ana marie chik").toBe(true);
    expect(againDeclineForCounterpart("qal kwaj yol ruk' ana marie chik", ["Ana Marie"]), "qal kwaj yol ruk' ana marie chik").toBe(true);
    expect(againDeclineForCounterpart("qal kwaj yol ruk' ana marie chik", ["Ana"]), "qal kwaj yol ruk' ana marie chik").toBe(false);
    expect(againDeclineForCounterpart("qal kwaj yol ruk' marko chik", ["Marko"]), "qal kwaj yol ruk' marko chik").toBe(true);
    expect(againDeclineForCounterpart("qal kwaj yol ruk' ana chik", ["Marko"]), "qal kwaj yol ruk' ana chik").toBe(false);
    expect(againDeclineForCounterpart("qal kwaj wil josé chik", ["José"]), "qal kwaj wil josé chik").toBe(true);
    expect(againDeclineForCounterpart("qal kwaj wil josé chik", ["Jos"]), "qal kwaj wil josé chik").toBe(false);
    expect(againDeclineForCounterpart("qal kwaj wil josé chik", ["José"]), "qal kwaj wil josé chik").toBe(true);
    expect(againDeclineForCounterpart("qal kwaj wil robin chik", ["Robin"]), "qal kwaj wil robin chik").toBe(true);
    expect(againDeclineForCounterpart("qal kwaj wil robin chik", ["Rob"]), "qal kwaj wil robin chik").toBe(false);
    expect(againDeclineForCounterpart("qal kwaj wil jon chik", ["Jo"]), "qal kwaj wil jon chik").toBe(false);
    expect(againDeclineForCounterpart("kwaj wil ana chik", ["Ana"]), "kwaj wil ana chik").toBe(false);
    expect(againDeclineForCounterpart("qal kwaj wil pelikula chik", ["Ana"]), "qal kwaj wil pelikula chik").toBe(false);
    expect(againDeclineForCounterpart("qal kwaj wil nchuch chik", ["Ana"]), "qal kwaj wil nchuch chik").toBe(false);
    expect(againDeclineForCounterpart("qal kwaj wil chik", ["Ana"]), "qal kwaj wil chik").toBe(true);
    expect(againDeclineForCounterpart("qal kwaj wil marko chik", ["Ana"]), "qal kwaj wil marko chik").toBe(false);
    expect(againDeclineForCounterpart("qal weta'm, kwaj wil ana chik", ["Ana"]), "qal weta'm, kwaj wil ana chik").toBe(false);
    expect(againDeclineForCounterpart("qal kwaj wil alpha-beta chik", ["Alpha-Beta"]), "qal kwaj wil alpha-beta chik").toBe(true);
    expect(againDeclineForCounterpart("qal kwaj wil alpha-beta chik", ["Beta"]), "qal kwaj wil alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("qal kwaj wil alpha-beta chik", ["Alpha"]), "qal kwaj wil alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("qal kwaj yol ruk' alpha-beta chik", ["Alpha-Beta"]), "qal kwaj yol ruk' alpha-beta chik").toBe(true);
    expect(againDeclineForCounterpart("qal kwaj yol ruk' alpha-beta chik", ["Beta"]), "qal kwaj yol ruk' alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("qal  kwaj wil ana chik", ["Ana"]), "qal  kwaj wil ana chik").toBe(true);
    expect(againDeclineForCounterpart("qal kwaj yol ruk' nchuch chik", ["Ana"]), "qal kwaj yol ruk' nchuch chik").toBe(false);
    expect(againDeclineForCounterpart("qal kwaj wil ana chik", ["Ana", "Marko"]), "qal kwaj wil ana chik").toBe(true);
    expect(againDeclineForCounterpart("qal kwaj wil ana marie chik", ["Ana"]), "qal kwaj wil ana marie chik").toBe(false);
    expect(againDeclineForCounterpart("qal kwaj wil naan chik", ["Marko"]), "qal kwaj wil naan chik").toBe(false);
    expect(againDeclineForCounterpart("qal kwaj yol ruk' josé chik", ["José"]), "qal kwaj yol ruk' josé chik").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["mintyox", "neutral", false],
      ["mintyox chik", "neutral", false],
      ["mintyox, k'a utz", "positive", false],
      ["qal weta'm, kwaj wil chik", "neutral", false],
      ["qal weta'm kwaj wil ana", "neutral", false],
      ["qal weta'm, kwaj wil ana chik", "neutral", false],
      ["kwaj wil chik, nu'j qal weta'm", "neutral", false],
      ["qal weta'm, nu'j kwaj wil chik", "neutral", true],
      ["qal weta'm, nu'j kwaj wil ana chik", "neutral", true],
      ["pelikula utz", "neutral", false],
      ["pelikula q'us", "neutral", false],
      ["pelikula qal utz", "neutral", false],
      ["pelikula k'a utz", "neutral", false],
      ["kape utz", "neutral", false],
      ["kape qal utz", "neutral", false],
      ["leej k'a utz", "neutral", false],
      ["leej qal utz", "neutral", false],
      ["qoom utz", "neutral", false],
      ["ya' qal utz", "neutral", false],
      ["jaay utz", "neutral", false],
      ["achi chi jaay utz", "neutral", false],
      ["achi chi jaay qal utz", "neutral", false],
      ["qoom qal utz", "neutral", false],
      ["kwaj kape", "neutral", false],
      ["kwaj pelikula", "neutral", false],
      ["kwaj qoom", "neutral", false],
      ["qal kwaj kape", "neutral", false],
      ["qal kwaj qoom", "neutral", false],
      ["qal kwaj leej", "neutral", false],
      ["kwaj wil pelikula chik", "neutral", false],
      ["kwaj yol ruk' qoom chik", "neutral", false],
      ["kwaj wil nchuch chik", "neutral", false],
      ["kwaj wil naan chik", "neutral", false],
      ["qal kwaj wil nchuch chik", "neutral", false],
      ["qal kwaj yol ruk' nchuch chik", "neutral", false],
      ["qal b'iis wanma'", "neutral", false],
      ["qal etzel achi", "neutral", false],
      ["chwa'q chaak", "neutral", false],
      ["chwa'q in pa jaay", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
