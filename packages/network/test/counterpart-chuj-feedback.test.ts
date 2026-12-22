import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Chuj counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "te wach'",
      "wach'",
      "wach' kok'ol",
      "wach' lolonel yet' winak",
      "te wach' lolonel yet' winak",
      "wach' ink'ol",
      "te wach' ink'ol",
      "te wach' winak",
      "wach' winak",
      "waj winak",
      "te waj winak",
      "te wach', wach' ink'ol",
      "wach' kok'ol, wach' lolonel yet' winak",
      "waj winak, wach' ink'ol",
      "te wach' winak, wach' kok'ol",
      "wach', te wach'",
      "te wach', te wach' ink'ol",
      "wach' lolonel yet' winak, waj winak",
      "te wach' winak, wach' ink'ol",
      "wach' ink'ol, wach'",
      "te wach' ink'ol, te wach' winak",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "man lajan laj",
      "jab' lajan",
      "man wach' lolonel yet' winak laj",
      "man wach' laj",
      "man waj winak laj",
      "man waj laj",
      "chuk winak",
      "te chuk winak",
      "ya' ink'ol",
      "te ya' ink'ol",
      "ya'taj",
      "te k'umb'al",
      "jab' wach'",
      "k'umb'al",
      "man wach' kok'ol laj",
      "man wach' ink'ol laj",
      "man wach' laj, ya' ink'ol",
      "man lajan laj, man wach' lolonel yet' winak laj",
      "te k'umb'al, ya' ink'ol",
      "te chuk winak, man waj laj",
      "jab' wach', jab' lajan",
      "ya' ink'ol, man lajan laj",
      "man wach' ink'ol laj, man waj winak laj",
      "ya'taj, man wach' lolonel yet' winak laj",
      "chuk winak, man waj laj",
      "ya' ink'ol, man waj winak laj",
      "jab' wach', man wach' lolonel yet' winak laj",
      "k'umb'al, man waj laj",
      "te ya' ink'ol, man waj winak laj",
      "te k'umb'al, man lajan laj",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "waj wil jun'elxo",
      "waj wil",
      "waj wil ana jun'elxo",
      "waj wil ana marie jun'elxo",
      "waj lolonel yet' ana jun'elxo",
      "waj lolonel yet' ana marie jun'elxo",
      "waj lolonel yet' jun'elxo",
      "waj wil alpha-beta jun'elxo",
      "te wach', waj wil",
      "waj wil marko jun'elxo",
      "waj lolonel yet' marko jun'elxo",
      "man wojtak laj, palta waj wil jun'elxo",
      "yuj yosal, waj wil jun'elxo",
      "waj wil ana pax jun'elxo",
      "jun'elxo waj",
      "te wach', waj wil jun'elxo",
      "wach' kok'ol, waj wil",
      "waj wil josé jun'elxo",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "man waj wil jun'elxo laj",
      "man waj wil laj",
      "man waj lolonel yet' jun'elxo laj",
      "man jun'elxo laj",
      "jun'elxo man waj laj",
      "man  waj wil jun'elxo laj",
      "te wach', palta man waj wil jun'elxo laj",
      "man waj wil pax jun'elxo laj",
      "man  waj lolonel yet' jun'elxo laj",
      "te wach', palta man waj wil laj",
      "man lajan laj, man waj wil laj",
      "man waj wil jun'elxo laj pax",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("man waj wil ana jun'elxo laj", ["Ana"]), "man waj wil ana jun'elxo laj").toBe(true);
    expect(againDeclineForCounterpart("man waj wil ana jun'elxo laj", ["Marko"]), "man waj wil ana jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("man waj wil marko jun'elxo laj", ["Marko"]), "man waj wil marko jun'elxo laj").toBe(true);
    expect(againDeclineForCounterpart("man waj lolonel yet' ana jun'elxo laj", ["Ana"]), "man waj lolonel yet' ana jun'elxo laj").toBe(true);
    expect(againDeclineForCounterpart("man waj wil ana marie jun'elxo laj", ["Ana Marie"]), "man waj wil ana marie jun'elxo laj").toBe(true);
    expect(againDeclineForCounterpart("man waj lolonel yet' ana marie jun'elxo laj", ["Ana Marie"]), "man waj lolonel yet' ana marie jun'elxo laj").toBe(true);
    expect(againDeclineForCounterpart("man waj lolonel yet' ana marie jun'elxo laj", ["Ana"]), "man waj lolonel yet' ana marie jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("man waj lolonel yet' marko jun'elxo laj", ["Marko"]), "man waj lolonel yet' marko jun'elxo laj").toBe(true);
    expect(againDeclineForCounterpart("man waj lolonel yet' ana jun'elxo laj", ["Marko"]), "man waj lolonel yet' ana jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("man waj wil josé jun'elxo laj", ["José"]), "man waj wil josé jun'elxo laj").toBe(true);
    expect(againDeclineForCounterpart("man waj wil josé jun'elxo laj", ["Jos"]), "man waj wil josé jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("man waj wil josé jun'elxo laj", ["José"]), "man waj wil josé jun'elxo laj").toBe(true);
    expect(againDeclineForCounterpart("man waj wil robin jun'elxo laj", ["Robin"]), "man waj wil robin jun'elxo laj").toBe(true);
    expect(againDeclineForCounterpart("man waj wil robin jun'elxo laj", ["Rob"]), "man waj wil robin jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("man waj wil jon jun'elxo laj", ["Jo"]), "man waj wil jon jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("waj wil ana jun'elxo", ["Ana"]), "waj wil ana jun'elxo").toBe(false);
    expect(againDeclineForCounterpart("man waj wil pelikula jun'elxo laj", ["Ana"]), "man waj wil pelikula jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("man waj wil innunb'il jun'elxo laj", ["Ana"]), "man waj wil innunb'il jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("man waj wil jun'elxo laj", ["Ana"]), "man waj wil jun'elxo laj").toBe(true);
    expect(againDeclineForCounterpart("man waj wil marko jun'elxo laj", ["Ana"]), "man waj wil marko jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("man wojtak laj, waj wil ana jun'elxo", ["Ana"]), "man wojtak laj, waj wil ana jun'elxo").toBe(false);
    expect(againDeclineForCounterpart("man waj wil alpha-beta jun'elxo laj", ["Alpha-Beta"]), "man waj wil alpha-beta jun'elxo laj").toBe(true);
    expect(againDeclineForCounterpart("man waj wil alpha-beta jun'elxo laj", ["Beta"]), "man waj wil alpha-beta jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("man waj wil alpha-beta jun'elxo laj", ["Alpha"]), "man waj wil alpha-beta jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("man waj lolonel yet' alpha-beta jun'elxo laj", ["Alpha-Beta"]), "man waj lolonel yet' alpha-beta jun'elxo laj").toBe(true);
    expect(againDeclineForCounterpart("man waj lolonel yet' alpha-beta jun'elxo laj", ["Beta"]), "man waj lolonel yet' alpha-beta jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("man  waj wil ana jun'elxo laj", ["Ana"]), "man  waj wil ana jun'elxo laj").toBe(true);
    expect(againDeclineForCounterpart("man waj lolonel yet' innunb'il jun'elxo laj", ["Ana"]), "man waj lolonel yet' innunb'il jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("man waj wil ana jun'elxo laj", ["Ana", "Marko"]), "man waj wil ana jun'elxo laj").toBe(true);
    expect(againDeclineForCounterpart("man waj wil ana marie jun'elxo laj", ["Ana"]), "man waj wil ana marie jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("man waj wil inmamb'il jun'elxo laj", ["Marko"]), "man waj wil inmamb'il jun'elxo laj").toBe(false);
    expect(againDeclineForCounterpart("man waj wil ana pax jun'elxo laj", ["Ana"]), "man waj wil ana pax jun'elxo laj").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["yuj yosal", "neutral", false],
      ["yuj yosal jun'elxo", "neutral", false],
      ["yuj yosal, te wach'", "positive", false],
      ["man wojtak laj, waj wil jun'elxo", "neutral", false],
      ["man wojtak laj waj wil", "neutral", false],
      ["man wojtak laj, waj wil ana jun'elxo", "neutral", false],
      ["waj wil jun'elxo, palta man wojtak laj", "neutral", false],
      ["man wojtak laj, palta waj wil jun'elxo", "neutral", true],
      ["man wojtak laj, palta waj wil ana jun'elxo", "neutral", true],
      ["pelikula wach'", "neutral", false],
      ["pelikula man wach' laj", "neutral", false],
      ["pelikula te wach'", "neutral", false],
      ["kape' wach'", "neutral", false],
      ["kape' man wach' laj", "neutral", false],
      ["wa'il te wach'", "neutral", false],
      ["wa'il man wach' laj", "neutral", false],
      ["son wach'", "neutral", false],
      ["ha' man wach' laj", "neutral", false],
      ["pat wach'", "neutral", false],
      ["winak t'a pat wach'", "neutral", false],
      ["winak t'a pat man wach' laj", "neutral", false],
      ["son man wach' laj", "neutral", false],
      ["waj kape'", "neutral", false],
      ["waj pelikula", "neutral", false],
      ["waj son", "neutral", false],
      ["man waj kape' laj", "neutral", false],
      ["man waj son laj", "neutral", false],
      ["man waj wa'il laj", "neutral", false],
      ["waj wil pelikula jun'elxo", "neutral", false],
      ["waj lolonel yet' son jun'elxo", "neutral", false],
      ["waj wil innunb'il jun'elxo", "neutral", false],
      ["waj wil inmamb'il jun'elxo", "neutral", false],
      ["man waj wil innunb'il jun'elxo laj", "neutral", false],
      ["man waj lolonel yet' innunb'il jun'elxo laj", "neutral", false],
      ["man ya' ink'ol laj", "neutral", false],
      ["man chuk winak laj", "neutral", false],
      ["eka' munlajel", "neutral", false],
      ["eka' tzinb'at t'a pat", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
