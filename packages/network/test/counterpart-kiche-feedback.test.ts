import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("K'iche' counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "sib'alaj utz",
      "utz",
      "ki'kot qak'u'x",
      "utz kintzijon ruk' le winaq",
      "sib'alaj utz kintzijon ruk' le winaq",
      "ki'kot nuk'u'x",
      "sib'alaj ki'kot nuk'u'x",
      "sib'alaj utz le winaq",
      "utz winaq",
      "kinwaj le winaq",
      "sib'alaj kinwaj le winaq",
      "sib'alaj utz, ki'kot nuk'u'x",
      "ki'kot qak'u'x, utz kintzijon ruk' le winaq",
      "kinwaj le winaq, ki'kot nuk'u'x",
      "sib'alaj utz le winaq, ki'kot qak'u'x",
      "utz, sib'alaj utz",
      "sib'alaj utz, sib'alaj ki'kot nuk'u'x",
      "utz kintzijon ruk' le winaq, kinwaj le winaq",
      "sib'alaj utz le winaq, ki'kot nuk'u'x",
      "ki'kot nuk'u'x, utz",
      "sib'alaj ki'kot nuk'u'x, sib'alaj utz le winaq",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "man k'o taj jas junam",
      "xa jub'iq' junam",
      "man utz kintzijon ruk' le winaq taj",
      "man utz taj",
      "man kinwaj taj le winaq",
      "man kinwaj taj",
      "le winaq itzel",
      "le winaq sib'alaj itzel",
      "b'is nuk'u'x",
      "sib'alaj b'is nuk'u'x",
      "b'is",
      "sib'alaj kosib'al",
      "xa jub'iq' utz",
      "kosib'al",
      "man ki'kot qak'u'x taj",
      "man ki'kot nuk'u'x taj",
      "man utz taj, b'is nuk'u'x",
      "man k'o taj jas junam, man utz kintzijon ruk' le winaq taj",
      "sib'alaj kosib'al, b'is nuk'u'x",
      "le winaq sib'alaj itzel, man kinwaj taj",
      "xa jub'iq' utz, xa jub'iq' junam",
      "b'is nuk'u'x, man k'o taj jas junam",
      "man ki'kot nuk'u'x taj, man kinwaj taj le winaq",
      "b'is, man utz kintzijon ruk' le winaq taj",
      "le winaq itzel, man kinwaj taj",
      "b'is nuk'u'x, man kinwaj taj le winaq",
      "xa jub'iq' utz, man utz kintzijon ruk' le winaq taj",
      "kosib'al, man kinwaj taj",
      "sib'alaj b'is nuk'u'x, man kinwaj taj le winaq",
      "sib'alaj kosib'al, man k'o taj jas junam",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "kinwaj kinwil jumul chik",
      "kinwaj kinwil",
      "kinwaj kinwil ana jumul chik",
      "kinwaj kinwil ana marie jumul chik",
      "kinwaj kintzijon ruk' ana jumul chik",
      "kinwaj kintzijon ruk' ana marie jumul chik",
      "kinwaj kintzijon ruk' jumul chik",
      "kinwaj kinwil alpha-beta jumul chik",
      "sib'alaj utz, kinwaj kinwil",
      "kinwaj kinwil marko jumul chik",
      "kinwaj kintzijon ruk' marko jumul chik",
      "man weta'm taj, xane kinwaj kinwil jumul chik",
      "maltyox, kinwaj kinwil jumul chik",
      "kinwaj kinwil ana chwe'q jumul chik",
      "jumul chik kinwaj",
      "sib'alaj utz, kinwaj kinwil jumul chik",
      "ki'kot qak'u'x, kinwaj kinwil",
      "kinwaj kinwil josé jumul chik",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "man kinwaj taj kinwil jumul chik",
      "man kinwaj taj kinwilo",
      "man kinwaj taj kintzijon ruk' jumul chik",
      "man k'o taj jumul chik",
      "jumul chik man kinwaj taj",
      "man  kinwaj taj kinwil jumul chik",
      "sib'alaj utz, xane man kinwaj taj kinwil jumul chik",
      "man kinwaj taj kinwil chwe'q jumul chik",
      "man  kinwaj taj kintzijon ruk' jumul chik",
      "sib'alaj utz, xane man kinwaj taj kinwilo",
      "man k'o taj jas junam, man kinwaj taj kinwilo",
      "man kinwaj taj kinwil jumul chik chwe'q",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("man kinwaj taj kinwil ana jumul chik", ["Ana"]), "man kinwaj taj kinwil ana jumul chik").toBe(true);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil ana jumul chik", ["Marko"]), "man kinwaj taj kinwil ana jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil marko jumul chik", ["Marko"]), "man kinwaj taj kinwil marko jumul chik").toBe(true);
    expect(againDeclineForCounterpart("man kinwaj taj kintzijon ruk' ana jumul chik", ["Ana"]), "man kinwaj taj kintzijon ruk' ana jumul chik").toBe(true);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil ana marie jumul chik", ["Ana Marie"]), "man kinwaj taj kinwil ana marie jumul chik").toBe(true);
    expect(againDeclineForCounterpart("man kinwaj taj kintzijon ruk' ana marie jumul chik", ["Ana Marie"]), "man kinwaj taj kintzijon ruk' ana marie jumul chik").toBe(true);
    expect(againDeclineForCounterpart("man kinwaj taj kintzijon ruk' ana marie jumul chik", ["Ana"]), "man kinwaj taj kintzijon ruk' ana marie jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man kinwaj taj kintzijon ruk' marko jumul chik", ["Marko"]), "man kinwaj taj kintzijon ruk' marko jumul chik").toBe(true);
    expect(againDeclineForCounterpart("man kinwaj taj kintzijon ruk' ana jumul chik", ["Marko"]), "man kinwaj taj kintzijon ruk' ana jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil josé jumul chik", ["José"]), "man kinwaj taj kinwil josé jumul chik").toBe(true);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil josé jumul chik", ["Jos"]), "man kinwaj taj kinwil josé jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil josé jumul chik", ["José"]), "man kinwaj taj kinwil josé jumul chik").toBe(true);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil robin jumul chik", ["Robin"]), "man kinwaj taj kinwil robin jumul chik").toBe(true);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil robin jumul chik", ["Rob"]), "man kinwaj taj kinwil robin jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil jon jumul chik", ["Jo"]), "man kinwaj taj kinwil jon jumul chik").toBe(false);
    expect(againDeclineForCounterpart("kinwaj kinwil ana jumul chik", ["Ana"]), "kinwaj kinwil ana jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil wachib'al jumul chik", ["Ana"]), "man kinwaj taj kinwil wachib'al jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil achalal jumul chik", ["Ana"]), "man kinwaj taj kinwil achalal jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil jumul chik", ["Ana"]), "man kinwaj taj kinwil jumul chik").toBe(true);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil marko jumul chik", ["Ana"]), "man kinwaj taj kinwil marko jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man weta'm taj, kinwaj kinwil ana jumul chik", ["Ana"]), "man weta'm taj, kinwaj kinwil ana jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil alpha-beta jumul chik", ["Alpha-Beta"]), "man kinwaj taj kinwil alpha-beta jumul chik").toBe(true);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil alpha-beta jumul chik", ["Beta"]), "man kinwaj taj kinwil alpha-beta jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil alpha-beta jumul chik", ["Alpha"]), "man kinwaj taj kinwil alpha-beta jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man kinwaj taj kintzijon ruk' alpha-beta jumul chik", ["Alpha-Beta"]), "man kinwaj taj kintzijon ruk' alpha-beta jumul chik").toBe(true);
    expect(againDeclineForCounterpart("man kinwaj taj kintzijon ruk' alpha-beta jumul chik", ["Beta"]), "man kinwaj taj kintzijon ruk' alpha-beta jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man  kinwaj taj kinwil ana jumul chik", ["Ana"]), "man  kinwaj taj kinwil ana jumul chik").toBe(true);
    expect(againDeclineForCounterpart("man kinwaj taj kintzijon ruk' achalal jumul chik", ["Ana"]), "man kinwaj taj kintzijon ruk' achalal jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil ana jumul chik", ["Ana", "Marko"]), "man kinwaj taj kinwil ana jumul chik").toBe(true);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil ana marie jumul chik", ["Ana"]), "man kinwaj taj kinwil ana marie jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil chaq' jumul chik", ["Marko"]), "man kinwaj taj kinwil chaq' jumul chik").toBe(false);
    expect(againDeclineForCounterpart("man kinwaj taj kinwil ana chwe'q jumul chik", ["Ana"]), "man kinwaj taj kinwil ana chwe'q jumul chik").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["maltyox", "neutral", false],
      ["maltyox jumul chik", "neutral", false],
      ["maltyox, sib'alaj utz", "positive", false],
      ["man weta'm taj, kinwaj kinwil jumul chik", "neutral", false],
      ["man sib'alaj weta'm taj kinwaj kinwil", "neutral", false],
      ["man weta'm taj, kinwaj kinwil ana jumul chik", "neutral", false],
      ["kinwaj kinwil jumul chik, xane man weta'm taj", "neutral", false],
      ["man weta'm taj, xane kinwaj kinwil jumul chik", "neutral", true],
      ["man weta'm taj, xane kinwaj kinwil ana jumul chik", "neutral", true],
      ["wachib'al utz", "neutral", false],
      ["wachib'al itzel", "neutral", false],
      ["wachib'al sib'alaj utz", "neutral", false],
      ["kape utz", "neutral", false],
      ["kape itzel", "neutral", false],
      ["wa'im sib'alaj utz", "neutral", false],
      ["wa'im itzel", "neutral", false],
      ["q'ojom utz", "neutral", false],
      ["jab' itzel", "neutral", false],
      ["ja utz", "neutral", false],
      ["winaq pa ja utz", "neutral", false],
      ["winaq pa ja itzel", "neutral", false],
      ["q'ojom itzel", "neutral", false],
      ["kinwaj kape", "neutral", false],
      ["kinwaj wachib'al", "neutral", false],
      ["kinwaj q'ojom", "neutral", false],
      ["man kinwaj taj kape", "neutral", false],
      ["man kinwaj taj q'ojom", "neutral", false],
      ["man kinwaj taj wa'im", "neutral", false],
      ["kinwaj kinwil wachib'al jumul chik", "neutral", false],
      ["kinwaj kintzijon ruk' q'ojom jumul chik", "neutral", false],
      ["kinwaj kinwil achalal jumul chik", "neutral", false],
      ["kinwaj kinwil chaq' jumul chik", "neutral", false],
      ["man kinwaj taj kinwil achalal jumul chik", "neutral", false],
      ["man kinwaj taj kintzijon ruk' achalal jumul chik", "neutral", false],
      ["man b'is nuk'u'x taj", "neutral", false],
      ["le winaq man itzel taj", "neutral", false],
      ["chwe'q chak", "neutral", false],
      ["chwe'q kinb'e pa ja", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
