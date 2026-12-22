import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Akatek counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "kawal watx'",
      "watx'",
      "watx' kok'ul",
      "watx' q'ane yetoj winaj",
      "kawal watx' q'ane yetoj winaj",
      "watx' ink'ul",
      "kawal watx' ink'ul",
      "kawal watx' winaj",
      "watx' winaj",
      "chi wochej winaj",
      "kawal chi wochej winaj",
      "kawal watx', watx' ink'ul",
      "watx' kok'ul, watx' q'ane yetoj winaj",
      "chi wochej winaj, watx' ink'ul",
      "kawal watx' winaj, watx' kok'ul",
      "watx', kawal watx'",
      "kawal watx', kawal watx' ink'ul",
      "watx' q'ane yetoj winaj, chi wochej winaj",
      "kawal watx' winaj, watx' ink'ul",
      "watx' ink'ul, watx'",
      "kawal watx' ink'ul, kawal watx' winaj",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "maj lajan",
      "jab'nej lajan",
      "maj watx' q'ane yetoj winaj",
      "maj watx'",
      "k'am chi wochej winaj",
      "k'am chi wochej",
      "yob' winaj",
      "kawal yob' winaj",
      "ya' ink'ul",
      "kawal ya' ink'ul",
      "ya'taj",
      "kawal k'umb'al",
      "jab'nej watx'",
      "k'umb'al",
      "maj watx' kok'ul",
      "maj watx' ink'ul",
      "maj watx', ya' ink'ul",
      "maj lajan, maj watx' q'ane yetoj winaj",
      "kawal k'umb'al, ya' ink'ul",
      "kawal yob' winaj, k'am chi wochej",
      "jab'nej watx', jab'nej lajan",
      "ya' ink'ul, maj lajan",
      "maj watx' ink'ul, k'am chi wochej winaj",
      "ya'taj, maj watx' q'ane yetoj winaj",
      "yob' winaj, k'am chi wochej",
      "ya' ink'ul, k'am chi wochej winaj",
      "jab'nej watx', maj watx' q'ane yetoj winaj",
      "k'umb'al, k'am chi wochej",
      "kawal ya' ink'ul, k'am chi wochej winaj",
      "kawal k'umb'al, maj lajan",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "chi wochej wil junelxa",
      "chi wochej wil",
      "chi wochej wil ana junelxa",
      "chi wochej wil ana marie junelxa",
      "chi wochej q'ane yetoj ana junelxa",
      "chi wochej q'ane yetoj ana marie junelxa",
      "chi wochej q'ane yetoj junelxa",
      "chi wochej wil alpha-beta junelxa",
      "kawal watx', chi wochej wil",
      "chi wochej wil marko junelxa",
      "chi wochej q'ane yetoj marko junelxa",
      "k'am wotaj, pero chi wochej wil junelxa",
      "yujwaltyoxh, chi wochej wil junelxa",
      "chi wochej wil ana wal junelxa",
      "junelxa chi wochej",
      "kawal watx', chi wochej wil junelxa",
      "watx' kok'ul, chi wochej wil",
      "chi wochej wil josé junelxa",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "k'am chi wochej wil junelxa",
      "k'am chi wochej wil",
      "k'am chi wochej q'ane yetoj junelxa",
      "k'am junelxa",
      "junelxa k'am chi wochej",
      "k'am  chi wochej wil junelxa",
      "kawal watx', pero k'am chi wochej wil junelxa",
      "k'am chi wochej wil wal junelxa",
      "k'am  chi wochej q'ane yetoj junelxa",
      "kawal watx', pero k'am chi wochej wil",
      "maj lajan, k'am chi wochej wil",
      "k'am chi wochej wil junelxa wal",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("k'am chi wochej wil ana junelxa", ["Ana"]), "k'am chi wochej wil ana junelxa").toBe(true);
    expect(againDeclineForCounterpart("k'am chi wochej wil ana junelxa", ["Marko"]), "k'am chi wochej wil ana junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am chi wochej wil marko junelxa", ["Marko"]), "k'am chi wochej wil marko junelxa").toBe(true);
    expect(againDeclineForCounterpart("k'am chi wochej q'ane yetoj ana junelxa", ["Ana"]), "k'am chi wochej q'ane yetoj ana junelxa").toBe(true);
    expect(againDeclineForCounterpart("k'am chi wochej wil ana marie junelxa", ["Ana Marie"]), "k'am chi wochej wil ana marie junelxa").toBe(true);
    expect(againDeclineForCounterpart("k'am chi wochej q'ane yetoj ana marie junelxa", ["Ana Marie"]), "k'am chi wochej q'ane yetoj ana marie junelxa").toBe(true);
    expect(againDeclineForCounterpart("k'am chi wochej q'ane yetoj ana marie junelxa", ["Ana"]), "k'am chi wochej q'ane yetoj ana marie junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am chi wochej q'ane yetoj marko junelxa", ["Marko"]), "k'am chi wochej q'ane yetoj marko junelxa").toBe(true);
    expect(againDeclineForCounterpart("k'am chi wochej q'ane yetoj ana junelxa", ["Marko"]), "k'am chi wochej q'ane yetoj ana junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am chi wochej wil josé junelxa", ["José"]), "k'am chi wochej wil josé junelxa").toBe(true);
    expect(againDeclineForCounterpart("k'am chi wochej wil josé junelxa", ["Jos"]), "k'am chi wochej wil josé junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am chi wochej wil josé junelxa", ["José"]), "k'am chi wochej wil josé junelxa").toBe(true);
    expect(againDeclineForCounterpart("k'am chi wochej wil robin junelxa", ["Robin"]), "k'am chi wochej wil robin junelxa").toBe(true);
    expect(againDeclineForCounterpart("k'am chi wochej wil robin junelxa", ["Rob"]), "k'am chi wochej wil robin junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am chi wochej wil jon junelxa", ["Jo"]), "k'am chi wochej wil jon junelxa").toBe(false);
    expect(againDeclineForCounterpart("chi wochej wil ana junelxa", ["Ana"]), "chi wochej wil ana junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am chi wochej wil pelikula junelxa", ["Ana"]), "k'am chi wochej wil pelikula junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am chi wochej wil intxutxe junelxa", ["Ana"]), "k'am chi wochej wil intxutxe junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am chi wochej wil junelxa", ["Ana"]), "k'am chi wochej wil junelxa").toBe(true);
    expect(againDeclineForCounterpart("k'am chi wochej wil marko junelxa", ["Ana"]), "k'am chi wochej wil marko junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am wotaj, chi wochej wil ana junelxa", ["Ana"]), "k'am wotaj, chi wochej wil ana junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am chi wochej wil alpha-beta junelxa", ["Alpha-Beta"]), "k'am chi wochej wil alpha-beta junelxa").toBe(true);
    expect(againDeclineForCounterpart("k'am chi wochej wil alpha-beta junelxa", ["Beta"]), "k'am chi wochej wil alpha-beta junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am chi wochej wil alpha-beta junelxa", ["Alpha"]), "k'am chi wochej wil alpha-beta junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am chi wochej q'ane yetoj alpha-beta junelxa", ["Alpha-Beta"]), "k'am chi wochej q'ane yetoj alpha-beta junelxa").toBe(true);
    expect(againDeclineForCounterpart("k'am chi wochej q'ane yetoj alpha-beta junelxa", ["Beta"]), "k'am chi wochej q'ane yetoj alpha-beta junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am  chi wochej wil ana junelxa", ["Ana"]), "k'am  chi wochej wil ana junelxa").toBe(true);
    expect(againDeclineForCounterpart("k'am chi wochej q'ane yetoj intxutxe junelxa", ["Ana"]), "k'am chi wochej q'ane yetoj intxutxe junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am chi wochej wil ana junelxa", ["Ana", "Marko"]), "k'am chi wochej wil ana junelxa").toBe(true);
    expect(againDeclineForCounterpart("k'am chi wochej wil ana marie junelxa", ["Ana"]), "k'am chi wochej wil ana marie junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am chi wochej wil inmame junelxa", ["Marko"]), "k'am chi wochej wil inmame junelxa").toBe(false);
    expect(againDeclineForCounterpart("k'am chi wochej wil ana wal junelxa", ["Ana"]), "k'am chi wochej wil ana wal junelxa").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["yujwaltyoxh", "neutral", false],
      ["yujwaltyoxh junelxa", "neutral", false],
      ["yujwaltyoxh, kawal watx'", "positive", false],
      ["k'am wotaj, chi wochej wil junelxa", "neutral", false],
      ["k'am wotaj chi wochej wil", "neutral", false],
      ["k'am wotaj, chi wochej wil ana junelxa", "neutral", false],
      ["chi wochej wil junelxa, pero k'am wotaj", "neutral", false],
      ["k'am wotaj, pero chi wochej wil junelxa", "neutral", true],
      ["k'am wotaj, pero chi wochej wil ana junelxa", "neutral", true],
      ["pelikula watx'", "neutral", false],
      ["pelikula maj watx'", "neutral", false],
      ["pelikula kawal watx'", "neutral", false],
      ["kapey watx'", "neutral", false],
      ["kapey maj watx'", "neutral", false],
      ["lob'e kawal watx'", "neutral", false],
      ["lob'e maj watx'", "neutral", false],
      ["son watx'", "neutral", false],
      ["ja' maj watx'", "neutral", false],
      ["naa watx'", "neutral", false],
      ["winaj b'ay naa watx'", "neutral", false],
      ["winaj b'ay naa maj watx'", "neutral", false],
      ["son maj watx'", "neutral", false],
      ["chi wochej kapey", "neutral", false],
      ["chi wochej pelikula", "neutral", false],
      ["chi wochej son", "neutral", false],
      ["k'am chi wochej kapey", "neutral", false],
      ["k'am chi wochej son", "neutral", false],
      ["k'am chi wochej lob'e", "neutral", false],
      ["chi wochej wil pelikula junelxa", "neutral", false],
      ["chi wochej q'ane yetoj son junelxa", "neutral", false],
      ["chi wochej wil intxutxe junelxa", "neutral", false],
      ["chi wochej wil inmame junelxa", "neutral", false],
      ["k'am chi wochej wil intxutxe junelxa", "neutral", false],
      ["k'am chi wochej q'ane yetoj intxutxe junelxa", "neutral", false],
      ["maj ya' ink'ul", "neutral", false],
      ["maj yob' winaj", "neutral", false],
      ["yekal mulna", "neutral", false],
      ["yekal chin toj b'ay naa", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
