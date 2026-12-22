import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Mopan counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "top ki'",
      "ki'",
      "ki' kipäsäk'al",
      "ki' tzikb'al etel winik",
      "top ki' tzikb'al etel winik",
      "ki' inpäsäk'al",
      "top ki' inpäsäk'al",
      "top ki' winik",
      "ki' winik",
      "b'axil winik",
      "top b'axil winik",
      "top ki', ki' inpäsäk'al",
      "ki' kipäsäk'al, ki' tzikb'al etel winik",
      "b'axil winik, ki' inpäsäk'al",
      "top ki' winik, ki' kipäsäk'al",
      "ki', top ki'",
      "top ki', top ki' inpäsäk'al",
      "ki' tzikb'al etel winik, b'axil winik",
      "top ki' winik, ki' inpäsäk'al",
      "ki' inpäsäk'al, ki'",
      "top ki' inpäsäk'al, top ki' winik",
      "ki' winik",
      "top ki' winik",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ma' ket",
      "tz'eek ket",
      "ma' ki' tzikb'al etel winik",
      "ma' ki'",
      "ma' ki' winik",
      "ma' kich'pan",
      "k'aas winik",
      "top k'aas winik",
      "yaj inpäsäk'al",
      "top yaj inpäsäk'al",
      "ak'ä'",
      "top yaj",
      "tz'eek ki'",
      "yaj",
      "ma' ki' kipäsäk'al",
      "ma' ki' inpäsäk'al",
      "ma' ki', yaj inpäsäk'al",
      "ma' ket, ma' ki' tzikb'al etel winik",
      "top yaj, yaj inpäsäk'al",
      "top k'aas winik, ma' kich'pan",
      "tz'eek ki', tz'eek ket",
      "yaj inpäsäk'al, ma' ket",
      "ma' ki' inpäsäk'al, ma' ki' winik",
      "ak'ä', ma' ki' tzikb'al etel winik",
      "k'aas winik, ma' kich'pan",
      "yaj inpäsäk'al, ma' ki' winik",
      "tz'eek ki', ma' ki' tzikb'al etel winik",
      "yaj, ma' kich'pan",
      "top yaj inpäsäk'al, ma' ki' winik",
      "top yaj, ma' ket",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ka' cha'an",
      "cha'an",
      "ka' cha'an ana",
      "ka' cha'an ana marie",
      "ka' tzikb'al etel ana",
      "ka' tzikb'al etel ana marie",
      "ka' tzikb'al etel",
      "ka' cha'an alpha-beta",
      "top ki', cha'an",
      "ka' cha'an marko",
      "ka' tzikb'al etel marko",
      "ma' inweel, pero ka' cha'an",
      "b'otik, ka' cha'an",
      "ka' tzikb'al etel winik",
      "ka' tzikb'al etel winik",
      "top ki', ka' cha'an",
      "ki' kipäsäk'al, cha'an",
      "ka' cha'an josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ma' ka' cha'an",
      "ma' cha'an",
      "ma' ka' tzikb'al etel",
      "ma' ka'",
      "ka' ma' cha'an",
      "ma'  ka' cha'an",
      "top ki', pero ma' ka' cha'an",
      "ma' ka' tzikb'al etel winik",
      "ma'  ka' tzikb'al etel",
      "top ki', pero ma' cha'an",
      "ma' ket, ma' cha'an",
      "ma' ka' cha'an winik",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ma' ka' cha'an ana", ["Ana"]), "ma' ka' cha'an ana").toBe(true);
    expect(againDeclineForCounterpart("ma' ka' cha'an ana", ["Marko"]), "ma' ka' cha'an ana").toBe(false);
    expect(againDeclineForCounterpart("ma' ka' cha'an marko", ["Marko"]), "ma' ka' cha'an marko").toBe(true);
    expect(againDeclineForCounterpart("ma' ka' tzikb'al etel ana", ["Ana"]), "ma' ka' tzikb'al etel ana").toBe(true);
    expect(againDeclineForCounterpart("ma' ka' cha'an ana marie", ["Ana Marie"]), "ma' ka' cha'an ana marie").toBe(true);
    expect(againDeclineForCounterpart("ma' ka' tzikb'al etel ana marie", ["Ana Marie"]), "ma' ka' tzikb'al etel ana marie").toBe(true);
    expect(againDeclineForCounterpart("ma' ka' tzikb'al etel ana marie", ["Ana"]), "ma' ka' tzikb'al etel ana marie").toBe(false);
    expect(againDeclineForCounterpart("ma' ka' tzikb'al etel marko", ["Marko"]), "ma' ka' tzikb'al etel marko").toBe(true);
    expect(againDeclineForCounterpart("ma' ka' tzikb'al etel ana", ["Marko"]), "ma' ka' tzikb'al etel ana").toBe(false);
    expect(againDeclineForCounterpart("ma' ka' cha'an josé", ["José"]), "ma' ka' cha'an josé").toBe(true);
    expect(againDeclineForCounterpart("ma' ka' cha'an josé", ["Jos"]), "ma' ka' cha'an josé").toBe(false);
    expect(againDeclineForCounterpart("ma' ka' cha'an josé", ["José"]), "ma' ka' cha'an josé").toBe(true);
    expect(againDeclineForCounterpart("ma' ka' cha'an robin", ["Robin"]), "ma' ka' cha'an robin").toBe(true);
    expect(againDeclineForCounterpart("ma' ka' cha'an robin", ["Rob"]), "ma' ka' cha'an robin").toBe(false);
    expect(againDeclineForCounterpart("ma' ka' cha'an jon", ["Jo"]), "ma' ka' cha'an jon").toBe(false);
    expect(againDeclineForCounterpart("ka' cha'an ana", ["Ana"]), "ka' cha'an ana").toBe(false);
    expect(againDeclineForCounterpart("ma' ka' cha'an b'o'oy", ["Ana"]), "ma' ka' cha'an b'o'oy").toBe(false);
    expect(againDeclineForCounterpart("ma' ka' cha'an na'", ["Ana"]), "ma' ka' cha'an na'").toBe(false);
    expect(againDeclineForCounterpart("ma' ka' cha'an", ["Ana"]), "ma' ka' cha'an").toBe(true);
    expect(againDeclineForCounterpart("ma' ka' cha'an marko", ["Ana"]), "ma' ka' cha'an marko").toBe(false);
    expect(againDeclineForCounterpart("ma' inweel, ka' cha'an ana", ["Ana"]), "ma' inweel, ka' cha'an ana").toBe(false);
    expect(againDeclineForCounterpart("ma' ka' cha'an alpha-beta", ["Alpha-Beta"]), "ma' ka' cha'an alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("ma' ka' cha'an alpha-beta", ["Beta"]), "ma' ka' cha'an alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("ma' ka' cha'an alpha-beta", ["Alpha"]), "ma' ka' cha'an alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("ma' ka' tzikb'al etel alpha-beta", ["Alpha-Beta"]), "ma' ka' tzikb'al etel alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("ma' ka' tzikb'al etel alpha-beta", ["Beta"]), "ma' ka' tzikb'al etel alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("ma'  ka' cha'an ana", ["Ana"]), "ma'  ka' cha'an ana").toBe(true);
    expect(againDeclineForCounterpart("ma' ka' tzikb'al etel na'", ["Ana"]), "ma' ka' tzikb'al etel na'").toBe(false);
    expect(againDeclineForCounterpart("ma' ka' cha'an ana", ["Ana", "Marko"]), "ma' ka' cha'an ana").toBe(true);
    expect(againDeclineForCounterpart("ma' ka' cha'an ana marie", ["Ana"]), "ma' ka' cha'an ana marie").toBe(false);
    expect(againDeclineForCounterpart("ma' ka' cha'an mamaa", ["Marko"]), "ma' ka' cha'an mamaa").toBe(false);
    expect(againDeclineForCounterpart("ma' ka' tzikb'al etel josé", ["José"]), "ma' ka' tzikb'al etel josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["b'otik", "neutral", false],
      ["ka' b'otik", "neutral", false],
      ["b'otik, top ki'", "positive", false],
      ["ma' inweel, ka' cha'an", "neutral", false],
      ["ma' inweel cha'an ana", "neutral", false],
      ["ma' inweel, ka' cha'an ana", "neutral", false],
      ["ka' cha'an, pero ma' inweel", "neutral", false],
      ["ma' inweel, pero ka' cha'an", "neutral", true],
      ["ma' inweel, pero ka' cha'an ana", "neutral", true],
      ["b'o'oy ki'", "neutral", false],
      ["b'o'oy kich'pan", "neutral", false],
      ["b'o'oy ma' ki'", "neutral", false],
      ["b'o'oy top ki'", "neutral", false],
      ["waaj ki'", "neutral", false],
      ["waaj ma' ki'", "neutral", false],
      ["ja' top ki'", "neutral", false],
      ["ja' ma' ki'", "neutral", false],
      ["top' ki'", "neutral", false],
      ["ja' ma' ki'", "neutral", false],
      ["naj ki'", "neutral", false],
      ["winik waaj naj ki'", "neutral", false],
      ["winik waaj naj ma' ki'", "neutral", false],
      ["top' ma' ki'", "neutral", false],
      ["ki' waaj", "neutral", false],
      ["ki' b'o'oy", "neutral", false],
      ["ki' top'", "neutral", false],
      ["ma' ki' waaj", "neutral", false],
      ["ma' ki' top'", "neutral", false],
      ["ma' ki' ja'", "neutral", false],
      ["ka' cha'an b'o'oy", "neutral", false],
      ["ka' tzikb'al etel top'", "neutral", false],
      ["ka' cha'an na'", "neutral", false],
      ["ka' cha'an mamaa", "neutral", false],
      ["ma' ka' cha'an na'", "neutral", false],
      ["ma' ka' tzikb'al etel na'", "neutral", false],
      ["ma' yaj inpäsäk'al", "neutral", false],
      ["ma' k'aas winik", "neutral", false],
      ["samal meyaj", "neutral", false],
      ["samal ich naj", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
