import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Yucatec Maya counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "jach ma'alob",
      "ma'alob",
      "ki'imak k óol",
      "ma'alob t'aan yéetel le máako'",
      "jach ma'alob t'aan yéetel le máako'",
      "ki'imak in wóol",
      "jach ki'imak in wóol",
      "jach ma'alob le máako'",
      "ma'alob máak",
      "in k'áat le máako'",
      "jach in k'áat le máako'",
      "jach ma'alob, ki'imak in wóol",
      "ki'imak k óol, ma'alob t'aan yéetel le máako'",
      "in k'áat le máako', ki'imak in wóol",
      "jach ma'alob le máako', ki'imak k óol",
      "ma'alob, jach ma'alob",
      "jach ma'alob, jach ki'imak in wóol",
      "ma'alob t'aan yéetel le máako', in k'áat le máako'",
      "jach ma'alob le máako', ki'imak in wóol",
      "ki'imak in wóol, ma'alob",
      "jach ki'imak in wóol, jach ma'alob le máako'",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "mina'an ba'ax jump'éelil",
      "jump'íit ba'ax jump'éelil",
      "ma' ma'alob t'aan yéetel le máako'i'",
      "ma' ma'alobi'",
      "ma' in k'áat le máako'i'",
      "ma' in k'áati'",
      "le máako' k'aas",
      "le máako' jach k'aas",
      "su'utal in wóol",
      "jach su'utal in wóol",
      "su'utal",
      "jach náach in wóol",
      "jump'íit ma'alob",
      "náach in wóol",
      "ma' ki'imak k óoli'",
      "ma' ki'imak in wóoli'",
      "ma' ma'alobi', su'utal in wóol",
      "mina'an ba'ax jump'éelil, ma' ma'alob t'aan yéetel le máako'i'",
      "jach náach in wóol, su'utal in wóol",
      "le máako' jach k'aas, ma' in k'áati'",
      "jump'íit ma'alob, jump'íit ba'ax jump'éelil",
      "su'utal in wóol, mina'an ba'ax jump'éelil",
      "ma' ki'imak in wóoli', ma' in k'áat le máako'i'",
      "su'utal, ma' ma'alob t'aan yéetel le máako'i'",
      "le máako' k'aas, ma' in k'áati'",
      "su'utal in wóol, ma' in k'áat le máako'i'",
      "jump'íit ma'alob, ma' ma'alob t'aan yéetel le máako'i'",
      "náach in wóol, ma' in k'áati'",
      "jach su'utal in wóol, ma' in k'áat le máako'i'",
      "jach náach in wóol, mina'an ba'ax jump'éelil",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "in k'áat in wil tu ka'aten",
      "in k'áat in wil",
      "in k'áat in wil ana tu ka'aten",
      "in k'áat in wil ana marie tu ka'aten",
      "in k'áat in t'aan yéetel ana tu ka'aten",
      "in k'áat in t'aan yéetel ana marie tu ka'aten",
      "in k'áat in t'aan yéetel tu ka'aten",
      "in k'áat in wil alpha-beta tu ka'aten",
      "jach ma'alob, in k'áat in wil",
      "in k'áat in wil marko tu ka'aten",
      "in k'áat in t'aan yéetel marko tu ka'aten",
      "ma' in wojeli', ba'ale' in k'áat in wil tu ka'aten",
      "dios bo'otik, in k'áat in wil tu ka'aten",
      "in k'áat in wil ana sáamal tu ka'aten",
      "tu ka'aten in k'áat",
      "jach ma'alob, in k'áat in wil tu ka'aten",
      "ki'imak k óol, in k'áat in wil",
      "in k'áat in wil josé tu ka'aten",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ma' in k'áat in wil tu ka'ateni'",
      "ma' in k'áat in wili'",
      "ma' in k'áat in t'aan yéetel tu ka'ateni'",
      "mina'an tu ka'aten",
      "tu ka'aten ma' in k'áati'",
      "ma'  in k'áat in wil tu ka'ateni'",
      "jach ma'alob, ba'ale' ma' in k'áat in wil tu ka'ateni'",
      "ma' in k'áat in wil sáamal tu ka'ateni'",
      "ma'  in k'áat in t'aan yéetel tu ka'ateni'",
      "jach ma'alob, ba'ale' ma' in k'áat in wili'",
      "mina'an ba'ax jump'éelil, ma' in k'áat in wili'",
      "ma' in k'áat in wil tu ka'ateni' sáamal",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ma' in k'áat in wil ana tu ka'ateni'", ["Ana"]), "ma' in k'áat in wil ana tu ka'ateni'").toBe(true);
    expect(againDeclineForCounterpart("ma' in k'áat in wil ana tu ka'ateni'", ["Marko"]), "ma' in k'áat in wil ana tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("ma' in k'áat in wil marko tu ka'ateni'", ["Marko"]), "ma' in k'áat in wil marko tu ka'ateni'").toBe(true);
    expect(againDeclineForCounterpart("ma' in k'áat in t'aan yéetel ana tu ka'ateni'", ["Ana"]), "ma' in k'áat in t'aan yéetel ana tu ka'ateni'").toBe(true);
    expect(againDeclineForCounterpart("ma' in k'áat in wil ana marie tu ka'ateni'", ["Ana Marie"]), "ma' in k'áat in wil ana marie tu ka'ateni'").toBe(true);
    expect(againDeclineForCounterpart("ma' in k'áat in t'aan yéetel ana marie tu ka'ateni'", ["Ana Marie"]), "ma' in k'áat in t'aan yéetel ana marie tu ka'ateni'").toBe(true);
    expect(againDeclineForCounterpart("ma' in k'áat in t'aan yéetel ana marie tu ka'ateni'", ["Ana"]), "ma' in k'áat in t'aan yéetel ana marie tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("ma' in k'áat in t'aan yéetel marko tu ka'ateni'", ["Marko"]), "ma' in k'áat in t'aan yéetel marko tu ka'ateni'").toBe(true);
    expect(againDeclineForCounterpart("ma' in k'áat in t'aan yéetel ana tu ka'ateni'", ["Marko"]), "ma' in k'áat in t'aan yéetel ana tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("ma' in k'áat in wil josé tu ka'ateni'", ["José"]), "ma' in k'áat in wil josé tu ka'ateni'").toBe(true);
    expect(againDeclineForCounterpart("ma' in k'áat in wil josé tu ka'ateni'", ["Jos"]), "ma' in k'áat in wil josé tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("ma' in k'áat in wil josé tu ka'ateni'", ["José"]), "ma' in k'áat in wil josé tu ka'ateni'").toBe(true);
    expect(againDeclineForCounterpart("ma' in k'áat in wil robin tu ka'ateni'", ["Robin"]), "ma' in k'áat in wil robin tu ka'ateni'").toBe(true);
    expect(againDeclineForCounterpart("ma' in k'áat in wil robin tu ka'ateni'", ["Rob"]), "ma' in k'áat in wil robin tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("ma' in k'áat in wil jon tu ka'ateni'", ["Jo"]), "ma' in k'áat in wil jon tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("in k'áat in wil ana tu ka'aten", ["Ana"]), "in k'áat in wil ana tu ka'aten").toBe(false);
    expect(againDeclineForCounterpart("ma' in k'áat in wil cine tu ka'ateni'", ["Ana"]), "ma' in k'áat in wil cine tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("ma' in k'áat in wil kiik tu ka'ateni'", ["Ana"]), "ma' in k'áat in wil kiik tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("ma' in k'áat in wil tu ka'ateni'", ["Ana"]), "ma' in k'áat in wil tu ka'ateni'").toBe(true);
    expect(againDeclineForCounterpart("ma' in k'áat in wil marko tu ka'ateni'", ["Ana"]), "ma' in k'áat in wil marko tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("ma' in wojeli', in k'áat in wil ana tu ka'aten", ["Ana"]), "ma' in wojeli', in k'áat in wil ana tu ka'aten").toBe(false);
    expect(againDeclineForCounterpart("ma' in k'áat in wil alpha-beta tu ka'ateni'", ["Alpha-Beta"]), "ma' in k'áat in wil alpha-beta tu ka'ateni'").toBe(true);
    expect(againDeclineForCounterpart("ma' in k'áat in wil alpha-beta tu ka'ateni'", ["Beta"]), "ma' in k'áat in wil alpha-beta tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("ma' in k'áat in wil alpha-beta tu ka'ateni'", ["Alpha"]), "ma' in k'áat in wil alpha-beta tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("ma' in k'áat in t'aan yéetel alpha-beta tu ka'ateni'", ["Alpha-Beta"]), "ma' in k'áat in t'aan yéetel alpha-beta tu ka'ateni'").toBe(true);
    expect(againDeclineForCounterpart("ma' in k'áat in t'aan yéetel alpha-beta tu ka'ateni'", ["Beta"]), "ma' in k'áat in t'aan yéetel alpha-beta tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("ma'  in k'áat in wil ana tu ka'ateni'", ["Ana"]), "ma'  in k'áat in wil ana tu ka'ateni'").toBe(true);
    expect(againDeclineForCounterpart("ma' in k'áat in t'aan yéetel kiik tu ka'ateni'", ["Ana"]), "ma' in k'áat in t'aan yéetel kiik tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("ma' in k'áat in wil ana tu ka'ateni'", ["Ana", "Marko"]), "ma' in k'áat in wil ana tu ka'ateni'").toBe(true);
    expect(againDeclineForCounterpart("ma' in k'áat in wil ana marie tu ka'ateni'", ["Ana"]), "ma' in k'áat in wil ana marie tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("ma' in k'áat in wil suku'un tu ka'ateni'", ["Marko"]), "ma' in k'áat in wil suku'un tu ka'ateni'").toBe(false);
    expect(againDeclineForCounterpart("ma' in k'áat in wil ana sáamal tu ka'ateni'", ["Ana"]), "ma' in k'áat in wil ana sáamal tu ka'ateni'").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["dios bo'otik", "neutral", false],
      ["dios bo'otik tu ka'aten", "neutral", false],
      ["dios bo'otik, jach ma'alob", "positive", false],
      ["ma' in wojeli', in k'áat in wil tu ka'aten", "neutral", false],
      ["ma' jach in wojeli' in k'áat in wil", "neutral", false],
      ["ma' in wojeli', in k'áat in wil ana tu ka'aten", "neutral", false],
      ["in k'áat in wil tu ka'aten, ba'ale' ma' in wojeli'", "neutral", false],
      ["ma' in wojeli', ba'ale' in k'áat in wil tu ka'aten", "neutral", true],
      ["ma' in wojeli', ba'ale' in k'áat in wil ana tu ka'aten", "neutral", true],
      ["cine ma'alob", "neutral", false],
      ["cine k'aas", "neutral", false],
      ["cine jach ma'alob", "neutral", false],
      ["café ma'alob", "neutral", false],
      ["café k'aas", "neutral", false],
      ["janal jach ma'alob", "neutral", false],
      ["janal k'aas", "neutral", false],
      ["paax ma'alob", "neutral", false],
      ["cháak k'aas", "neutral", false],
      ["otoch ma'alob", "neutral", false],
      ["máako'ob otoch ma'alob", "neutral", false],
      ["máako'ob otoch k'aas", "neutral", false],
      ["paax k'aas", "neutral", false],
      ["in k'áat café", "neutral", false],
      ["in k'áat cine", "neutral", false],
      ["in k'áat paax", "neutral", false],
      ["ma' in k'áat caféi'", "neutral", false],
      ["ma' in k'áat paaxi'", "neutral", false],
      ["ma' in k'áat janali'", "neutral", false],
      ["in k'áat in wil cine tu ka'aten", "neutral", false],
      ["in k'áat in t'aan yéetel paax tu ka'aten", "neutral", false],
      ["in k'áat in wil kiik tu ka'aten", "neutral", false],
      ["in k'áat in wil suku'un tu ka'aten", "neutral", false],
      ["ma' in k'áat in wil kiik tu ka'ateni'", "neutral", false],
      ["ma' in k'áat in t'aan yéetel kiik tu ka'ateni'", "neutral", false],
      ["ma' su'utal in wóoli'", "neutral", false],
      ["le máako' ma' k'aasi'", "neutral", false],
      ["sáamal meyaj", "neutral", false],
      ["sáamal in bin otoch", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
