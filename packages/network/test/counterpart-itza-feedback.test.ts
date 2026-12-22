import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Itza' counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "jach ma'lo'",
      "ma'lo'",
      "ma'lo' kipusik'al",
      "ma'lo' tzikb'al etel winik",
      "jach ma'lo' tzikb'al etel winik",
      "ma'lo' inpusik'al",
      "jach ma'lo' inpusik'al",
      "jach ma'lo' winik",
      "ma'lo' winik",
      "b'axäl winik",
      "jach b'axäl winik",
      "jach ma'lo', ma'lo' inpusik'al",
      "ma'lo' kipusik'al, ma'lo' tzikb'al etel winik",
      "b'axäl winik, ma'lo' inpusik'al",
      "jach ma'lo' winik, ma'lo' kipusik'al",
      "ma'lo', jach ma'lo'",
      "jach ma'lo', jach ma'lo' inpusik'al",
      "ma'lo' tzikb'al etel winik, b'axäl winik",
      "jach ma'lo' winik, ma'lo' inpusik'al",
      "ma'lo' inpusik'al, ma'lo'",
      "jach ma'lo' inpusik'al, jach ma'lo' winik",
      "ma'lo' winik",
      "jach ma'lo' winik",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ma' ket",
      "junpiit' ket",
      "ma' ma'lo' tzikb'al etel winik",
      "ma' ma'lo'",
      "ma' ma'lo' winik",
      "ma' yutzil",
      "k'ak'as winik",
      "jach k'ak'as winik",
      "'o'tzil inpusik'al",
      "jach 'o'tzil inpusik'al",
      "eek'joch'e'en",
      "jach 'o'tzil",
      "junpiit' ma'lo'",
      "'o'tzil",
      "ma' ma'lo' kipusik'al",
      "ma' ma'lo' inpusik'al",
      "ma' ma'lo', 'o'tzil inpusik'al",
      "ma' ket, ma' ma'lo' tzikb'al etel winik",
      "jach 'o'tzil, 'o'tzil inpusik'al",
      "jach k'ak'as winik, ma' yutzil",
      "junpiit' ma'lo', junpiit' ket",
      "'o'tzil inpusik'al, ma' ket",
      "ma' ma'lo' inpusik'al, ma' ma'lo' winik",
      "eek'joch'e'en, ma' ma'lo' tzikb'al etel winik",
      "k'ak'as winik, ma' yutzil",
      "'o'tzil inpusik'al, ma' ma'lo' winik",
      "junpiit' ma'lo', ma' ma'lo' tzikb'al etel winik",
      "'o'tzil, ma' yutzil",
      "jach 'o'tzil inpusik'al, ma' ma'lo' winik",
      "jach 'o'tzil, ma' ket",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "wil tukaye'",
      "wil",
      "wil ana tukaye'",
      "wil ana marie tukaye'",
      "tzikb'al etel ana tukaye'",
      "tzikb'al etel ana marie tukaye'",
      "tzikb'al etel tukaye'",
      "wil alpha-beta tukaye'",
      "jach ma'lo', wil",
      "wil marko tukaye'",
      "tzikb'al etel marko tukaye'",
      "ma' inwojel, pero wil tukaye'",
      "yoos b'o'tik, wil tukaye'",
      "tzikb'al etel winik tukaye'",
      "tukaye' wil",
      "jach ma'lo', wil tukaye'",
      "ma'lo' kipusik'al, wil",
      "wil josé tukaye'",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ma' wil tukaye'",
      "ma' wil",
      "ma' tzikb'al etel tukaye'",
      "ma' tukaye'",
      "tukaye' ma' wil",
      "ma'  wil tukaye'",
      "jach ma'lo', pero ma' wil tukaye'",
      "ma' tzikb'al etel winik tukaye'",
      "ma'  tzikb'al etel tukaye'",
      "jach ma'lo', pero ma' wil",
      "ma' ket, ma' wil",
      "ma' wil winik tukaye'",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ma' wil ana tukaye'", ["Ana"]), "ma' wil ana tukaye'").toBe(true);
    expect(againDeclineForCounterpart("ma' wil ana tukaye'", ["Marko"]), "ma' wil ana tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' wil marko tukaye'", ["Marko"]), "ma' wil marko tukaye'").toBe(true);
    expect(againDeclineForCounterpart("ma' tzikb'al etel ana tukaye'", ["Ana"]), "ma' tzikb'al etel ana tukaye'").toBe(true);
    expect(againDeclineForCounterpart("ma' wil ana marie tukaye'", ["Ana Marie"]), "ma' wil ana marie tukaye'").toBe(true);
    expect(againDeclineForCounterpart("ma' tzikb'al etel ana marie tukaye'", ["Ana Marie"]), "ma' tzikb'al etel ana marie tukaye'").toBe(true);
    expect(againDeclineForCounterpart("ma' tzikb'al etel ana marie tukaye'", ["Ana"]), "ma' tzikb'al etel ana marie tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' tzikb'al etel marko tukaye'", ["Marko"]), "ma' tzikb'al etel marko tukaye'").toBe(true);
    expect(againDeclineForCounterpart("ma' tzikb'al etel ana tukaye'", ["Marko"]), "ma' tzikb'al etel ana tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' wil josé tukaye'", ["José"]), "ma' wil josé tukaye'").toBe(true);
    expect(againDeclineForCounterpart("ma' wil josé tukaye'", ["Jos"]), "ma' wil josé tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' wil josé tukaye'", ["José"]), "ma' wil josé tukaye'").toBe(true);
    expect(againDeclineForCounterpart("ma' wil robin tukaye'", ["Robin"]), "ma' wil robin tukaye'").toBe(true);
    expect(againDeclineForCounterpart("ma' wil robin tukaye'", ["Rob"]), "ma' wil robin tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' wil jon tukaye'", ["Jo"]), "ma' wil jon tukaye'").toBe(false);
    expect(againDeclineForCounterpart("wil ana tukaye'", ["Ana"]), "wil ana tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' wil b'o'oy tukaye'", ["Ana"]), "ma' wil b'o'oy tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' wil na' tukaye'", ["Ana"]), "ma' wil na' tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' wil tukaye'", ["Ana"]), "ma' wil tukaye'").toBe(true);
    expect(againDeclineForCounterpart("ma' wil marko tukaye'", ["Ana"]), "ma' wil marko tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' inwojel, wil ana tukaye'", ["Ana"]), "ma' inwojel, wil ana tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' wil alpha-beta tukaye'", ["Alpha-Beta"]), "ma' wil alpha-beta tukaye'").toBe(true);
    expect(againDeclineForCounterpart("ma' wil alpha-beta tukaye'", ["Beta"]), "ma' wil alpha-beta tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' wil alpha-beta tukaye'", ["Alpha"]), "ma' wil alpha-beta tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' tzikb'al etel alpha-beta tukaye'", ["Alpha-Beta"]), "ma' tzikb'al etel alpha-beta tukaye'").toBe(true);
    expect(againDeclineForCounterpart("ma' tzikb'al etel alpha-beta tukaye'", ["Beta"]), "ma' tzikb'al etel alpha-beta tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma'  wil ana tukaye'", ["Ana"]), "ma'  wil ana tukaye'").toBe(true);
    expect(againDeclineForCounterpart("ma' tzikb'al etel na' tukaye'", ["Ana"]), "ma' tzikb'al etel na' tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' wil ana tukaye'", ["Ana", "Marko"]), "ma' wil ana tukaye'").toBe(true);
    expect(againDeclineForCounterpart("ma' wil ana marie tukaye'", ["Ana"]), "ma' wil ana marie tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' wil nool tukaye'", ["Marko"]), "ma' wil nool tukaye'").toBe(false);
    expect(againDeclineForCounterpart("ma' tzikb'al etel josé tukaye'", ["José"]), "ma' tzikb'al etel josé tukaye'").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["yoos b'o'tik", "neutral", false],
      ["yoos b'o'tik tukaye'", "neutral", false],
      ["yoos b'o'tik, jach ma'lo'", "positive", false],
      ["ma' inwojel, wil tukaye'", "neutral", false],
      ["ma' inwojel wil ana", "neutral", false],
      ["ma' inwojel, wil ana tukaye'", "neutral", false],
      ["wil tukaye', pero ma' inwojel", "neutral", false],
      ["ma' inwojel, pero wil tukaye'", "neutral", true],
      ["ma' inwojel, pero wil ana tukaye'", "neutral", true],
      ["b'o'oy ma'lo'", "neutral", false],
      ["b'o'oy yutzil", "neutral", false],
      ["b'o'oy ma' ma'lo'", "neutral", false],
      ["b'o'oy jach ma'lo'", "neutral", false],
      ["ich ma'lo'", "neutral", false],
      ["ich ma' ma'lo'", "neutral", false],
      ["ja' jach ma'lo'", "neutral", false],
      ["ja' ma' ma'lo'", "neutral", false],
      ["pax ma'lo'", "neutral", false],
      ["ja' ma' ma'lo'", "neutral", false],
      ["naj ma'lo'", "neutral", false],
      ["winik ti naj ma'lo'", "neutral", false],
      ["winik ti naj ma' ma'lo'", "neutral", false],
      ["pax ma' ma'lo'", "neutral", false],
      ["ma'lo' ich", "neutral", false],
      ["ma'lo' b'o'oy", "neutral", false],
      ["ma'lo' pax", "neutral", false],
      ["ma' ma'lo' ich", "neutral", false],
      ["ma' ma'lo' pax", "neutral", false],
      ["ma' ma'lo' ja'", "neutral", false],
      ["wil b'o'oy tukaye'", "neutral", false],
      ["tzikb'al etel pax tukaye'", "neutral", false],
      ["wil na' tukaye'", "neutral", false],
      ["wil nool tukaye'", "neutral", false],
      ["ma' wil na' tukaye'", "neutral", false],
      ["ma' tzikb'al etel na' tukaye'", "neutral", false],
      ["ma' 'o'tzil inpusik'al", "neutral", false],
      ["ma' k'ak'as winik", "neutral", false],
      ["samal meyaj", "neutral", false],
      ["samal ti naj", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
