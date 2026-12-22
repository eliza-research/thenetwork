import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Q'eqchi' counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "jwal chaab'il",
      "chaab'il",
      "sa qach'ool",
      "chaab'il aatinak rik'in poyanam",
      "jwal chaab'il aatinak rik'in poyanam",
      "sa inch'ool",
      "jwal sa inch'ool",
      "jwal chaab'il poyanam",
      "chaab'il poyanam",
      "nawaj poyanam",
      "jwal nawaj poyanam",
      "jwal chaab'il, sa inch'ool",
      "sa qach'ool, chaab'il aatinak rik'in poyanam",
      "nawaj poyanam, sa inch'ool",
      "jwal chaab'il poyanam, sa qach'ool",
      "chaab'il, jwal chaab'il",
      "jwal chaab'il, jwal sa inch'ool",
      "chaab'il aatinak rik'in poyanam, nawaj poyanam",
      "jwal chaab'il poyanam, sa inch'ool",
      "sa inch'ool, chaab'il",
      "jwal sa inch'ool, jwal chaab'il poyanam",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "moko juntaq'eet ta",
      "b'ab'ay juntaq'eet",
      "moko chaab'il ta aatinak rik'in poyanam",
      "moko chaab'il ta",
      "ink'a' nawaj poyanam",
      "ink'a' nawaj",
      "josq' poyanam",
      "jwal josq' poyanam",
      "ra inch'ool",
      "jwal ra inch'ool",
      "ch'a'aj",
      "jwal titz'",
      "b'ab'ay chaab'il",
      "titz'",
      "moko sa ta qach'ool",
      "moko sa ta inch'ool",
      "moko chaab'il ta, ra inch'ool",
      "moko juntaq'eet ta, moko chaab'il ta aatinak rik'in poyanam",
      "jwal titz', ra inch'ool",
      "jwal josq' poyanam, ink'a' nawaj",
      "b'ab'ay chaab'il, b'ab'ay juntaq'eet",
      "ra inch'ool, moko juntaq'eet ta",
      "moko sa ta inch'ool, ink'a' nawaj poyanam",
      "ch'a'aj, moko chaab'il ta aatinak rik'in poyanam",
      "josq' poyanam, ink'a' nawaj",
      "ra inch'ool, ink'a' nawaj poyanam",
      "b'ab'ay chaab'il, moko chaab'il ta aatinak rik'in poyanam",
      "titz', ink'a' nawaj",
      "jwal ra inch'ool, ink'a' nawaj poyanam",
      "jwal titz', moko juntaq'eet ta",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "nawaj rilb'al wi' chik",
      "nawaj rilb'al",
      "nawaj rilb'al ana wi' chik",
      "nawaj rilb'al ana marie wi' chik",
      "nawaj aatinak rik'in ana wi' chik",
      "nawaj aatinak rik'in ana marie wi' chik",
      "nawaj aatinak rik'in wi' chik",
      "nawaj rilb'al alpha-beta wi' chik",
      "jwal chaab'il, nawaj rilb'al",
      "nawaj rilb'al marko wi' chik",
      "nawaj aatinak rik'in marko wi' chik",
      "ink'a' ninnaw, ab'anan nawaj rilb'al wi' chik",
      "b'antiox, nawaj rilb'al wi' chik",
      "nawaj rilb'al ana junpaat wi' chik",
      "wi' chik nawaj",
      "jwal chaab'il, nawaj rilb'al wi' chik",
      "sa qach'ool, nawaj rilb'al",
      "nawaj rilb'al josé wi' chik",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ink'a' nawaj rilb'al wi' chik",
      "ink'a' nawaj rilb'al",
      "ink'a' nawaj aatinak rik'in wi' chik",
      "ink'a' wi' chik",
      "wi' chik ink'a' nawaj",
      "ink'a'  nawaj rilb'al wi' chik",
      "jwal chaab'il, ab'anan ink'a' nawaj rilb'al wi' chik",
      "ink'a' nawaj rilb'al junpaat wi' chik",
      "ink'a'  nawaj aatinak rik'in wi' chik",
      "jwal chaab'il, ab'anan ink'a' nawaj rilb'al",
      "moko juntaq'eet ta, ink'a' nawaj rilb'al",
      "ink'a' nawaj rilb'al wi' chik junpaat",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al ana wi' chik", ["Ana"]), "ink'a' nawaj rilb'al ana wi' chik").toBe(true);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al ana wi' chik", ["Marko"]), "ink'a' nawaj rilb'al ana wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al marko wi' chik", ["Marko"]), "ink'a' nawaj rilb'al marko wi' chik").toBe(true);
    expect(againDeclineForCounterpart("ink'a' nawaj aatinak rik'in ana wi' chik", ["Ana"]), "ink'a' nawaj aatinak rik'in ana wi' chik").toBe(true);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al ana marie wi' chik", ["Ana Marie"]), "ink'a' nawaj rilb'al ana marie wi' chik").toBe(true);
    expect(againDeclineForCounterpart("ink'a' nawaj aatinak rik'in ana marie wi' chik", ["Ana Marie"]), "ink'a' nawaj aatinak rik'in ana marie wi' chik").toBe(true);
    expect(againDeclineForCounterpart("ink'a' nawaj aatinak rik'in ana marie wi' chik", ["Ana"]), "ink'a' nawaj aatinak rik'in ana marie wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' nawaj aatinak rik'in marko wi' chik", ["Marko"]), "ink'a' nawaj aatinak rik'in marko wi' chik").toBe(true);
    expect(againDeclineForCounterpart("ink'a' nawaj aatinak rik'in ana wi' chik", ["Marko"]), "ink'a' nawaj aatinak rik'in ana wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al josé wi' chik", ["José"]), "ink'a' nawaj rilb'al josé wi' chik").toBe(true);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al josé wi' chik", ["Jos"]), "ink'a' nawaj rilb'al josé wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al josé wi' chik", ["José"]), "ink'a' nawaj rilb'al josé wi' chik").toBe(true);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al robin wi' chik", ["Robin"]), "ink'a' nawaj rilb'al robin wi' chik").toBe(true);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al robin wi' chik", ["Rob"]), "ink'a' nawaj rilb'al robin wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al jon wi' chik", ["Jo"]), "ink'a' nawaj rilb'al jon wi' chik").toBe(false);
    expect(againDeclineForCounterpart("nawaj rilb'al ana wi' chik", ["Ana"]), "nawaj rilb'al ana wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al pelikula wi' chik", ["Ana"]), "ink'a' nawaj rilb'al pelikula wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al inna' wi' chik", ["Ana"]), "ink'a' nawaj rilb'al inna' wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al wi' chik", ["Ana"]), "ink'a' nawaj rilb'al wi' chik").toBe(true);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al marko wi' chik", ["Ana"]), "ink'a' nawaj rilb'al marko wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' ninnaw, nawaj rilb'al ana wi' chik", ["Ana"]), "ink'a' ninnaw, nawaj rilb'al ana wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al alpha-beta wi' chik", ["Alpha-Beta"]), "ink'a' nawaj rilb'al alpha-beta wi' chik").toBe(true);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al alpha-beta wi' chik", ["Beta"]), "ink'a' nawaj rilb'al alpha-beta wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al alpha-beta wi' chik", ["Alpha"]), "ink'a' nawaj rilb'al alpha-beta wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' nawaj aatinak rik'in alpha-beta wi' chik", ["Alpha-Beta"]), "ink'a' nawaj aatinak rik'in alpha-beta wi' chik").toBe(true);
    expect(againDeclineForCounterpart("ink'a' nawaj aatinak rik'in alpha-beta wi' chik", ["Beta"]), "ink'a' nawaj aatinak rik'in alpha-beta wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a'  nawaj rilb'al ana wi' chik", ["Ana"]), "ink'a'  nawaj rilb'al ana wi' chik").toBe(true);
    expect(againDeclineForCounterpart("ink'a' nawaj aatinak rik'in inna' wi' chik", ["Ana"]), "ink'a' nawaj aatinak rik'in inna' wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al ana wi' chik", ["Ana", "Marko"]), "ink'a' nawaj rilb'al ana wi' chik").toBe(true);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al ana marie wi' chik", ["Ana"]), "ink'a' nawaj rilb'al ana marie wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al inyuwa' wi' chik", ["Marko"]), "ink'a' nawaj rilb'al inyuwa' wi' chik").toBe(false);
    expect(againDeclineForCounterpart("ink'a' nawaj rilb'al ana junpaat wi' chik", ["Ana"]), "ink'a' nawaj rilb'al ana junpaat wi' chik").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["b'antiox", "neutral", false],
      ["b'antiox wi' chik", "neutral", false],
      ["b'antiox, jwal chaab'il", "positive", false],
      ["ink'a' ninnaw, nawaj rilb'al wi' chik", "neutral", false],
      ["ink'a' ninnaw nawaj rilb'al", "neutral", false],
      ["ink'a' ninnaw, nawaj rilb'al ana wi' chik", "neutral", false],
      ["nawaj rilb'al wi' chik, ab'anan ink'a' ninnaw", "neutral", false],
      ["ink'a' ninnaw, ab'anan nawaj rilb'al wi' chik", "neutral", true],
      ["ink'a' ninnaw, ab'anan nawaj rilb'al ana wi' chik", "neutral", true],
      ["pelikula chaab'il", "neutral", false],
      ["pelikula moko chaab'il ta", "neutral", false],
      ["pelikula jwal chaab'il", "neutral", false],
      ["kape chaab'il", "neutral", false],
      ["kape moko chaab'il ta", "neutral", false],
      ["tzekem jwal chaab'il", "neutral", false],
      ["tzekem moko chaab'il ta", "neutral", false],
      ["son chaab'il", "neutral", false],
      ["hab' moko chaab'il ta", "neutral", false],
      ["kab'l chaab'il", "neutral", false],
      ["poyanam sa' kab'l chaab'il", "neutral", false],
      ["poyanam sa' kab'l moko chaab'il ta", "neutral", false],
      ["son moko chaab'il ta", "neutral", false],
      ["nawaj kape", "neutral", false],
      ["nawaj pelikula", "neutral", false],
      ["nawaj son", "neutral", false],
      ["ink'a' nawaj kape", "neutral", false],
      ["ink'a' nawaj son", "neutral", false],
      ["ink'a' nawaj tzekem", "neutral", false],
      ["nawaj rilb'al pelikula wi' chik", "neutral", false],
      ["nawaj aatinak rik'in son wi' chik", "neutral", false],
      ["nawaj rilb'al inna' wi' chik", "neutral", false],
      ["nawaj rilb'al inyuwa' wi' chik", "neutral", false],
      ["ink'a' nawaj rilb'al inna' wi' chik", "neutral", false],
      ["ink'a' nawaj aatinak rik'in inna' wi' chik", "neutral", false],
      ["moko ra ta inch'ool", "neutral", false],
      ["moko josq' ta poyanam", "neutral", false],
      ["hulaj k'anjel", "neutral", false],
      ["hulaj tinxik sa' kab'l", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
