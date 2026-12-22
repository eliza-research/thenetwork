import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Quechua counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "tinkuy sumaq karqan", "tinkuy allin karqan",
      "tuta sumaq karqan", "rimanakuy allin karqan",
      "anchata kusikurqani",
      "kusikurqani", "kusisqa karqani",
      "allin apanakurqanchik",
      "sumaq rimanakurqanchik",
      "rimanakuy mana sasachu karqan",
      "allin rimanakurqanchik",
      "kusikurqanchik",
      "anchata asikurqanchik",
      "tinkuy allin purirqan",
      "qan sumaq runa kanki", "qan allin runa kanki",
      "qan kusisqa runa kanki",
      "rimanakuy sumaq karqan", "tuta allin karqan",
      "rimanakuy allin karqan, kusikurqanchik",
      "tinkuy allin karqan, allin apanakurqanchik",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "mana kaqllachu kanchik",
      "pisi kaqlla kanchik",
      "mana apanakurqanchikchu",
      "tinkuy mana allinchu karqan",
      "mana ñuqapaqchu kanki",
      "mana kusikurqanichu", "rimanakuy mana kusikurqanichu",
      "qan mana allin runachu kanki",
      "qan millay runa kanki", "tinkuy mana sumaqchu karqan",
      "p'inqakusqa karqani",
      "qanwan p'inqakusqa karqani",
      "tinkuy millay karqan", "rimanakuy millay karqan",
      "tinkuy amiriy karqan", "rimanakuy amiriy karqan",
      "tinkuy chawpillan karqan", "rimanakuy mana allinchu karqan",
      "tuta mana allinchu karqan",
      "tuta millay karqan", "tuta amiriy karqan",
      "rimanakuy mana sumaqchu karqan",
      "tinkuy mana allinchu karqan, p'inqakusqa",
      "mana apanakurqanchikchu, mana kaqllachu kanchik",
      "tinkuy amiriy karqan, p'inqakusqa karqani",
      "qan millay runa kanki, mana kusikurqanichu",
      "tinkuy chawpillan karqan, mana kaqllachu kanchik",
      "rimanakuy millay karqan, mana apanakurqanchikchu",
      "tuta mana sumaqchu karqan",
      "tinkuy mana sumaqchu karqan, mana kusikurqanichu",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "yapamanta tinkuyta munani",
      "yapamanta rikuyta munani",
      "ana-ta yapamanta rikuyta munani",
      "ana-wan yapamanta tinkuyta munani",
      "ana marie-wan yapamanta tinkuyta munani",
      "ana marie-ta yapamanta rikuyta munani",
      "suyakuni yapamanta tinkuyta",
      "yapamanta tinkusunchik", "yapamanta tinkusun",
      "yapamanta rimanakuyta munani",
      "alpha-beta-ta yapamanta rikuyta munani",
      "tinkuy sumaq karqan, yapamanta rikuyta munani",
      "marko-ta yapamanta rikuyta munani",
      "marko-wan yapamanta tinkuyta munani",
      "mana yachanichu, ichaqa yapamanta tinkuyta munani",
      "añaychayki, yapamanta tinkuyta munani",
      "ana-ta yapamanta rikuyta munani paqarin",
      "huk tinkuyta munani",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "yapamanta tinkuyta mana munanichu",
      "yapamanta rikuyta mana munanichu",
      "yapamanta rimanakuyta mana munanichu",
      "huk kutilla", "huk tinkuy mana munasqachu",
      "yapamanta  rikuyta mana munanichu",
      "tinkuy allin purirqan, ichaqa yapamanta rikuyta mana munanichu",
      "yapamanta rikuyta mana munanichu paqarin",
      "yapamanta  rimanakuyta mana munanichu",
      "tinkuy sumaq karqan, ichaqa yapamanta rikuyta mana munanichu",
      "mana kaqllachu kanchik, yapamanta rikuyta mana munanichu",
      "yapamanta tinkuyta mana munanichu paqarin",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana-ta yapamanta rikuyta mana munanichu", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana-ta yapamanta rikuyta mana munanichu", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko-ta yapamanta rikuyta mana munanichu", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ana-wan yapamanta tinkuyta mana munanichu", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie-wan yapamanta tinkuyta mana munanichu", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie-ta yapamanta rikuyta mana munanichu", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie-ta yapamanta rikuyta mana munanichu", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana-wan yapamanta rimanakuyta mana munanichu", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana-wan yapamanta rimanakuyta mana munanichu", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("josé-ta yapamanta rikuyta mana munanichu", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("josé-ta yapamanta rikuyta mana munanichu", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("josé-ta yapamanta rikuyta mana munanichu", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robin-ta yapamanta rikuyta mana munanichu", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin-ta yapamanta rikuyta mana munanichu", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jon-ta yapamanta rikuyta mana munanichu", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ana-ta yapamanta rikuyta munani", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("pelikula-ta yapamanta rikuyta mana munanichu", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("wawqiy-ta yapamanta rikuyta mana munanichu", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("yapamanta tinkuyta mana munanichu", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("marko-ta yapamanta rikuyta mana munanichu", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mana yachanichu, ana-ta yapamanta rikuyta munani", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-beta-ta yapamanta rikuyta mana munanichu", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-beta-ta yapamanta rikuyta mana munanichu", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-beta-ta yapamanta rikuyta mana munanichu", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-beta-wan yapamanta tinkuyta mana munanichu", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-beta-wan yapamanta tinkuyta mana munanichu", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ana-ta  yapamanta rikuyta mana munanichu", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("wawqiy-wan yapamanta tinkuyta mana munanichu", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana-ta yapamanta rikuyta mana munanichu", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie-wan yapamanta tinkuyta mana munanichu", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("wawqiy-ta yapamanta rikuyta mana munanichu", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ana-ta yapamanta rikuyta mana munanichu paqarin", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["añay", "neutral", false],
      ["añaychayki", "neutral", false],
      ["añay yapamanta", "neutral", false],
      ["yapamanta añay", "neutral", false],
      ["mana yachanichu, yapamanta tinkuyta munani", "neutral", false],
      ["ichapas yapamanta tinkuyta munani", "neutral", false],
      ["mana yachanichu, ana-ta yapamanta rikuyta munani", "neutral", false],
      ["yapamanta tinkuyta munani, ichaqa mana yachanichu", "neutral", false],
      ["mana yachanichu, ichaqa yapamanta tinkuyta munani", "neutral", true],
      ["mana yachanichu, ichaqa ana-ta yapamanta rikuyta munani", "neutral", true],
      ["pelikula sumaq karqan", "neutral", false],
      ["pelikula mana allinchu karqan", "neutral", false],
      ["pelikula mana sumaqchu karqan", "neutral", false],
      ["kafi sumaq karqan", "neutral", false],
      ["kafi mana allinchu karqan", "neutral", false],
      ["mikhuy sumaq karqan", "neutral", false],
      ["mikhuy mana allinchu karqan", "neutral", false],
      ["takiy sumaq karqan", "neutral", false],
      ["para mana allinchu karqan", "neutral", false],
      ["wasi sumaq karqan", "neutral", false],
      ["llamk'aqkuna allin karqanku", "neutral", false],
      ["llamk'aqkuna mana allinchu karqanku", "neutral", false],
      ["tiyana mana allinchu karqan", "neutral", false],
      ["takiy mana allinchu karqan", "neutral", false],
      ["kafi-ta munani", "neutral", false],
      ["kafi-ta mana munanichu", "neutral", false],
      ["pelikula-ta munani", "neutral", false],
      ["takiy-ta munani", "neutral", false],
      ["pelikula-ta mana munanichu", "neutral", false],
      ["mikhuy-ta mana munanichu", "neutral", false],
      ["pelikula-ta yapamanta rikuyta munani", "neutral", false],
      ["takiy-ta yapamanta uyarikuyta munani", "neutral", false],
      ["wawqiy-ta yapamanta rikuyta munani", "neutral", false],
      ["wawqiy-wan yapamanta tinkuyta munani", "neutral", false],
      ["wawqiy-ta yapamanta rikuyta mana munanichu", "neutral", false],
      ["wawqiy-wan yapamanta tinkuyta mana munanichu", "neutral", false],
      ["tinkuy mana amiriychu karqan", "neutral", false],
      ["rimanakuy mana amiriychu karqan", "neutral", false],
      ["qan mana millaychu kanki", "neutral", false],
      ["tinkuy mana millaychu karqan", "neutral", false],
      ["mana p'inqakusqachu karqani", "neutral", false],
      ["sayk'usqa kani", "neutral", false],
      ["yarqasqa kani", "neutral", false],
      ["paqarin llamk'asaq", "neutral", false],
      ["paqarin rikusaq", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
