import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Ch'orti' counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "me'yra imb'uts'",
      "imb'uts'",
      "imb'uts' kayalma",
      "imb'uts' ojron taka winik",
      "me'yra imb'uts' ojron taka winik",
      "imb'uts' niyalma",
      "me'yra imb'uts' niyalma",
      "me'yra imb'uts' winik",
      "imb'uts' winik",
      "ats'a'y winik",
      "me'yra ats'a'y winik",
      "me'yra imb'uts', imb'uts' niyalma",
      "imb'uts' kayalma, imb'uts' ojron taka winik",
      "ats'a'y winik, imb'uts' niyalma",
      "me'yra imb'uts' winik, imb'uts' kayalma",
      "imb'uts', me'yra imb'uts'",
      "me'yra imb'uts', me'yra imb'uts' niyalma",
      "imb'uts' ojron taka winik, ats'a'y winik",
      "me'yra imb'uts' winik, imb'uts' niyalma",
      "imb'uts' niyalma, imb'uts'",
      "me'yra imb'uts' niyalma, me'yra imb'uts' winik",
      "imb'uts' winik",
      "me'yra imb'uts' winik",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ma'chi ketpa",
      "chuchu' ketpa",
      "ma'chi imb'uts' ojron taka winik",
      "ma'chi imb'uts'",
      "ma'chi imb'uts' winik",
      "ma'chi b'anb'an",
      "mab'amb'an winik",
      "me'yra mab'amb'an winik",
      "k'ux niyalma",
      "me'yra k'ux niyalma",
      "akb'ar",
      "me'yra k'ux",
      "chuchu' imb'uts'",
      "k'ux",
      "ma'chi imb'uts' kayalma",
      "ma'chi imb'uts' niyalma",
      "ma'chi imb'uts', k'ux niyalma",
      "ma'chi ketpa, ma'chi imb'uts' ojron taka winik",
      "me'yra k'ux, k'ux niyalma",
      "me'yra mab'amb'an winik, ma'chi b'anb'an",
      "chuchu' imb'uts', chuchu' ketpa",
      "k'ux niyalma, ma'chi ketpa",
      "ma'chi imb'uts' niyalma, ma'chi imb'uts' winik",
      "akb'ar, ma'chi imb'uts' ojron taka winik",
      "mab'amb'an winik, ma'chi b'anb'an",
      "k'ux niyalma, ma'chi imb'uts' winik",
      "chuchu' imb'uts', ma'chi imb'uts' ojron taka winik",
      "k'ux, ma'chi b'anb'an",
      "me'yra k'ux niyalma, ma'chi imb'uts' winik",
      "me'yra k'ux, ma'chi ketpa",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "sutpa irb'ir",
      "irb'ir",
      "sutpa irb'ir ana",
      "sutpa irb'ir ana marie",
      "sutpa ojron taka ana",
      "sutpa ojron taka ana marie",
      "sutpa ojron taka",
      "sutpa irb'ir alpha-beta",
      "me'yra imb'uts', irb'ir",
      "sutpa irb'ir marko",
      "sutpa ojron taka marko",
      "ma'chi inna'ta, pero sutpa irb'ir",
      "b'at'ar, sutpa irb'ir",
      "sutpa ojron taka winik",
      "sutpa ojron taka winik",
      "me'yra imb'uts', sutpa irb'ir",
      "imb'uts' kayalma, irb'ir",
      "sutpa irb'ir josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ma'chi sutpa irb'ir",
      "ma'chi irb'ir",
      "ma'chi sutpa ojron taka",
      "ma'chi sutpa",
      "sutpa ma'chi irb'ir",
      "ma'chi  sutpa irb'ir",
      "me'yra imb'uts', pero ma'chi sutpa irb'ir",
      "ma'chi sutpa ojron taka winik",
      "ma'chi  sutpa ojron taka",
      "me'yra imb'uts', pero ma'chi irb'ir",
      "ma'chi ketpa, ma'chi irb'ir",
      "ma'chi sutpa irb'ir winik",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir ana", ["Ana"]), "ma'chi sutpa irb'ir ana").toBe(true);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir ana", ["Marko"]), "ma'chi sutpa irb'ir ana").toBe(false);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir marko", ["Marko"]), "ma'chi sutpa irb'ir marko").toBe(true);
    expect(againDeclineForCounterpart("ma'chi sutpa ojron taka ana", ["Ana"]), "ma'chi sutpa ojron taka ana").toBe(true);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir ana marie", ["Ana Marie"]), "ma'chi sutpa irb'ir ana marie").toBe(true);
    expect(againDeclineForCounterpart("ma'chi sutpa ojron taka ana marie", ["Ana Marie"]), "ma'chi sutpa ojron taka ana marie").toBe(true);
    expect(againDeclineForCounterpart("ma'chi sutpa ojron taka ana marie", ["Ana"]), "ma'chi sutpa ojron taka ana marie").toBe(false);
    expect(againDeclineForCounterpart("ma'chi sutpa ojron taka marko", ["Marko"]), "ma'chi sutpa ojron taka marko").toBe(true);
    expect(againDeclineForCounterpart("ma'chi sutpa ojron taka ana", ["Marko"]), "ma'chi sutpa ojron taka ana").toBe(false);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir josé", ["José"]), "ma'chi sutpa irb'ir josé").toBe(true);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir josé", ["Jos"]), "ma'chi sutpa irb'ir josé").toBe(false);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir josé", ["José"]), "ma'chi sutpa irb'ir josé").toBe(true);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir robin", ["Robin"]), "ma'chi sutpa irb'ir robin").toBe(true);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir robin", ["Rob"]), "ma'chi sutpa irb'ir robin").toBe(false);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir jon", ["Jo"]), "ma'chi sutpa irb'ir jon").toBe(false);
    expect(againDeclineForCounterpart("sutpa irb'ir ana", ["Ana"]), "sutpa irb'ir ana").toBe(false);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir jun", ["Ana"]), "ma'chi sutpa irb'ir jun").toBe(false);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir tu'", ["Ana"]), "ma'chi sutpa irb'ir tu'").toBe(false);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir", ["Ana"]), "ma'chi sutpa irb'ir").toBe(true);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir marko", ["Ana"]), "ma'chi sutpa irb'ir marko").toBe(false);
    expect(againDeclineForCounterpart("ma'chi inna'ta, sutpa irb'ir ana", ["Ana"]), "ma'chi inna'ta, sutpa irb'ir ana").toBe(false);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir alpha-beta", ["Alpha-Beta"]), "ma'chi sutpa irb'ir alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir alpha-beta", ["Beta"]), "ma'chi sutpa irb'ir alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir alpha-beta", ["Alpha"]), "ma'chi sutpa irb'ir alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("ma'chi sutpa ojron taka alpha-beta", ["Alpha-Beta"]), "ma'chi sutpa ojron taka alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("ma'chi sutpa ojron taka alpha-beta", ["Beta"]), "ma'chi sutpa ojron taka alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("ma'chi  sutpa irb'ir ana", ["Ana"]), "ma'chi  sutpa irb'ir ana").toBe(true);
    expect(againDeclineForCounterpart("ma'chi sutpa ojron taka tu'", ["Ana"]), "ma'chi sutpa ojron taka tu'").toBe(false);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir ana", ["Ana", "Marko"]), "ma'chi sutpa irb'ir ana").toBe(true);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir ana marie", ["Ana"]), "ma'chi sutpa irb'ir ana marie").toBe(false);
    expect(againDeclineForCounterpart("ma'chi sutpa irb'ir tatanoy", ["Marko"]), "ma'chi sutpa irb'ir tatanoy").toBe(false);
    expect(againDeclineForCounterpart("ma'chi sutpa ojron taka josé", ["José"]), "ma'chi sutpa ojron taka josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["b'at'ar", "neutral", false],
      ["sutpa b'at'ar", "neutral", false],
      ["b'at'ar, me'yra imb'uts'", "positive", false],
      ["ma'chi inna'ta, sutpa irb'ir", "neutral", false],
      ["ma'chi inna'ta irb'ir ana", "neutral", false],
      ["ma'chi inna'ta, sutpa irb'ir ana", "neutral", false],
      ["sutpa irb'ir, pero ma'chi inna'ta", "neutral", false],
      ["ma'chi inna'ta, pero sutpa irb'ir", "neutral", true],
      ["ma'chi inna'ta, pero sutpa irb'ir ana", "neutral", true],
      ["jun imb'uts'", "neutral", false],
      ["jun b'anb'an", "neutral", false],
      ["jun ma'chi imb'uts'", "neutral", false],
      ["jun me'yra imb'uts'", "neutral", false],
      ["pa' imb'uts'", "neutral", false],
      ["pa' ma'chi imb'uts'", "neutral", false],
      ["ja' me'yra imb'uts'", "neutral", false],
      ["ja' ma'chi imb'uts'", "neutral", false],
      ["nichir imb'uts'", "neutral", false],
      ["ja' ma'chi imb'uts'", "neutral", false],
      ["otot imb'uts'", "neutral", false],
      ["winik pa' otot imb'uts'", "neutral", false],
      ["winik pa' otot ma'chi imb'uts'", "neutral", false],
      ["nichir ma'chi imb'uts'", "neutral", false],
      ["imb'uts' pa'", "neutral", false],
      ["imb'uts' jun", "neutral", false],
      ["imb'uts' nichir", "neutral", false],
      ["ma'chi imb'uts' pa'", "neutral", false],
      ["ma'chi imb'uts' nichir", "neutral", false],
      ["ma'chi imb'uts' ja'", "neutral", false],
      ["sutpa irb'ir jun", "neutral", false],
      ["sutpa ojron taka nichir", "neutral", false],
      ["sutpa irb'ir tu'", "neutral", false],
      ["sutpa irb'ir tatanoy", "neutral", false],
      ["ma'chi sutpa irb'ir tu'", "neutral", false],
      ["ma'chi sutpa ojron taka tu'", "neutral", false],
      ["ma'chi k'ux niyalma", "neutral", false],
      ["ma'chi mab'amb'an winik", "neutral", false],
      ["ejk'ar patnar", "neutral", false],
      ["ejk'ar tama otot", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
