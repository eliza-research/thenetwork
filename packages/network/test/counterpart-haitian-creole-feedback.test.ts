import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Haitian Creole counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "mwen te renmen rankont la", "rankont la te bon anpil",
      "reyinyon an te bon anpil", "konvèsasyon an te bon anpil",
      "sware a te bon anpil", "rankont la te amizan",
      "nou te pase yon bon moman", "nou te ri anpil",
      "mwen te pran plezi anpil", "nou te byen antann nou",
      "nou byen antann nou",
      "nou gen anpil bagay an komen", "li fasil pou pale avè l",
      "li fasil pou pale avèk li", "li janti anpil",
      "li zanmitay", "li komik",
      "mwen te kontan rankontre l", "mwen te santi m alèz",
      "mwen te alèz", "tout bagay te pase byen",
      "mwen renmen l", "mwen te renmen konvèsasyon an",
      "nou te pase yon bon sware", "li te janti anpil",
      "sware a te amizan",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nou pa t gen koneksyon ant nou", "pa t gen koneksyon ant nou",
      "nou pa gen anyen an komen", "nou pa gen anpil bagay an komen",
      "li pa tip mwen", "mwen pa t renmen rankont la",
      "mwen pa renmen l", "rankont la pa t bon",
      "rankont la pa t amizan", "rankont la te annwiyan",
      "konvèsasyon an te annwiyan", "mwen te santi m malalèz",
      "mwen te malalèz", "li te malelve",
      "li pa t polit", "rankont la te terib",
      "anbyans la te dwòl", "pa t gen anyen espesyal",
      "nou pa t byen antann nou", "nou pa byen antann nou",
      "reyinyon an te annwiyan",
      "sware a pa t bon", "li malelve, rankont la te annwiyan",
      "nou pa gen anyen an komen, li pa tip mwen",
      "mwen te malalèz, anbyans la te dwòl",
      "pa t gen anyen espesyal, konvèsasyon an te annwiyan",
      "mwen pa t renmen rankont la, li te malelve",
      "nou pa t byen antann nou, pa t gen anyen espesyal",
      "rankont la te terib, anbyans la te dwòl",
      "nou pa gen anpil bagay an komen, nou pa t byen antann nou",
      "li pa t polit, rankont la pa t bon",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "mwen vle wè l ankò", "mwen vle rankontre l ankò",
      "mwen ta renmen wè l ankò", "ann rankontre ankò",
      "mwen vle wè Ana ankò", "mwen ta renmen rankontre Ana ankò",
      "mwen vle fè sa ankò", "espere nou rankontre ankò",
      "rankont la te bon anpil, mwen vle wè l ankò",
      "mwen vle rankontre Marko ankò", "mwen ta renmen wè Linh ankò",
      "mwen vle rankontre ankò", "ann refè sa",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "mwen pa vle wè l ankò", "mwen pa vle rankontre l ankò",
      "mwen pa ta renmen wè l ankò", "yon sèl fwa, sifi",
      "mwen pa gen plan pou m wè l ankò", "mwen pa vle fè sa ankò",
      "mwen pa  vle  wè l  ankò", "mwen pa vle rankontre ankò",
      "mwen pa ta renmen rankontre l ankò",
      "Mwen pa vle wè l ankò.", "MWEN PA VLE WÈ L ANKÒ.",
      "Mwen pa  vle  wè l  ankò.", "yon sèl fwa sifi",
      "mwen pa gen plan pou m rankontre l ankò",
      "mwen pa vle rankontre l ankò.", "Mwen pa ta renmen wè l ankò.",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("mwen pa vle wè Ana ankò", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mwen pa vle wè Ana ankò", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("mwen pa vle wè Marko ankò", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("mwen pa ta renmen rankontre Ana ankò", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mwen pa vle rankontre Ana ankò", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mwen pa vle wè Linh ankò", ["Linh"])).toBe(true);
    expect(againDeclineForCounterpart("mwen pa ta renmen wè Linh ankò", ["Linh"])).toBe(true);
    expect(againDeclineForCounterpart("mwen pa vle wè Ana ankò", ["Linh"])).toBe(false);
    expect(againDeclineForCounterpart("mwen pa vle wè José ankò", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("mwen pa vle wè José ankò", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("mwen pa vle wè Jose\u0301 ankò", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("mwen pa vle wè Robin ankò", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("mwen pa vle wè Robin ankò", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("mwen pa vle wè Jon ankò", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("mwen vle wè Ana ankò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mwen pa vle gade fim nan ankò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mwen pa vle wè frè m ankò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mwen pa vle wè l ankò", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mwen pa vle wè Marko ankò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mwen pa vle wè Minh ankò", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("mwen pa ta renmen rankontre Minh ankò", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("petèt mwen vle wè Ana ankò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mwen pa vle wè sè m ankò", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["mèsi ankò", "neutral", false],
      ["mèsi anpil", "neutral", false],
      ["mèsi", "neutral", false],
      ["mwen pa sèten si m vle wè l ankò", "neutral", false],
      ["petèt mwen vle wè l ankò", "neutral", false],
      ["petèt mwen vle wè Ana ankò", "neutral", false],
      ["mwen pa sèten si m vle wè Ana ankò", "neutral", false],
      ["petèt mwen ta renmen rankontre Ana ankò", "neutral", false],
      ["mwen vle wè Ana ankò, men mwen pa sèten", "neutral", false],
      ["mwen renmen kafe a", "neutral", false],
      ["mwen renmen manje a", "neutral", false],
      ["mwen renmen mizik la", "neutral", false],
      ["mwen renmen fim nan", "neutral", false],
      ["mwen pa renmen kafe a", "neutral", false],
      ["kafe a, mwen renmen l", "neutral", false],
      ["mizik la, mwen pa renmen l", "neutral", false],
      ["rankont la pa t annwiyan", "neutral", false],
      ["konvèsasyon an pa t annwiyan", "neutral", false],
      ["li pa malelve", "neutral", false],
      ["mwen pa t malalèz", "neutral", false],
      ["rankont la pa t terib", "neutral", false],
      ["fim nan te annwiyan", "neutral", false],
      ["manje a te bon anpil", "neutral", false],
      ["tan an te bèl", "neutral", false],
      ["anplwaye yo te malelve", "neutral", false],
      ["anplwaye yo te janti", "neutral", false],
      ["mwen vle gade fim nan ankò", "neutral", false],
      ["mwen pa vle gade fim nan ankò", "neutral", false],
      ["mwen fatige", "neutral", false],
      ["kafe ankò", "neutral", false],
      ["li ap vini demen", "neutral", false],
      ["mwen pa sèten", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["fim nan te bon anpil", "neutral", false],
      // Present-tense chemistry: praise is not a repeat, and
      // the negated form never falls through to a positive cue.
      ["nou byen antann nou", "positive", false],
      ["nou pa byen antann nou", "negative", false],
      ["chèz la te di", "neutral", false],
      ["it was great, mèsi anpil", "positive", false],
      ["kafe a te bon anpil", "neutral", false],
      ["anbyans la pa t dwòl", "neutral", false],
      ["tan an te terib", "neutral", false],
      ["restoran an te bon anpil", "neutral", false],
      ["kafe a mwen renmen l", "neutral", false],
      ["pete\u0300t mwen vle wè Ana ankò", "neutral", false],
      ["fim nan te dwòl", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
