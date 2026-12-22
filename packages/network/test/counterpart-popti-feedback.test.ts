import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Popti' counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "kaw watx'",
      "watx'",
      "watx' kok'ul",
      "watx' tzoti' yetoj winaj",
      "kaw watx' tzoti' yetoj winaj",
      "watx' ink'ul",
      "kaw watx' ink'ul",
      "kaw watx' winaj",
      "watx' winaj",
      "chi woche winaj",
      "kaw chi woche winaj",
      "kaw watx', watx' ink'ul",
      "watx' kok'ul, watx' tzoti' yetoj winaj",
      "chi woche winaj, watx' ink'ul",
      "kaw watx' winaj, watx' kok'ul",
      "watx', kaw watx'",
      "kaw watx', kaw watx' ink'ul",
      "watx' tzoti' yetoj winaj, chi woche winaj",
      "kaw watx' winaj, watx' ink'ul",
      "watx' ink'ul, watx'",
      "kaw watx' ink'ul, kaw watx' winaj",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "mach lajan",
      "jab' lajan",
      "mach watx' tzoti' yetoj winaj",
      "mach watx'",
      "mach chi woche winaj",
      "mach chi woche",
      "yob' winaj",
      "kaw yob' winaj",
      "ya' ink'ul",
      "kaw ya' ink'ul",
      "tx'ixaw",
      "kaw k'umb'al",
      "jab' watx'",
      "k'umb'al",
      "mach watx' kok'ul",
      "mach watx' ink'ul",
      "mach watx', ya' ink'ul",
      "mach lajan, mach watx' tzoti' yetoj winaj",
      "kaw k'umb'al, ya' ink'ul",
      "kaw yob' winaj, mach chi woche",
      "jab' watx', jab' lajan",
      "ya' ink'ul, mach lajan",
      "mach watx' ink'ul, mach chi woche winaj",
      "tx'ixaw, mach watx' tzoti' yetoj winaj",
      "yob' winaj, mach chi woche",
      "ya' ink'ul, mach chi woche winaj",
      "jab' watx', mach watx' tzoti' yetoj winaj",
      "k'umb'al, mach chi woche",
      "kaw ya' ink'ul, mach chi woche winaj",
      "kaw k'umb'al, mach lajan",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "chi woche wil hunelxa",
      "chi woche wil",
      "chi woche wil ana hunelxa",
      "chi woche wil ana marie hunelxa",
      "chi woche tzoti' yetoj ana hunelxa",
      "chi woche tzoti' yetoj ana marie hunelxa",
      "chi woche tzoti' yetoj hunelxa",
      "chi woche wil alpha-beta hunelxa",
      "kaw watx', chi woche wil",
      "chi woche wil marko hunelxa",
      "chi woche tzoti' yetoj marko hunelxa",
      "mach wotaj, pero chi woche wil hunelxa",
      "yujwal tyoxh, chi woche wil hunelxa",
      "chi woche wil ana pax hunelxa",
      "hunelxa chi woche",
      "kaw watx', chi woche wil hunelxa",
      "watx' kok'ul, chi woche wil",
      "chi woche wil josé hunelxa",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "mach chi woche wil hunelxa",
      "mach chi woche wil",
      "mach chi woche tzoti' yetoj hunelxa",
      "mach hunelxa",
      "hunelxa mach chi woche",
      "mach  chi woche wil hunelxa",
      "kaw watx', pero mach chi woche wil hunelxa",
      "mach chi woche wil pax hunelxa",
      "mach  chi woche tzoti' yetoj hunelxa",
      "kaw watx', pero mach chi woche wil",
      "mach lajan, mach chi woche wil",
      "mach chi woche wil hunelxa pax",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("mach chi woche wil ana hunelxa", ["Ana"]), "mach chi woche wil ana hunelxa").toBe(true);
    expect(againDeclineForCounterpart("mach chi woche wil ana hunelxa", ["Marko"]), "mach chi woche wil ana hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach chi woche wil marko hunelxa", ["Marko"]), "mach chi woche wil marko hunelxa").toBe(true);
    expect(againDeclineForCounterpart("mach chi woche tzoti' yetoj ana hunelxa", ["Ana"]), "mach chi woche tzoti' yetoj ana hunelxa").toBe(true);
    expect(againDeclineForCounterpart("mach chi woche wil ana marie hunelxa", ["Ana Marie"]), "mach chi woche wil ana marie hunelxa").toBe(true);
    expect(againDeclineForCounterpart("mach chi woche tzoti' yetoj ana marie hunelxa", ["Ana Marie"]), "mach chi woche tzoti' yetoj ana marie hunelxa").toBe(true);
    expect(againDeclineForCounterpart("mach chi woche tzoti' yetoj ana marie hunelxa", ["Ana"]), "mach chi woche tzoti' yetoj ana marie hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach chi woche tzoti' yetoj marko hunelxa", ["Marko"]), "mach chi woche tzoti' yetoj marko hunelxa").toBe(true);
    expect(againDeclineForCounterpart("mach chi woche tzoti' yetoj ana hunelxa", ["Marko"]), "mach chi woche tzoti' yetoj ana hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach chi woche wil josé hunelxa", ["José"]), "mach chi woche wil josé hunelxa").toBe(true);
    expect(againDeclineForCounterpart("mach chi woche wil josé hunelxa", ["Jos"]), "mach chi woche wil josé hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach chi woche wil josé hunelxa", ["José"]), "mach chi woche wil josé hunelxa").toBe(true);
    expect(againDeclineForCounterpart("mach chi woche wil robin hunelxa", ["Robin"]), "mach chi woche wil robin hunelxa").toBe(true);
    expect(againDeclineForCounterpart("mach chi woche wil robin hunelxa", ["Rob"]), "mach chi woche wil robin hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach chi woche wil jon hunelxa", ["Jo"]), "mach chi woche wil jon hunelxa").toBe(false);
    expect(againDeclineForCounterpart("chi woche wil ana hunelxa", ["Ana"]), "chi woche wil ana hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach chi woche wil pelikula hunelxa", ["Ana"]), "mach chi woche wil pelikula hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach chi woche wil intxutx hunelxa", ["Ana"]), "mach chi woche wil intxutx hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach chi woche wil hunelxa", ["Ana"]), "mach chi woche wil hunelxa").toBe(true);
    expect(againDeclineForCounterpart("mach chi woche wil marko hunelxa", ["Ana"]), "mach chi woche wil marko hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach wotaj, chi woche wil ana hunelxa", ["Ana"]), "mach wotaj, chi woche wil ana hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach chi woche wil alpha-beta hunelxa", ["Alpha-Beta"]), "mach chi woche wil alpha-beta hunelxa").toBe(true);
    expect(againDeclineForCounterpart("mach chi woche wil alpha-beta hunelxa", ["Beta"]), "mach chi woche wil alpha-beta hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach chi woche wil alpha-beta hunelxa", ["Alpha"]), "mach chi woche wil alpha-beta hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach chi woche tzoti' yetoj alpha-beta hunelxa", ["Alpha-Beta"]), "mach chi woche tzoti' yetoj alpha-beta hunelxa").toBe(true);
    expect(againDeclineForCounterpart("mach chi woche tzoti' yetoj alpha-beta hunelxa", ["Beta"]), "mach chi woche tzoti' yetoj alpha-beta hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach  chi woche wil ana hunelxa", ["Ana"]), "mach  chi woche wil ana hunelxa").toBe(true);
    expect(againDeclineForCounterpart("mach chi woche tzoti' yetoj intxutx hunelxa", ["Ana"]), "mach chi woche tzoti' yetoj intxutx hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach chi woche wil ana hunelxa", ["Ana", "Marko"]), "mach chi woche wil ana hunelxa").toBe(true);
    expect(againDeclineForCounterpart("mach chi woche wil ana marie hunelxa", ["Ana"]), "mach chi woche wil ana marie hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach chi woche wil inmam hunelxa", ["Marko"]), "mach chi woche wil inmam hunelxa").toBe(false);
    expect(againDeclineForCounterpart("mach chi woche wil ana pax hunelxa", ["Ana"]), "mach chi woche wil ana pax hunelxa").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["yujwal tyoxh", "neutral", false],
      ["yujwal tyoxh hunelxa", "neutral", false],
      ["yujwal tyoxh, kaw watx'", "positive", false],
      ["mach wotaj, chi woche wil hunelxa", "neutral", false],
      ["mach wotaj chi woche wil", "neutral", false],
      ["mach wotaj, chi woche wil ana hunelxa", "neutral", false],
      ["chi woche wil hunelxa, pero mach wotaj", "neutral", false],
      ["mach wotaj, pero chi woche wil hunelxa", "neutral", true],
      ["mach wotaj, pero chi woche wil ana hunelxa", "neutral", true],
      ["pelikula watx'", "neutral", false],
      ["pelikula mach watx'", "neutral", false],
      ["pelikula kaw watx'", "neutral", false],
      ["kape watx'", "neutral", false],
      ["kape mach watx'", "neutral", false],
      ["lohb'e kaw watx'", "neutral", false],
      ["lohb'e mach watx'", "neutral", false],
      ["son watx'", "neutral", false],
      ["ha' mach watx'", "neutral", false],
      ["na watx'", "neutral", false],
      ["winaj yin na watx'", "neutral", false],
      ["winaj yin na mach watx'", "neutral", false],
      ["son mach watx'", "neutral", false],
      ["chi woche kape", "neutral", false],
      ["chi woche pelikula", "neutral", false],
      ["chi woche son", "neutral", false],
      ["mach chi woche kape", "neutral", false],
      ["mach chi woche son", "neutral", false],
      ["mach chi woche lohb'e", "neutral", false],
      ["chi woche wil pelikula hunelxa", "neutral", false],
      ["chi woche tzoti' yetoj son hunelxa", "neutral", false],
      ["chi woche wil intxutx hunelxa", "neutral", false],
      ["chi woche wil inmam hunelxa", "neutral", false],
      ["mach chi woche wil intxutx hunelxa", "neutral", false],
      ["mach chi woche tzoti' yetoj intxutx hunelxa", "neutral", false],
      ["mach ya' ink'ul", "neutral", false],
      ["mach yob' winaj", "neutral", false],
      ["yekal mulnajel", "neutral", false],
      ["yekal chin toj yin na", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
