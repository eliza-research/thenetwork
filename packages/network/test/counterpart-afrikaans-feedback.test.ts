import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Afrikaans counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "dit was wonderlik", "die ontmoeting was wonderlik",
      "die gesprek was wonderlik", "dit was heerlik",
      "die ontmoeting was heerlik", "dit was fantasties",
      "die aand was baie lekker", "dit was baie lekker",
      "ek het dit baie geniet", "ek het baie pret gehad",
      "dit was baie pret", "ons het goed oor die weg gekom",
      "daar was chemie tussen ons", "ons pas goed by mekaar",
      "dit was maklik om met hom te praat", "dit was maklik om met haar te praat",
      "die gesprek het maklik gevloei", "dit het goed gegaan",
      "dit het baie goed gegaan", "hy is baie gaaf",
      "sy is baie gaaf", "hy is wonderlik",
      "sy is wonderlik", "ek het die gesprek geniet",
      "ek het die ontmoeting geniet",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ons het niks in gemeen nie", "ons het min in gemeen",
      "ons het nie veel in gemeen nie", "daar was geen chemie nie",
      "daar was geen chemie tussen ons nie", "geen chemie tussen ons nie",
      "die chemie was nie daar nie", "nie my tipe nie",
      "hy is nie my tipe nie", "sy is nie my tipe nie",
      "ek het dit nie geniet nie", "dit was nie pret nie",
      "ons het nie goed oor die weg gekom nie", "dit het nie gepas nie",
      "ons pas nie by mekaar nie", "hy was onbeskof",
      "sy was onbeskof", "ek het ongemaklik gevoel",
      "dit was ongemaklik", "dit was baie ongemaklik",
      "dit was vervelig", "die gesprek was vervelig",
      "dit was aaklig", "die ontmoeting was aaklig",
      "dit was verskriklik", "dit was vreemd",
      "die atmosfeer was vreemd", "dit was maar gemiddeld",
      "die ontmoeting was maar gemiddeld", "dit was nie fantasties nie",
      "dit was nie wonderlik nie", "dit het nie goed gegaan nie",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ek wil jou weer sien", "ek wil jou graag weer sien",
      "ek sal jou graag weer wil sien", "ek sou jou graag weer wil sien",
      "ek wil ana weer sien", "ek sal ana graag weer wil sien",
      "ek wil ana maria weer sien", "ek sal ana maria graag weer wil sien",
      "ons sien mekaar weer", "ek hoop ons sien mekaar weer",
      "ek sal graag weer met jou wil praat", "ek sal graag weer met hom wil gesels",
      "ek wil graag weer met haar praat", "ek wil alpha-beta weer sien",
      "dit was wonderlik, ek wil jou weer sien",
      "ons sien mekaar weer binnekort", "ek hoop ons sien mekaar weer binnekort",
      "ek wil marko weer sien", "ek sal marko graag weer wil sien",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ek wil jou nie weer sien nie", "ek wil jou nie meer sien nie",
      "ek het geen belangstelling om jou weer te sien nie", "ek stel nie belang om jou weer te sien nie",
      "ons hoef mekaar nie weer te sien nie", "een keer was genoeg",
      "geen tweede ontmoeting nodig nie", "ek  wil jou nie weer sien nie",
      "dit het goed gegaan, maar ek wil jou nie weer sien nie",
      "ek wil jou nie weer sien nie binnekort", "ek  wil jou nie meer sien nie",
      "dit was wonderlik, maar ek wil jou nie meer sien nie",
      "ons het niks in gemeen nie, ek wil jou nie weer sien nie",
      "ek het geen belangstelling om jou weer te sien nie binnekort",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ek wil ana nie weer sien nie", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ek wil ana nie weer sien nie", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ek wil marko nie weer sien nie", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ek wil ana nie meer sien nie", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ek het geen belangstelling om ana weer te sien nie", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ek stel nie belang om ana weer te sien nie", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ek het geen belangstelling om ana maria weer te sien nie", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ek wil ana maria nie weer sien nie", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ek wil ana maria nie weer sien nie", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ek wil josé nie weer sien nie", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ek wil josé nie weer sien nie", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("ek wil josé nie weer sien nie", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ek wil robin nie weer sien nie", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("ek wil robin nie weer sien nie", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("ek wil jon nie weer sien nie", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ek wil ana weer sien", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ek wil die film weer sien", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ek wil my broer nie weer sien nie", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ek wil jou nie weer sien nie", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ek wil marko nie weer sien nie", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ek is nie seker nie, ek wil ana weer sien", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ek wil alpha-beta nie weer sien nie", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ek wil alpha-beta nie weer sien nie", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ek wil alpha-beta nie weer sien nie", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("ek het geen belangstelling om alpha-beta weer te sien nie", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ek het geen belangstelling om alpha-beta weer te sien nie", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ek  wil ana nie weer sien nie", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ek wil my suster nie weer sien nie", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ek wil ana nie weer sien nie", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ek het geen belangstelling om ana maria weer te sien nie", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["dankie", "neutral", false],
      ["baie dankie", "neutral", false],
      ["weer eens dankie", "neutral", false],
      ["nogmaals baie dankie", "neutral", false],
      ["ek is nie seker nie, ek wil jou weer sien", "neutral", false],
      ["miskien sien ons mekaar weer", "neutral", false],
      ["ek is nie seker nie, ek wil ana weer sien", "neutral", false],
      ["ek wil jou weer sien, maar ek is nie seker nie", "neutral", false],
      ["ek is nie seker nie, maar ek wil jou weer sien", "neutral", true],
      ["ek is nie seker nie, maar ek wil ana weer sien", "neutral", true],
      ["die film was wonderlik", "neutral", false],
      ["die film was vervelig", "neutral", false],
      ["die koffie was lekker", "neutral", false],
      ["die koffie was sleg", "neutral", false],
      ["die kos was lekker", "neutral", false],
      ["die kos was sleg", "neutral", false],
      ["die musiek was wonderlik", "neutral", false],
      ["die weer was aaklig", "neutral", false],
      ["die plek was wonderlik", "neutral", false],
      ["die personeel was vriendelik", "neutral", false],
      ["die personeel was onbeskof", "neutral", false],
      ["die stoel was ongemaklik", "neutral", false],
      ["ek hou van die koffie", "neutral", false],
      ["ek hou nie van die koffie nie", "neutral", false],
      ["ek hou van die film", "neutral", false],
      ["ek hou van die musiek", "neutral", false],
      ["ek wil die film weer sien", "neutral", false],
      ["ek wil die musiek weer hoor", "neutral", false],
      ["ek wil my broer weer sien", "neutral", false],
      ["ek wil my suster weer sien", "neutral", false],
      ["ek wil my broer nie weer sien nie", "neutral", false],
      ["ek wil my suster nie weer sien nie", "neutral", false],
      ["dit was nie vervelig nie", "neutral", false],
      ["ek het nie ongemaklik gevoel nie", "neutral", false],
      ["hy was nie onbeskof nie", "neutral", false],
      ["dit was nie vreemd nie", "neutral", false],
      ["dit was nie aaklig nie", "neutral", false],
      ["ek is moeg", "neutral", false],
      ["ek is honger", "neutral", false],
      ["ek werk môre", "neutral", false],
      ["ons sien mekaar môre", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
