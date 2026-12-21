import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Friulian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "l'incuintri al è stât ecelent", "l'incuintri al è stât biel",
      "la serade e je stade ecelente", "la conversazion e je stade buine",
      "l'incuintri mi à plasût une vore", "la conversazion mi à plasût une vore",
      "l'incuintri mi à plasût", "e je une buine chimiche tra nô",
      "o vin une buine chimiche",
      "al è facil fevelâ cun te",
      "mi soi divertît une vore",
      "si sin divertîts une vore",
      "mi soi sintût ben cun te",
      "al è lât ben", "dut al è lât ben",
      "tu sês gjentîl", "tu sês simpatice",
      "l'incuintri al è stât bon", "la conversazion e je stade ecelente",
      "la serade e je stade biele", "o vin une vore in comun",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "no vin nuie in comun",
      "no vin masse in comun",
      "no je chimiche tra nô", "nissune chimiche tra nô",
      "no vin clicât",
      "tu no sês il gno tipo",
      "l'incuintri no mi à plasût", "l'incuintri no al è stât bon",
      "no mi soi divertît",
      "la conversazion no je lade ben", "tu sês stât maleducât",
      "tu sês maleducât", "l'incuintri no al è stât ecelent",
      "mi soi sintût a disagio",
      "mi soi sintût mal cun te",
      "l'incuintri al è stât teribil", "la conversazion e je stade teribile",
      "l'incuintri al è stât noiôs", "la conversazion e je stade noiose",
      "l'incuintri al è stât imbarazant", "l'atmosfere e je stade imbarazante",
      "l'atmosfere e je stade strane", "l'incuintri al è stât mediôcri",
      "l'incuintri al è stât nuie di speciâl", "la conversazion no mi à plasût",
      "no sin compatibii",
      "la serade e je stade teribile", "la serade e je stade noiose",
      "la conversazion no je stade buine",
      "nuie in comun",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "o vuei cjatâti ancjemò",
      "o vuei vioditi ancjemò",
      "o vuei viodi ana ancjemò",
      "o vuei cjatâ ana ancjemò",
      "o vuei cjatâ ana marie ancjemò",
      "o vuei viodi ana marie ancjemò",
      "o speri che si cjatìn ancjemò",
      "podìn cjatâsi ancjemò", "si cjatìn ancjemò",
      "o vuei fevelâ cun te ancjemò",
      "o vuei viodi alpha-beta ancjemò",
      "l'incuintri al è stât ecelent, o vuei vioditi ancjemò",
      "o vuei viodi marko ancjemò",
      "o vuei cjatâ marko ancjemò",
      "no soi sigûr, ma o vuei vioditi ancjemò",
      "gracie une vore, o vuei vioditi ancjemò",
      "o vuei viodi ana ancjemò prest",
      "o vuei fâlu ancjemò",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "no vuei cjatâti ancjemò",
      "no vuei vioditi ancjemò",
      "no ai interès a cjatâti ancjemò",
      "une volte e baste", "no ai bisugne di un altri incuintri",
      "no  vuei cjatâti ancjemò",
      "al è lât ben, ma no vuei vioditi ancjemò",
      "no vuei cjatâti ancjemò prest",
      "no  ai interès a cjatâti ancjemò",
      "l'incuintri al è stât ecelent, ma no vuei vioditi ancjemò",
      "no vin nuie in comun, no vuei vioditi ancjemò",
      "no vuei vioditi ancjemò prest",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("no vuei viodi ana ancjemò", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("no vuei viodi ana ancjemò", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("no vuei viodi marko ancjemò", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("no vuei cjatâ ana ancjemò", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("no vuei cjatâ ana marie ancjemò", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("no vuei viodi ana marie ancjemò", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("no vuei viodi ana marie ancjemò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no ai interès a cjatâ ana ancjemò", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("no ai interès a cjatâ ana ancjemò", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("no vuei viodi josé ancjemò", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("no vuei viodi josé ancjemò", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("no vuei viodi josé ancjemò", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("no vuei viodi robin ancjemò", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("no vuei viodi robin ancjemò", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("no vuei viodi jon ancjemò", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("o vuei viodi ana ancjemò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no vuei viodi il film ancjemò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no vuei viodi gno fradi ancjemò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no vuei cjatâti ancjemò", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("no vuei viodi marko ancjemò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no soi sigûr, o vuei viodi ana ancjemò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no vuei viodi alpha-beta ancjemò", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("no vuei viodi alpha-beta ancjemò", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("no vuei viodi alpha-beta ancjemò", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("no vuei cjatâ alpha-beta ancjemò", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("no vuei cjatâ alpha-beta ancjemò", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("no  vuei viodi ana ancjemò", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("no vuei viodi mê sûr ancjemò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no vuei viodi ana ancjemò", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("no vuei cjatâ ana marie ancjemò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no vuei viodi gno fradi ancjemò", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("no vuei viodi ana ancjemò prest", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["gracie", "neutral", false],
      ["gracie une vore", "neutral", false],
      ["gracie ancjemò", "neutral", false],
      ["ancjemò gracie", "neutral", false],
      ["no soi sigûr, o vuei vioditi ancjemò", "neutral", false],
      ["forsit si cjatìn ancjemò", "neutral", false],
      ["no soi sigûr, o vuei viodi ana ancjemò", "neutral", false],
      ["o vuei vioditi ancjemò, ma no soi sigûr", "neutral", false],
      ["no soi sigûr, ma o vuei vioditi ancjemò", "neutral", true],
      ["no soi sigûr, ma o vuei viodi ana ancjemò", "neutral", true],
      ["il film al è stât ecelent", "neutral", false],
      ["il film al è stât noiôs", "neutral", false],
      ["il film al è stât teribil", "neutral", false],
      ["il cafè al è stât bon", "neutral", false],
      ["il cafè al è stât teribil", "neutral", false],
      ["il mangjâ al è stât bon", "neutral", false],
      ["il mangjâ al è stât teribil", "neutral", false],
      ["la musiche e je stade ecelente", "neutral", false],
      ["il timp al è stât teribil", "neutral", false],
      ["il puest al è stât biel", "neutral", false],
      ["il personâl al è stât gjentîl", "neutral", false],
      ["il personâl al è stât maleducât", "neutral", false],
      ["la cjadree e je stade scomude", "neutral", false],
      ["la musiche e je stade noiose", "neutral", false],
      ["mi plâs il cafè", "neutral", false],
      ["no mi plâs il cafè", "neutral", false],
      ["mi plâs il film", "neutral", false],
      ["mi plâs la musiche", "neutral", false],
      ["no mi plâs il film", "neutral", false],
      ["o vuei viodi il film ancjemò", "neutral", false],
      ["o vuei scoltâ la musiche ancjemò", "neutral", false],
      ["o vuei viodi gno fradi ancjemò", "neutral", false],
      ["o vuei viodi mê sûr ancjemò", "neutral", false],
      ["no vuei viodi gno fradi ancjemò", "neutral", false],
      ["no vuei viodi mê sûr ancjemò", "neutral", false],
      ["l'incuintri no al è stât noiôs", "neutral", false],
      ["la conversazion no je stade noiose", "neutral", false],
      ["tu no sês stât maleducât", "neutral", false],
      ["l'incuintri no al è stât strani", "neutral", false],
      ["l'incuintri no al è stât teribil", "neutral", false],
      ["no mi soi sintût a disagio", "neutral", false],
      ["soi strac", "neutral", false],
      ["ai fam", "neutral", false],
      ["o lavori doman", "neutral", false],
      ["ti viodarai doman", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
