import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Yokok'op counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "bayel lek",
      "lek",
      "lek ko'ntantik",
      "lek k'op sok winik",
      "bayel lek k'op sok winik",
      "lek ko'nton",
      "bayel lek ko'nton",
      "bayel lek winik",
      "lek winik",
      "bujts'an winik",
      "bayel bujts'an winik",
      "bayel lek, lek ko'nton",
      "lek ko'ntantik, lek k'op sok winik",
      "bujts'an winik, lek ko'nton",
      "bayel lek winik, lek ko'ntantik",
      "lek, bayel lek",
      "bayel lek, bayel lek ko'nton",
      "lek k'op sok winik, bujts'an winik",
      "bayel lek winik, lek ko'nton",
      "lek ko'nton, lek",
      "bayel lek ko'nton, bayel lek winik",
      "lekil winik",
      "bayel lekil winik",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ma' junaxuk",
      "ch'in junax",
      "ma' lekuk k'op sok winik",
      "ma' lekuk",
      "ma' lekuk winik",
      "ma' lekiluk",
      "chopol winik",
      "bayel chopol winik",
      "k'ux ko'nton",
      "bayel k'ux ko'nton",
      "ak'bal",
      "bayel k'ux",
      "ch'in lek",
      "k'ux",
      "ma' lekuk ko'ntantik",
      "ma' lekuk ko'nton",
      "ma' lekuk, k'ux ko'nton",
      "ma' junaxuk, ma' lekuk k'op sok winik",
      "bayel k'ux, k'ux ko'nton",
      "bayel chopol winik, ma' lekiluk",
      "ch'in lek, ch'in junax",
      "k'ux ko'nton, ma' junaxuk",
      "ma' lekuk ko'nton, ma' lekuk winik",
      "ak'bal, ma' lekuk k'op sok winik",
      "chopol winik, ma' lekiluk",
      "k'ux ko'nton, ma' lekuk winik",
      "ch'in lek, ma' lekuk k'op sok winik",
      "k'ux, ma' lekiluk",
      "bayel k'ux ko'nton, ma' lekuk winik",
      "bayel k'ux, ma' junaxuk",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "cha' il",
      "cha' il",
      "cha' il ana",
      "cha' il ana marie",
      "cha' k'op sok ana",
      "cha' k'op sok ana marie",
      "cha' k'op sok",
      "cha' il alpha-beta",
      "bayel lek, cha' il",
      "cha' il marko",
      "cha' k'op sok marko",
      "ma' jna'uk, pero cha' il",
      "wokolawal, cha' il",
      "cha' k'op sok winik",
      "cha' k'op sok winik",
      "bayel lek, cha' il",
      "lek ko'ntantik, cha' il",
      "cha' il josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ma' cha' iluk",
      "ma' iluk",
      "ma' cha' k'opojuk sok",
      "ma' cha'uk",
      "cha' ma' iluk",
      "ma'  cha' iluk",
      "bayel lek, pero ma' cha' iluk",
      "ma' cha' k'opojuk sok winik",
      "ma'  cha' k'opojuk sok",
      "bayel lek, pero ma' iluk",
      "ma' junaxuk, ma' iluk",
      "ma' cha' iluk winik",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ma' cha' iluk ana", ["Ana"]), "ma' cha' iluk ana").toBe(true);
    expect(againDeclineForCounterpart("ma' cha' iluk ana", ["Marko"]), "ma' cha' iluk ana").toBe(false);
    expect(againDeclineForCounterpart("ma' cha' iluk marko", ["Marko"]), "ma' cha' iluk marko").toBe(true);
    expect(againDeclineForCounterpart("ma' cha' k'opojuk sok ana", ["Ana"]), "ma' cha' k'opojuk sok ana").toBe(true);
    expect(againDeclineForCounterpart("ma' cha' iluk ana marie", ["Ana Marie"]), "ma' cha' iluk ana marie").toBe(true);
    expect(againDeclineForCounterpart("ma' cha' k'opojuk sok ana marie", ["Ana Marie"]), "ma' cha' k'opojuk sok ana marie").toBe(true);
    expect(againDeclineForCounterpart("ma' cha' k'opojuk sok ana marie", ["Ana"]), "ma' cha' k'opojuk sok ana marie").toBe(false);
    expect(againDeclineForCounterpart("ma' cha' k'opojuk sok marko", ["Marko"]), "ma' cha' k'opojuk sok marko").toBe(true);
    expect(againDeclineForCounterpart("ma' cha' k'opojuk sok ana", ["Marko"]), "ma' cha' k'opojuk sok ana").toBe(false);
    expect(againDeclineForCounterpart("ma' cha' iluk josé", ["José"]), "ma' cha' iluk josé").toBe(true);
    expect(againDeclineForCounterpart("ma' cha' iluk josé", ["Jos"]), "ma' cha' iluk josé").toBe(false);
    expect(againDeclineForCounterpart("ma' cha' iluk josé", ["José"]), "ma' cha' iluk josé").toBe(true);
    expect(againDeclineForCounterpart("ma' cha' iluk robin", ["Robin"]), "ma' cha' iluk robin").toBe(true);
    expect(againDeclineForCounterpart("ma' cha' iluk robin", ["Rob"]), "ma' cha' iluk robin").toBe(false);
    expect(againDeclineForCounterpart("ma' cha' iluk jon", ["Jo"]), "ma' cha' iluk jon").toBe(false);
    expect(againDeclineForCounterpart("cha' il ana", ["Ana"]), "cha' il ana").toBe(false);
    expect(againDeclineForCounterpart("ma' cha' iluk jun", ["Ana"]), "ma' cha' iluk jun").toBe(false);
    expect(againDeclineForCounterpart("ma' cha' iluk me'", ["Ana"]), "ma' cha' iluk me'").toBe(false);
    expect(againDeclineForCounterpart("ma' cha' iluk", ["Ana"]), "ma' cha' iluk").toBe(true);
    expect(againDeclineForCounterpart("ma' cha' iluk marko", ["Ana"]), "ma' cha' iluk marko").toBe(false);
    expect(againDeclineForCounterpart("ma' jna'uk, cha' il ana", ["Ana"]), "ma' jna'uk, cha' il ana").toBe(false);
    expect(againDeclineForCounterpart("ma' cha' iluk alpha-beta", ["Alpha-Beta"]), "ma' cha' iluk alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("ma' cha' iluk alpha-beta", ["Beta"]), "ma' cha' iluk alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("ma' cha' iluk alpha-beta", ["Alpha"]), "ma' cha' iluk alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("ma' cha' k'opojuk sok alpha-beta", ["Alpha-Beta"]), "ma' cha' k'opojuk sok alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("ma' cha' k'opojuk sok alpha-beta", ["Beta"]), "ma' cha' k'opojuk sok alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("ma'  cha' iluk ana", ["Ana"]), "ma'  cha' iluk ana").toBe(true);
    expect(againDeclineForCounterpart("ma' cha' k'opojuk sok me'", ["Ana"]), "ma' cha' k'opojuk sok me'").toBe(false);
    expect(againDeclineForCounterpart("ma' cha' iluk ana", ["Ana", "Marko"]), "ma' cha' iluk ana").toBe(true);
    expect(againDeclineForCounterpart("ma' cha' iluk ana marie", ["Ana"]), "ma' cha' iluk ana marie").toBe(false);
    expect(againDeclineForCounterpart("ma' cha' iluk mam", ["Marko"]), "ma' cha' iluk mam").toBe(false);
    expect(againDeclineForCounterpart("ma' cha' k'opojuk sok josé", ["José"]), "ma' cha' k'opojuk sok josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["wokolawal", "neutral", false],
      ["cha' wokolawal", "neutral", false],
      ["wokolawal, bayel lek", "positive", false],
      ["ma' jna'uk, cha' il", "neutral", false],
      ["ma' jna'uk il ana", "neutral", false],
      ["ma' jna'uk, cha' il ana", "neutral", false],
      ["cha' il, pero ma' jna'uk", "neutral", false],
      ["ma' jna'uk, pero cha' il", "neutral", true],
      ["ma' jna'uk, pero cha' il ana", "neutral", true],
      ["jun lek", "neutral", false],
      ["jun lekil", "neutral", false],
      ["jun ma' lekuk", "neutral", false],
      ["jun bayel lek", "neutral", false],
      ["waj lek", "neutral", false],
      ["waj ma' lekuk", "neutral", false],
      ["ja' bayel lek", "neutral", false],
      ["ja' ma' lekuk", "neutral", false],
      ["nichim lek", "neutral", false],
      ["ja' ma' lekuk", "neutral", false],
      ["na lek", "neutral", false],
      ["winik waj na lek", "neutral", false],
      ["winik waj na ma' lekuk", "neutral", false],
      ["nichim ma' lekuk", "neutral", false],
      ["lek waj", "neutral", false],
      ["lek jun", "neutral", false],
      ["lek nichim", "neutral", false],
      ["ma' lekuk waj", "neutral", false],
      ["ma' lekuk nichim", "neutral", false],
      ["ma' lekuk ja'", "neutral", false],
      ["cha' il jun", "neutral", false],
      ["cha' k'op sok nichim", "neutral", false],
      ["cha' il me'", "neutral", false],
      ["cha' il mam", "neutral", false],
      ["ma' cha' iluk me'", "neutral", false],
      ["ma' cha' k'opojuk sok me'", "neutral", false],
      ["ma' k'uxuk ko'nton", "neutral", false],
      ["ma' chopoluk winik", "neutral", false],
      ["pajel a'tel", "neutral", false],
      ["pajel ta na", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
