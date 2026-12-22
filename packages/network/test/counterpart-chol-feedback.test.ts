import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Ch'ol counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "ñoj uts'at",
      "uts'at",
      "uts'at lakpusik'al",
      "uts'at ty'añ yik'oty winik",
      "ñoj uts'at ty'añ yik'oty winik",
      "uts'at kpusik'al",
      "ñoj uts'at kpusik'al",
      "ñoj uts'at winik",
      "uts'at winik",
      "tijikña winik",
      "ñoj tijikña winik",
      "ñoj uts'at, uts'at kpusik'al",
      "uts'at lakpusik'al, uts'at ty'añ yik'oty winik",
      "tijikña winik, uts'at kpusik'al",
      "ñoj uts'at winik, uts'at lakpusik'al",
      "uts'at, ñoj uts'at",
      "ñoj uts'at, ñoj uts'at kpusik'al",
      "uts'at ty'añ yik'oty winik, tijikña winik",
      "ñoj uts'at winik, uts'at kpusik'al",
      "uts'at kpusik'al, uts'at",
      "ñoj uts'at kpusik'al, ñoj uts'at winik",
      "uts'at winik",
      "ñoj uts'at winik",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "mach käjlel",
      "ch'och'ok käjlel",
      "mach uts'at ty'añ yik'oty winik",
      "mach uts'at",
      "mach uts'at winik",
      "mach weñ",
      "jontol winik",
      "ñoj jontol winik",
      "wokol kpusik'al",
      "ñoj wokol kpusik'al",
      "ak'lel",
      "ñoj wokol",
      "ch'och'ok uts'at",
      "wokol",
      "mach uts'at lakpusik'al",
      "mach uts'at kpusik'al",
      "mach uts'at, wokol kpusik'al",
      "mach käjlel, mach uts'at ty'añ yik'oty winik",
      "ñoj wokol, wokol kpusik'al",
      "ñoj jontol winik, mach weñ",
      "ch'och'ok uts'at, ch'och'ok käjlel",
      "wokol kpusik'al, mach käjlel",
      "mach uts'at kpusik'al, mach uts'at winik",
      "ak'lel, mach uts'at ty'añ yik'oty winik",
      "jontol winik, mach weñ",
      "wokol kpusik'al, mach uts'at winik",
      "ch'och'ok uts'at, mach uts'at ty'añ yik'oty winik",
      "wokol, mach weñ",
      "ñoj wokol kpusik'al, mach uts'at winik",
      "ñoj wokol, mach käjlel",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "yambäj k'el",
      "k'el",
      "yambäj k'el ana",
      "yambäj k'el ana marie",
      "yambäj ty'añ yik'oty ana",
      "yambäj ty'añ yik'oty ana marie",
      "yambäj ty'añ yik'oty",
      "yambäj k'el alpha-beta",
      "ñoj uts'at, k'el",
      "yambäj k'el marko",
      "yambäj ty'añ yik'oty marko",
      "mach käñ, pero yambäj k'el",
      "wokolix, yambäj k'el",
      "yambäj ty'añ yik'oty winik",
      "yambäj ty'añ yik'oty winik",
      "ñoj uts'at, yambäj k'el",
      "uts'at lakpusik'al, k'el",
      "yambäj k'el josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "mach yambäj k'el",
      "mach k'el",
      "mach yambäj ty'añ yik'oty",
      "mach yambäj",
      "yambäj mach k'el",
      "mach  yambäj k'el",
      "ñoj uts'at, pero mach yambäj k'el",
      "mach yambäj ty'añ yik'oty winik",
      "mach  yambäj ty'añ yik'oty",
      "ñoj uts'at, pero mach k'el",
      "mach käjlel, mach k'el",
      "mach yambäj k'el winik",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("mach yambäj k'el ana", ["Ana"]), "mach yambäj k'el ana").toBe(true);
    expect(againDeclineForCounterpart("mach yambäj k'el ana", ["Marko"]), "mach yambäj k'el ana").toBe(false);
    expect(againDeclineForCounterpart("mach yambäj k'el marko", ["Marko"]), "mach yambäj k'el marko").toBe(true);
    expect(againDeclineForCounterpart("mach yambäj ty'añ yik'oty ana", ["Ana"]), "mach yambäj ty'añ yik'oty ana").toBe(true);
    expect(againDeclineForCounterpart("mach yambäj k'el ana marie", ["Ana Marie"]), "mach yambäj k'el ana marie").toBe(true);
    expect(againDeclineForCounterpart("mach yambäj ty'añ yik'oty ana marie", ["Ana Marie"]), "mach yambäj ty'añ yik'oty ana marie").toBe(true);
    expect(againDeclineForCounterpart("mach yambäj ty'añ yik'oty ana marie", ["Ana"]), "mach yambäj ty'añ yik'oty ana marie").toBe(false);
    expect(againDeclineForCounterpart("mach yambäj ty'añ yik'oty marko", ["Marko"]), "mach yambäj ty'añ yik'oty marko").toBe(true);
    expect(againDeclineForCounterpart("mach yambäj ty'añ yik'oty ana", ["Marko"]), "mach yambäj ty'añ yik'oty ana").toBe(false);
    expect(againDeclineForCounterpart("mach yambäj k'el josé", ["José"]), "mach yambäj k'el josé").toBe(true);
    expect(againDeclineForCounterpart("mach yambäj k'el josé", ["Jos"]), "mach yambäj k'el josé").toBe(false);
    expect(againDeclineForCounterpart("mach yambäj k'el josé", ["José"]), "mach yambäj k'el josé").toBe(true);
    expect(againDeclineForCounterpart("mach yambäj k'el robin", ["Robin"]), "mach yambäj k'el robin").toBe(true);
    expect(againDeclineForCounterpart("mach yambäj k'el robin", ["Rob"]), "mach yambäj k'el robin").toBe(false);
    expect(againDeclineForCounterpart("mach yambäj k'el jon", ["Jo"]), "mach yambäj k'el jon").toBe(false);
    expect(againDeclineForCounterpart("yambäj k'el ana", ["Ana"]), "yambäj k'el ana").toBe(false);
    expect(againDeclineForCounterpart("mach yambäj k'el juñ", ["Ana"]), "mach yambäj k'el juñ").toBe(false);
    expect(againDeclineForCounterpart("mach yambäj k'el ña'", ["Ana"]), "mach yambäj k'el ña'").toBe(false);
    expect(againDeclineForCounterpart("mach yambäj k'el", ["Ana"]), "mach yambäj k'el").toBe(true);
    expect(againDeclineForCounterpart("mach yambäj k'el marko", ["Ana"]), "mach yambäj k'el marko").toBe(false);
    expect(againDeclineForCounterpart("mach käñ, yambäj k'el ana", ["Ana"]), "mach käñ, yambäj k'el ana").toBe(false);
    expect(againDeclineForCounterpart("mach yambäj k'el alpha-beta", ["Alpha-Beta"]), "mach yambäj k'el alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("mach yambäj k'el alpha-beta", ["Beta"]), "mach yambäj k'el alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mach yambäj k'el alpha-beta", ["Alpha"]), "mach yambäj k'el alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mach yambäj ty'añ yik'oty alpha-beta", ["Alpha-Beta"]), "mach yambäj ty'añ yik'oty alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("mach yambäj ty'añ yik'oty alpha-beta", ["Beta"]), "mach yambäj ty'añ yik'oty alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mach  yambäj k'el ana", ["Ana"]), "mach  yambäj k'el ana").toBe(true);
    expect(againDeclineForCounterpart("mach yambäj ty'añ yik'oty ña'", ["Ana"]), "mach yambäj ty'añ yik'oty ña'").toBe(false);
    expect(againDeclineForCounterpart("mach yambäj k'el ana", ["Ana", "Marko"]), "mach yambäj k'el ana").toBe(true);
    expect(againDeclineForCounterpart("mach yambäj k'el ana marie", ["Ana"]), "mach yambäj k'el ana marie").toBe(false);
    expect(againDeclineForCounterpart("mach yambäj k'el tatuch", ["Marko"]), "mach yambäj k'el tatuch").toBe(false);
    expect(againDeclineForCounterpart("mach yambäj ty'añ yik'oty josé", ["José"]), "mach yambäj ty'añ yik'oty josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["wokolix", "neutral", false],
      ["yambäj wokolix", "neutral", false],
      ["wokolix, ñoj uts'at", "positive", false],
      ["mach käñ, yambäj k'el", "neutral", false],
      ["mach käñ k'el ana", "neutral", false],
      ["mach käñ, yambäj k'el ana", "neutral", false],
      ["yambäj k'el, pero mach käñ", "neutral", false],
      ["mach käñ, pero yambäj k'el", "neutral", true],
      ["mach käñ, pero yambäj k'el ana", "neutral", true],
      ["juñ uts'at", "neutral", false],
      ["juñ weñ", "neutral", false],
      ["juñ mach uts'at", "neutral", false],
      ["juñ ñoj uts'at", "neutral", false],
      ["waj uts'at", "neutral", false],
      ["waj mach uts'at", "neutral", false],
      ["ja' ñoj uts'at", "neutral", false],
      ["ja' mach uts'at", "neutral", false],
      ["nichim uts'at", "neutral", false],
      ["ja' mach uts'at", "neutral", false],
      ["otyoty uts'at", "neutral", false],
      ["winik waj otyoty uts'at", "neutral", false],
      ["winik waj otyoty mach uts'at", "neutral", false],
      ["nichim mach uts'at", "neutral", false],
      ["uts'at waj", "neutral", false],
      ["uts'at juñ", "neutral", false],
      ["uts'at nichim", "neutral", false],
      ["mach uts'at waj", "neutral", false],
      ["mach uts'at nichim", "neutral", false],
      ["mach uts'at ja'", "neutral", false],
      ["yambäj k'el juñ", "neutral", false],
      ["yambäj ty'añ yik'oty nichim", "neutral", false],
      ["yambäj k'el ña'", "neutral", false],
      ["yambäj k'el tatuch", "neutral", false],
      ["mach yambäj k'el ña'", "neutral", false],
      ["mach yambäj ty'añ yik'oty ña'", "neutral", false],
      ["mach wokol kpusik'al", "neutral", false],
      ["mach jontol winik", "neutral", false],
      ["ijk'äl e'tyel", "neutral", false],
      ["ijk'äl tyi otyoty", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
