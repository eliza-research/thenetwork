import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Huastec counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "lej alwa'",
      "alwa'",
      "alwa' i ichich",
      "alwa' kaw k'al inik",
      "lej alwa' kaw k'al inik",
      "alwa' u ichich",
      "lej alwa' u ichich",
      "lej alwa' inik",
      "alwa' inik",
      "kulbel inik",
      "lej kulbel inik",
      "lej alwa', alwa' u ichich",
      "alwa' i ichich, alwa' kaw k'al inik",
      "kulbel inik, alwa' u ichich",
      "lej alwa' inik, alwa' i ichich",
      "alwa', lej alwa'",
      "lej alwa', lej alwa' u ichich",
      "alwa' kaw k'al inik, kulbel inik",
      "lej alwa' inik, alwa' u ichich",
      "alwa' u ichich, alwa'",
      "lej alwa' u ichich, lej alwa' inik",
      "alabel inik",
      "lej alabel inik",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "yab at'ax",
      "ch'ikil at'ax",
      "yab alwa' kaw k'al inik",
      "yab alwa'",
      "yab alwa' inik",
      "yab alabel",
      "tsakul inik",
      "lej tsakul inik",
      "ya'ul u ichich",
      "lej ya'ul u ichich",
      "akal",
      "lej ya'ul",
      "ch'ikil alwa'",
      "ya'ul",
      "yab alwa' i ichich",
      "yab alwa' u ichich",
      "yab alwa', ya'ul u ichich",
      "yab at'ax, yab alwa' kaw k'al inik",
      "lej ya'ul, ya'ul u ichich",
      "lej tsakul inik, yab alabel",
      "ch'ikil alwa', ch'ikil at'ax",
      "ya'ul u ichich, yab at'ax",
      "yab alwa' u ichich, yab alwa' inik",
      "akal, yab alwa' kaw k'al inik",
      "tsakul inik, yab alabel",
      "ya'ul u ichich, yab alwa' inik",
      "ch'ikil alwa', yab alwa' kaw k'al inik",
      "ya'ul, yab alabel",
      "lej ya'ul u ichich, yab alwa' inik",
      "lej ya'ul, yab at'ax",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "tayej tsu'u",
      "tayej tsu'u",
      "tayej tsu'u ana",
      "tayej tsu'u ana marie",
      "tayej kaw k'al ana",
      "tayej kaw k'al ana marie",
      "tayej kaw k'al",
      "tayej tsu'u alpha-beta",
      "lej alwa', tayej tsu'u",
      "tayej tsu'u marko",
      "tayej kaw k'al marko",
      "walam, pero tayej tsu'u",
      "k'aknamal, tayej tsu'u",
      "tayej kaw k'al inik",
      "tayej kaw k'al inik",
      "lej alwa', tayej tsu'u",
      "alwa' i ichich, tayej tsu'u",
      "tayej tsu'u josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "yab tayej tsu'u",
      "yab tsu'u",
      "yab tayej kaw k'al",
      "yab tayej",
      "tayej yab tsu'u",
      "yab  tayej tsu'uuk",
      "lej alwa', pero yab tayej tsu'u",
      "yab tayej kaw k'al inik",
      "yab  tayej kaw k'al",
      "lej alwa', pero yab tsu'u",
      "yab at'ax, yab tsu'u",
      "yab tayej tsu'u inik",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("yab tayej tsu'u ana", ["Ana"]), "yab tayej tsu'u ana").toBe(true);
    expect(againDeclineForCounterpart("yab tayej tsu'u ana", ["Marko"]), "yab tayej tsu'u ana").toBe(false);
    expect(againDeclineForCounterpart("yab tayej tsu'u marko", ["Marko"]), "yab tayej tsu'u marko").toBe(true);
    expect(againDeclineForCounterpart("yab tayej kaw k'al ana", ["Ana"]), "yab tayej kaw k'al ana").toBe(true);
    expect(againDeclineForCounterpart("yab tayej tsu'u ana marie", ["Ana Marie"]), "yab tayej tsu'u ana marie").toBe(true);
    expect(againDeclineForCounterpart("yab tayej kaw k'al ana marie", ["Ana Marie"]), "yab tayej kaw k'al ana marie").toBe(true);
    expect(againDeclineForCounterpart("yab tayej kaw k'al ana marie", ["Ana"]), "yab tayej kaw k'al ana marie").toBe(false);
    expect(againDeclineForCounterpart("yab tayej kaw k'al marko", ["Marko"]), "yab tayej kaw k'al marko").toBe(true);
    expect(againDeclineForCounterpart("yab tayej kaw k'al ana", ["Marko"]), "yab tayej kaw k'al ana").toBe(false);
    expect(againDeclineForCounterpart("yab tayej tsu'u josé", ["José"]), "yab tayej tsu'u josé").toBe(true);
    expect(againDeclineForCounterpart("yab tayej tsu'u josé", ["Jos"]), "yab tayej tsu'u josé").toBe(false);
    expect(againDeclineForCounterpart("yab tayej tsu'u josé", ["José"]), "yab tayej tsu'u josé").toBe(true);
    expect(againDeclineForCounterpart("yab tayej tsu'u robin", ["Robin"]), "yab tayej tsu'u robin").toBe(true);
    expect(againDeclineForCounterpart("yab tayej tsu'u robin", ["Rob"]), "yab tayej tsu'u robin").toBe(false);
    expect(againDeclineForCounterpart("yab tayej tsu'u jon", ["Jo"]), "yab tayej tsu'u jon").toBe(false);
    expect(againDeclineForCounterpart("tayej tsu'u ana", ["Ana"]), "tayej tsu'u ana").toBe(false);
    expect(againDeclineForCounterpart("yab tayej tsu'u dhuch", ["Ana"]), "yab tayej tsu'u dhuch").toBe(false);
    expect(againDeclineForCounterpart("yab tayej tsu'u mim", ["Ana"]), "yab tayej tsu'u mim").toBe(false);
    expect(againDeclineForCounterpart("yab tayej tsu'u", ["Ana"]), "yab tayej tsu'u").toBe(true);
    expect(againDeclineForCounterpart("yab tayej tsu'u marko", ["Ana"]), "yab tayej tsu'u marko").toBe(false);
    expect(againDeclineForCounterpart("walam, tayej tsu'u ana", ["Ana"]), "walam, tayej tsu'u ana").toBe(false);
    expect(againDeclineForCounterpart("yab tayej tsu'u alpha-beta", ["Alpha-Beta"]), "yab tayej tsu'u alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("yab tayej tsu'u alpha-beta", ["Beta"]), "yab tayej tsu'u alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("yab tayej tsu'u alpha-beta", ["Alpha"]), "yab tayej tsu'u alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("yab tayej kaw k'al alpha-beta", ["Alpha-Beta"]), "yab tayej kaw k'al alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("yab tayej kaw k'al alpha-beta", ["Beta"]), "yab tayej kaw k'al alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("yab  tayej tsu'uuk ana", ["Ana"]), "yab  tayej tsu'uuk ana").toBe(true);
    expect(againDeclineForCounterpart("yab tayej kaw k'al mim", ["Ana"]), "yab tayej kaw k'al mim").toBe(false);
    expect(againDeclineForCounterpart("yab tayej tsu'u ana", ["Ana", "Marko"]), "yab tayej tsu'u ana").toBe(true);
    expect(againDeclineForCounterpart("yab tayej tsu'u ana marie", ["Ana"]), "yab tayej tsu'u ana marie").toBe(false);
    expect(againDeclineForCounterpart("yab tayej tsu'u paylom", ["Marko"]), "yab tayej tsu'u paylom").toBe(false);
    expect(againDeclineForCounterpart("yab tayej kaw k'al josé", ["José"]), "yab tayej kaw k'al josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["k'aknamal", "neutral", false],
      ["tayej k'aknamal", "neutral", false],
      ["k'aknamal, lej alwa'", "positive", false],
      ["walam, tayej tsu'u", "neutral", false],
      ["walam tsu'u ana", "neutral", false],
      ["walam, tayej tsu'u ana", "neutral", false],
      ["tayej tsu'u, pero walam", "neutral", false],
      ["walam, pero tayej tsu'u", "neutral", true],
      ["walam, pero tayej tsu'u ana", "neutral", true],
      ["dhuch alwa'", "neutral", false],
      ["dhuch alabel", "neutral", false],
      ["dhuch yab alwa'", "neutral", false],
      ["dhuch lej alwa'", "neutral", false],
      ["k'apnel alwa'", "neutral", false],
      ["k'apnel yab alwa'", "neutral", false],
      ["ja' lej alwa'", "neutral", false],
      ["ja' yab alwa'", "neutral", false],
      ["wits alwa'", "neutral", false],
      ["ja' yab alwa'", "neutral", false],
      ["ataj alwa'", "neutral", false],
      ["inik k'apnel ataj alwa'", "neutral", false],
      ["inik k'apnel ataj yab alwa'", "neutral", false],
      ["wits yab alwa'", "neutral", false],
      ["alwa' k'apnel", "neutral", false],
      ["alwa' dhuch", "neutral", false],
      ["alwa' wits", "neutral", false],
      ["yab alwa' k'apnel", "neutral", false],
      ["yab alwa' wits", "neutral", false],
      ["yab alwa' ja'", "neutral", false],
      ["tayej tsu'u dhuch", "neutral", false],
      ["tayej kaw k'al wits", "neutral", false],
      ["tayej tsu'u mim", "neutral", false],
      ["tayej tsu'u paylom", "neutral", false],
      ["yab tayej tsu'u mim", "neutral", false],
      ["yab tayej kaw k'al mim", "neutral", false],
      ["yab ya'ul u ichich", "neutral", false],
      ["yab tsakul inik", "neutral", false],
      ["kalam t'ojlab", "neutral", false],
      ["kalam ti ataj", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
