import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Yokot'an counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "noj uts",
      "uts",
      "uts käpusik'alla",
      "uts t'an t'ok wenik",
      "noj uts t'an t'ok wenik",
      "uts käpusik'al",
      "noj uts käpusik'al",
      "noj uts wenik",
      "uts wenik",
      "ch'ij wenik",
      "noj ch'ij wenik",
      "noj uts, uts käpusik'al",
      "uts käpusik'alla, uts t'an t'ok wenik",
      "ch'ij wenik, uts käpusik'al",
      "noj uts wenik, uts käpusik'alla",
      "uts, noj uts",
      "noj uts, noj uts käpusik'al",
      "uts t'an t'ok wenik, ch'ij wenik",
      "noj uts wenik, uts käpusik'al",
      "uts käpusik'al, uts",
      "noj uts käpusik'al, noj uts wenik",
      "uts wenik",
      "noj uts wenik",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "mach k'älen",
      "bik'it k'älen",
      "mach uts t'an t'ok wenik",
      "mach uts",
      "mach uts wenik",
      "mach wen",
      "k'asa wenik",
      "noj k'asa wenik",
      "k'ux käpusik'al",
      "noj k'ux käpusik'al",
      "ak'äb",
      "noj k'ux",
      "bik'it uts",
      "k'ux",
      "mach uts käpusik'alla",
      "mach uts käpusik'al",
      "mach uts, k'ux käpusik'al",
      "mach k'älen, mach uts t'an t'ok wenik",
      "noj k'ux, k'ux käpusik'al",
      "noj k'asa wenik, mach wen",
      "bik'it uts, bik'it k'älen",
      "k'ux käpusik'al, mach k'älen",
      "mach uts käpusik'al, mach uts wenik",
      "ak'äb, mach uts t'an t'ok wenik",
      "k'asa wenik, mach wen",
      "k'ux käpusik'al, mach uts wenik",
      "bik'it uts, mach uts t'an t'ok wenik",
      "k'ux, mach wen",
      "noj k'ux käpusik'al, mach uts wenik",
      "noj k'ux, mach k'älen",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "yän chän",
      "chän",
      "yän chän ana",
      "yän chän ana marie",
      "yän t'an t'ok ana",
      "yän t'an t'ok ana marie",
      "yän t'an t'ok",
      "yän chän alpha-beta",
      "noj uts, chän",
      "yän chän marko",
      "yän t'an t'ok marko",
      "mach känän, pero yän chän",
      "yuxk'ä, yän chän",
      "yän t'an t'ok wenik",
      "yän t'an t'ok wenik",
      "noj uts, yän chän",
      "uts käpusik'alla, chän",
      "yän chän josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "mach yän chän",
      "mach chän",
      "mach yän t'an t'ok",
      "mach yän",
      "yän mach chän",
      "mach  yän chän",
      "noj uts, pero mach yän chän",
      "mach yän t'an t'ok wenik",
      "mach  yän t'an t'ok",
      "noj uts, pero mach chän",
      "mach k'älen, mach chän",
      "mach yän chän wenik",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("mach yän chän ana", ["Ana"]), "mach yän chän ana").toBe(true);
    expect(againDeclineForCounterpart("mach yän chän ana", ["Marko"]), "mach yän chän ana").toBe(false);
    expect(againDeclineForCounterpart("mach yän chän marko", ["Marko"]), "mach yän chän marko").toBe(true);
    expect(againDeclineForCounterpart("mach yän t'an t'ok ana", ["Ana"]), "mach yän t'an t'ok ana").toBe(true);
    expect(againDeclineForCounterpart("mach yän chän ana marie", ["Ana Marie"]), "mach yän chän ana marie").toBe(true);
    expect(againDeclineForCounterpart("mach yän t'an t'ok ana marie", ["Ana Marie"]), "mach yän t'an t'ok ana marie").toBe(true);
    expect(againDeclineForCounterpart("mach yän t'an t'ok ana marie", ["Ana"]), "mach yän t'an t'ok ana marie").toBe(false);
    expect(againDeclineForCounterpart("mach yän t'an t'ok marko", ["Marko"]), "mach yän t'an t'ok marko").toBe(true);
    expect(againDeclineForCounterpart("mach yän t'an t'ok ana", ["Marko"]), "mach yän t'an t'ok ana").toBe(false);
    expect(againDeclineForCounterpart("mach yän chän josé", ["José"]), "mach yän chän josé").toBe(true);
    expect(againDeclineForCounterpart("mach yän chän josé", ["Jos"]), "mach yän chän josé").toBe(false);
    expect(againDeclineForCounterpart("mach yän chän josé", ["José"]), "mach yän chän josé").toBe(true);
    expect(againDeclineForCounterpart("mach yän chän robin", ["Robin"]), "mach yän chän robin").toBe(true);
    expect(againDeclineForCounterpart("mach yän chän robin", ["Rob"]), "mach yän chän robin").toBe(false);
    expect(againDeclineForCounterpart("mach yän chän jon", ["Jo"]), "mach yän chän jon").toBe(false);
    expect(againDeclineForCounterpart("yän chän ana", ["Ana"]), "yän chän ana").toBe(false);
    expect(againDeclineForCounterpart("mach yän chän jun", ["Ana"]), "mach yän chän jun").toBe(false);
    expect(againDeclineForCounterpart("mach yän chän na'", ["Ana"]), "mach yän chän na'").toBe(false);
    expect(againDeclineForCounterpart("mach yän chän", ["Ana"]), "mach yän chän").toBe(true);
    expect(againDeclineForCounterpart("mach yän chän marko", ["Ana"]), "mach yän chän marko").toBe(false);
    expect(againDeclineForCounterpart("mach känän, yän chän ana", ["Ana"]), "mach känän, yän chän ana").toBe(false);
    expect(againDeclineForCounterpart("mach yän chän alpha-beta", ["Alpha-Beta"]), "mach yän chän alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("mach yän chän alpha-beta", ["Beta"]), "mach yän chän alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mach yän chän alpha-beta", ["Alpha"]), "mach yän chän alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mach yän t'an t'ok alpha-beta", ["Alpha-Beta"]), "mach yän t'an t'ok alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("mach yän t'an t'ok alpha-beta", ["Beta"]), "mach yän t'an t'ok alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mach  yän chän ana", ["Ana"]), "mach  yän chän ana").toBe(true);
    expect(againDeclineForCounterpart("mach yän t'an t'ok na'", ["Ana"]), "mach yän t'an t'ok na'").toBe(false);
    expect(againDeclineForCounterpart("mach yän chän ana", ["Ana", "Marko"]), "mach yän chän ana").toBe(true);
    expect(againDeclineForCounterpart("mach yän chän ana marie", ["Ana"]), "mach yän chän ana marie").toBe(false);
    expect(againDeclineForCounterpart("mach yän chän noxi'pap", ["Marko"]), "mach yän chän noxi'pap").toBe(false);
    expect(againDeclineForCounterpart("mach yän t'an t'ok josé", ["José"]), "mach yän t'an t'ok josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["yuxk'ä", "neutral", false],
      ["yän yuxk'ä", "neutral", false],
      ["yuxk'ä, noj uts", "positive", false],
      ["mach känän, yän chän", "neutral", false],
      ["mach känän chän ana", "neutral", false],
      ["mach känän, yän chän ana", "neutral", false],
      ["yän chän, pero mach känän", "neutral", false],
      ["mach känän, pero yän chän", "neutral", true],
      ["mach känän, pero yän chän ana", "neutral", true],
      ["jun uts", "neutral", false],
      ["jun wen", "neutral", false],
      ["jun mach uts", "neutral", false],
      ["jun noj uts", "neutral", false],
      ["waj uts", "neutral", false],
      ["waj mach uts", "neutral", false],
      ["ja' noj uts", "neutral", false],
      ["ja' mach uts", "neutral", false],
      ["nichim uts", "neutral", false],
      ["ja' mach uts", "neutral", false],
      ["otot uts", "neutral", false],
      ["wenik waj otot uts", "neutral", false],
      ["wenik waj otot mach uts", "neutral", false],
      ["nichim mach uts", "neutral", false],
      ["uts waj", "neutral", false],
      ["uts jun", "neutral", false],
      ["uts nichim", "neutral", false],
      ["mach uts waj", "neutral", false],
      ["mach uts nichim", "neutral", false],
      ["mach uts ja'", "neutral", false],
      ["yän chän jun", "neutral", false],
      ["yän t'an t'ok nichim", "neutral", false],
      ["yän chän na'", "neutral", false],
      ["yän chän noxi'pap", "neutral", false],
      ["mach yän chän na'", "neutral", false],
      ["mach yän t'an t'ok na'", "neutral", false],
      ["mach k'ux käpusik'al", "neutral", false],
      ["mach k'asa wenik", "neutral", false],
      ["ijk'ä patan", "neutral", false],
      ["ijk'ä tan otot", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
