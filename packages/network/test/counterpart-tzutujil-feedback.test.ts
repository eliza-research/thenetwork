import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Tz'utujil counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "sib'alaj utz",
      "utz",
      "ojkiikoti",
      "utz ntzijon ruk' winaq",
      "sib'alaj utz ntzijon ruk' winaq",
      "inkiikoti",
      "sib'alaj inkiikoti",
      "sib'alaj utz winaq",
      "utz winaq",
      "nwaj winaq",
      "sib'alaj nwaj winaq",
      "sib'alaj utz, inkiikoti",
      "ojkiikoti, utz ntzijon ruk' winaq",
      "nwaj winaq, inkiikoti",
      "sib'alaj utz winaq, ojkiikoti",
      "utz, sib'alaj utz",
      "sib'alaj utz, sib'alaj inkiikoti",
      "utz ntzijon ruk' winaq, nwaj winaq",
      "sib'alaj utz winaq, inkiikoti",
      "inkiikoti, utz",
      "sib'alaj inkiikoti, sib'alaj utz winaq",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "man junam ta",
      "ko'ol junam",
      "man utz ta ntzijon ruk' winaq",
      "man utz ta",
      "man nwaj ta winaq",
      "man nwaj ta",
      "oyowal winaq",
      "sib'alaj oyowal winaq",
      "b'is nk'u'x",
      "sib'alaj b'is nk'u'x",
      "b'is",
      "sib'alaj kos",
      "ko'ol utz",
      "kos",
      "man ojkiikoti ta",
      "man inkiikoti ta",
      "man utz ta, b'is nk'u'x",
      "man junam ta, man utz ta ntzijon ruk' winaq",
      "sib'alaj kos, b'is nk'u'x",
      "sib'alaj oyowal winaq, man nwaj ta",
      "ko'ol utz, ko'ol junam",
      "b'is nk'u'x, man junam ta",
      "man inkiikoti ta, man nwaj ta winaq",
      "b'is, man utz ta ntzijon ruk' winaq",
      "oyowal winaq, man nwaj ta",
      "b'is nk'u'x, man nwaj ta winaq",
      "ko'ol utz, man utz ta ntzijon ruk' winaq",
      "kos, man nwaj ta",
      "sib'alaj b'is nk'u'x, man nwaj ta winaq",
      "sib'alaj kos, man junam ta",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "nwaj ntz'et chik",
      "nwaj ntz'et",
      "nwaj ntz'et ana chik",
      "nwaj ntz'et ana marie chik",
      "nwaj ntzijon ruk' ana chik",
      "nwaj ntzijon ruk' ana marie chik",
      "nwaj ntzijon ruk' chik",
      "nwaj ntz'et alpha-beta chik",
      "sib'alaj utz, nwaj ntz'et",
      "nwaj ntz'et marko chik",
      "nwaj ntzijon ruk' marko chik",
      "man weta'am ta, pero nwaj ntz'et chik",
      "maltiox, nwaj ntz'et chik",
      "nwaj ntz'et ana chuwaaq chik",
      "chik nwaj",
      "sib'alaj utz, nwaj ntz'et chik",
      "ojkiikoti, nwaj ntz'et",
      "nwaj ntz'et josé chik",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "man nwaj ta ntz'et chik",
      "man nwaj ta ntz'et",
      "man nwaj ta ntzijon ruk' chik",
      "man chik ta",
      "chik man nwaj ta",
      "man  nwaj ta ntz'et chik",
      "sib'alaj utz, pero man nwaj ta ntz'et chik",
      "man nwaj ta ntz'et chuwaaq chik",
      "man  nwaj ta ntzijon ruk' chik",
      "sib'alaj utz, pero man nwaj ta ntz'et",
      "man junam ta, man nwaj ta ntz'et",
      "man nwaj ta ntz'et chik chuwaaq",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("man nwaj ta ntz'et ana chik", ["Ana"]), "man nwaj ta ntz'et ana chik").toBe(true);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et ana chik", ["Marko"]), "man nwaj ta ntz'et ana chik").toBe(false);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et marko chik", ["Marko"]), "man nwaj ta ntz'et marko chik").toBe(true);
    expect(againDeclineForCounterpart("man nwaj ta ntzijon ruk' ana chik", ["Ana"]), "man nwaj ta ntzijon ruk' ana chik").toBe(true);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et ana marie chik", ["Ana Marie"]), "man nwaj ta ntz'et ana marie chik").toBe(true);
    expect(againDeclineForCounterpart("man nwaj ta ntzijon ruk' ana marie chik", ["Ana Marie"]), "man nwaj ta ntzijon ruk' ana marie chik").toBe(true);
    expect(againDeclineForCounterpart("man nwaj ta ntzijon ruk' ana marie chik", ["Ana"]), "man nwaj ta ntzijon ruk' ana marie chik").toBe(false);
    expect(againDeclineForCounterpart("man nwaj ta ntzijon ruk' marko chik", ["Marko"]), "man nwaj ta ntzijon ruk' marko chik").toBe(true);
    expect(againDeclineForCounterpart("man nwaj ta ntzijon ruk' ana chik", ["Marko"]), "man nwaj ta ntzijon ruk' ana chik").toBe(false);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et josé chik", ["José"]), "man nwaj ta ntz'et josé chik").toBe(true);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et josé chik", ["Jos"]), "man nwaj ta ntz'et josé chik").toBe(false);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et josé chik", ["José"]), "man nwaj ta ntz'et josé chik").toBe(true);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et robin chik", ["Robin"]), "man nwaj ta ntz'et robin chik").toBe(true);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et robin chik", ["Rob"]), "man nwaj ta ntz'et robin chik").toBe(false);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et jon chik", ["Jo"]), "man nwaj ta ntz'et jon chik").toBe(false);
    expect(againDeclineForCounterpart("nwaj ntz'et ana chik", ["Ana"]), "nwaj ntz'et ana chik").toBe(false);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et pelikula chik", ["Ana"]), "man nwaj ta ntz'et pelikula chik").toBe(false);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et nutee' chik", ["Ana"]), "man nwaj ta ntz'et nutee' chik").toBe(false);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et chik", ["Ana"]), "man nwaj ta ntz'et chik").toBe(true);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et marko chik", ["Ana"]), "man nwaj ta ntz'et marko chik").toBe(false);
    expect(againDeclineForCounterpart("man weta'am ta, nwaj ntz'et ana chik", ["Ana"]), "man weta'am ta, nwaj ntz'et ana chik").toBe(false);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et alpha-beta chik", ["Alpha-Beta"]), "man nwaj ta ntz'et alpha-beta chik").toBe(true);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et alpha-beta chik", ["Beta"]), "man nwaj ta ntz'et alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et alpha-beta chik", ["Alpha"]), "man nwaj ta ntz'et alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("man nwaj ta ntzijon ruk' alpha-beta chik", ["Alpha-Beta"]), "man nwaj ta ntzijon ruk' alpha-beta chik").toBe(true);
    expect(againDeclineForCounterpart("man nwaj ta ntzijon ruk' alpha-beta chik", ["Beta"]), "man nwaj ta ntzijon ruk' alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("man  nwaj ta ntz'et ana chik", ["Ana"]), "man  nwaj ta ntz'et ana chik").toBe(true);
    expect(againDeclineForCounterpart("man nwaj ta ntzijon ruk' nutee' chik", ["Ana"]), "man nwaj ta ntzijon ruk' nutee' chik").toBe(false);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et ana chik", ["Ana", "Marko"]), "man nwaj ta ntz'et ana chik").toBe(true);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et ana marie chik", ["Ana"]), "man nwaj ta ntz'et ana marie chik").toBe(false);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et nutaat chik", ["Marko"]), "man nwaj ta ntz'et nutaat chik").toBe(false);
    expect(againDeclineForCounterpart("man nwaj ta ntz'et ana chuwaaq chik", ["Ana"]), "man nwaj ta ntz'et ana chuwaaq chik").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["maltiox", "neutral", false],
      ["maltiox chik", "neutral", false],
      ["maltiox, sib'alaj utz", "positive", false],
      ["man weta'am ta, nwaj ntz'et chik", "neutral", false],
      ["man weta'am ta nwaj ntz'et", "neutral", false],
      ["man weta'am ta, nwaj ntz'et ana chik", "neutral", false],
      ["nwaj ntz'et chik, pero man weta'am ta", "neutral", false],
      ["man weta'am ta, pero nwaj ntz'et chik", "neutral", true],
      ["man weta'am ta, pero nwaj ntz'et ana chik", "neutral", true],
      ["pelikula utz", "neutral", false],
      ["pelikula man utz ta", "neutral", false],
      ["pelikula sib'alaj utz", "neutral", false],
      ["kape utz", "neutral", false],
      ["kape man utz ta", "neutral", false],
      ["wa'iim sib'alaj utz", "neutral", false],
      ["wa'iim man utz ta", "neutral", false],
      ["q'ojom utz", "neutral", false],
      ["jab' man utz ta", "neutral", false],
      ["jaay utz", "neutral", false],
      ["winaq pa jaay utz", "neutral", false],
      ["winaq pa jaay man utz ta", "neutral", false],
      ["q'ojom man utz ta", "neutral", false],
      ["nwaj kape", "neutral", false],
      ["nwaj pelikula", "neutral", false],
      ["nwaj q'ojom", "neutral", false],
      ["man nwaj ta kape", "neutral", false],
      ["man nwaj ta q'ojom", "neutral", false],
      ["man nwaj ta wa'iim", "neutral", false],
      ["nwaj ntz'et pelikula chik", "neutral", false],
      ["nwaj ntzijon ruk' q'ojom chik", "neutral", false],
      ["nwaj ntz'et nutee' chik", "neutral", false],
      ["nwaj ntz'et nutaat chik", "neutral", false],
      ["man nwaj ta ntz'et nutee' chik", "neutral", false],
      ["man nwaj ta ntzijon ruk' nutee' chik", "neutral", false],
      ["man b'is ta nk'u'x", "neutral", false],
      ["man oyowal ta winaq", "neutral", false],
      ["chuwaaq samaaj", "neutral", false],
      ["chuwaaq kinb'e pa jaay", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
