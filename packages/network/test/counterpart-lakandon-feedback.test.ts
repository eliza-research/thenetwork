import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Lakandon counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "jach tsoy",
      "tsoy",
      "tsoy ij korex",
      "tsoy tsikbar yejer winik",
      "jach tsoy tsikbar yejer winik",
      "tsoy in wor",
      "jach tsoy in wor",
      "jach tsoy winik",
      "tsoy winik",
      "baxar winik",
      "jach baxar winik",
      "jach tsoy, tsoy in wor",
      "tsoy ij korex, tsoy tsikbar yejer winik",
      "baxar winik, tsoy in wor",
      "jach tsoy winik, tsoy ij korex",
      "tsoy, jach tsoy",
      "jach tsoy, jach tsoy in wor",
      "tsoy tsikbar yejer winik, baxar winik",
      "jach tsoy winik, tsoy in wor",
      "tsoy in wor, tsoy",
      "jach tsoy in wor, jach tsoy winik",
      "tsoy winik",
      "jach tsoy winik",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "mä' ket",
      "chan ket",
      "mä' tsoy tsikbar yejer winik",
      "mä' tsoy",
      "mä' tsoy winik",
      "mä' uts",
      "k'äs winik",
      "jach k'äs winik",
      "yaj in wor",
      "jach yaj in wor",
      "ak'bir",
      "jach yaj",
      "chan tsoy",
      "yaj",
      "mä' tsoy ij korex",
      "mä' tsoy in wor",
      "mä' tsoy, yaj in wor",
      "mä' ket, mä' tsoy tsikbar yejer winik",
      "jach yaj, yaj in wor",
      "jach k'äs winik, mä' uts",
      "chan tsoy, chan ket",
      "yaj in wor, mä' ket",
      "mä' tsoy in wor, mä' tsoy winik",
      "ak'bir, mä' tsoy tsikbar yejer winik",
      "k'äs winik, mä' uts",
      "yaj in wor, mä' tsoy winik",
      "chan tsoy, mä' tsoy tsikbar yejer winik",
      "yaj, mä' uts",
      "jach yaj in wor, mä' tsoy winik",
      "jach yaj, mä' ket",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ka' wirik",
      "wirik",
      "ka' wirik ana",
      "ka' wirik ana marie",
      "ka' tsikbar yejer ana",
      "ka' tsikbar yejer ana marie",
      "ka' tsikbar yejer",
      "ka' wirik alpha-beta",
      "jach tsoy, wirik",
      "ka' wirik marko",
      "ka' tsikbar yejer marko",
      "mä' wojer, chen ka' wirik",
      "bayo', ka' wirik",
      "ka' tsikbar yejer winik",
      "ka' tsikbar yejer winik",
      "jach tsoy, ka' wirik",
      "tsoy ij korex, wirik",
      "ka' wirik josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "mä' ka' wirik",
      "mä' wirik",
      "mä' ka' tsikbar yejer",
      "mä' ka'",
      "ka' mä' wirik",
      "mä'  ka' wirik",
      "jach tsoy, chen mä' ka' wirik",
      "mä' ka' tsikbar yejer winik",
      "mä'  ka' tsikbar yejer",
      "jach tsoy, chen mä' wirik",
      "mä' ket, mä' wirik",
      "mä' ka' wirik winik",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("mä' ka' wirik ana", ["Ana"]), "mä' ka' wirik ana").toBe(true);
    expect(againDeclineForCounterpart("mä' ka' wirik ana", ["Marko"]), "mä' ka' wirik ana").toBe(false);
    expect(againDeclineForCounterpart("mä' ka' wirik marko", ["Marko"]), "mä' ka' wirik marko").toBe(true);
    expect(againDeclineForCounterpart("mä' ka' tsikbar yejer ana", ["Ana"]), "mä' ka' tsikbar yejer ana").toBe(true);
    expect(againDeclineForCounterpart("mä' ka' wirik ana marie", ["Ana Marie"]), "mä' ka' wirik ana marie").toBe(true);
    expect(againDeclineForCounterpart("mä' ka' tsikbar yejer ana marie", ["Ana Marie"]), "mä' ka' tsikbar yejer ana marie").toBe(true);
    expect(againDeclineForCounterpart("mä' ka' tsikbar yejer ana marie", ["Ana"]), "mä' ka' tsikbar yejer ana marie").toBe(false);
    expect(againDeclineForCounterpart("mä' ka' tsikbar yejer marko", ["Marko"]), "mä' ka' tsikbar yejer marko").toBe(true);
    expect(againDeclineForCounterpart("mä' ka' tsikbar yejer ana", ["Marko"]), "mä' ka' tsikbar yejer ana").toBe(false);
    expect(againDeclineForCounterpart("mä' ka' wirik josé", ["José"]), "mä' ka' wirik josé").toBe(true);
    expect(againDeclineForCounterpart("mä' ka' wirik josé", ["Jos"]), "mä' ka' wirik josé").toBe(false);
    expect(againDeclineForCounterpart("mä' ka' wirik josé", ["José"]), "mä' ka' wirik josé").toBe(true);
    expect(againDeclineForCounterpart("mä' ka' wirik robin", ["Robin"]), "mä' ka' wirik robin").toBe(true);
    expect(againDeclineForCounterpart("mä' ka' wirik robin", ["Rob"]), "mä' ka' wirik robin").toBe(false);
    expect(againDeclineForCounterpart("mä' ka' wirik jon", ["Jo"]), "mä' ka' wirik jon").toBe(false);
    expect(againDeclineForCounterpart("ka' wirik ana", ["Ana"]), "ka' wirik ana").toBe(false);
    expect(againDeclineForCounterpart("mä' ka' wirik bo'oy", ["Ana"]), "mä' ka' wirik bo'oy").toBe(false);
    expect(againDeclineForCounterpart("mä' ka' wirik nä'", ["Ana"]), "mä' ka' wirik nä'").toBe(false);
    expect(againDeclineForCounterpart("mä' ka' wirik", ["Ana"]), "mä' ka' wirik").toBe(true);
    expect(againDeclineForCounterpart("mä' ka' wirik marko", ["Ana"]), "mä' ka' wirik marko").toBe(false);
    expect(againDeclineForCounterpart("mä' wojer, ka' wirik ana", ["Ana"]), "mä' wojer, ka' wirik ana").toBe(false);
    expect(againDeclineForCounterpart("mä' ka' wirik alpha-beta", ["Alpha-Beta"]), "mä' ka' wirik alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("mä' ka' wirik alpha-beta", ["Beta"]), "mä' ka' wirik alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mä' ka' wirik alpha-beta", ["Alpha"]), "mä' ka' wirik alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mä' ka' tsikbar yejer alpha-beta", ["Alpha-Beta"]), "mä' ka' tsikbar yejer alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("mä' ka' tsikbar yejer alpha-beta", ["Beta"]), "mä' ka' tsikbar yejer alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mä'  ka' wirik ana", ["Ana"]), "mä'  ka' wirik ana").toBe(true);
    expect(againDeclineForCounterpart("mä' ka' tsikbar yejer nä'", ["Ana"]), "mä' ka' tsikbar yejer nä'").toBe(false);
    expect(againDeclineForCounterpart("mä' ka' wirik ana", ["Ana", "Marko"]), "mä' ka' wirik ana").toBe(true);
    expect(againDeclineForCounterpart("mä' ka' wirik ana marie", ["Ana"]), "mä' ka' wirik ana marie").toBe(false);
    expect(againDeclineForCounterpart("mä' ka' wirik mäm", ["Marko"]), "mä' ka' wirik mäm").toBe(false);
    expect(againDeclineForCounterpart("mä' ka' tsikbar yejer josé", ["José"]), "mä' ka' tsikbar yejer josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["bayo'", "neutral", false],
      ["ka' bayo'", "neutral", false],
      ["bayo', jach tsoy", "positive", false],
      ["mä' wojer, ka' wirik", "neutral", false],
      ["mä' wojer wirik ana", "neutral", false],
      ["mä' wojer, ka' wirik ana", "neutral", false],
      ["ka' wirik, chen mä' wojer", "neutral", false],
      ["mä' wojer, chen ka' wirik", "neutral", true],
      ["mä' wojer, chen ka' wirik ana", "neutral", true],
      ["bo'oy tsoy", "neutral", false],
      ["bo'oy uts", "neutral", false],
      ["bo'oy mä' tsoy", "neutral", false],
      ["bo'oy jach tsoy", "neutral", false],
      ["waj tsoy", "neutral", false],
      ["waj mä' tsoy", "neutral", false],
      ["ja' jach tsoy", "neutral", false],
      ["ja' mä' tsoy", "neutral", false],
      ["top' tsoy", "neutral", false],
      ["ja' mä' tsoy", "neutral", false],
      ["näj tsoy", "neutral", false],
      ["winik waj näj tsoy", "neutral", false],
      ["winik waj näj mä' tsoy", "neutral", false],
      ["top' mä' tsoy", "neutral", false],
      ["tsoy waj", "neutral", false],
      ["tsoy bo'oy", "neutral", false],
      ["tsoy top'", "neutral", false],
      ["mä' tsoy waj", "neutral", false],
      ["mä' tsoy top'", "neutral", false],
      ["mä' tsoy ja'", "neutral", false],
      ["ka' wirik bo'oy", "neutral", false],
      ["ka' tsikbar yejer top'", "neutral", false],
      ["ka' wirik nä'", "neutral", false],
      ["ka' wirik mäm", "neutral", false],
      ["mä' ka' wirik nä'", "neutral", false],
      ["mä' ka' tsikbar yejer nä'", "neutral", false],
      ["mä' yaj in wor", "neutral", false],
      ["mä' k'äs winik", "neutral", false],
      ["saman beyaj", "neutral", false],
      ["saman ich näj", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
