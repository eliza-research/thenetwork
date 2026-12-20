import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Czech counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "Bylo to skvělé", "bylo to úžasné", "bylo to fantastické",
      "bylo to moc fajn", "bylo to příjemné", "šlo to skvěle",
      "šlo to moc dobře", "hodně jsme se nasmáli", "bavil jsem se skvěle",
      "měl jsem hezký večer", "snadno se s ní mluvilo", "konverzace plynula",
      "byla tam chemie", "cítil jsem chemii", "kliklo to hned",
      "hned to kliklo", "přeskočila jiskra", "hned jsme si rozuměli",
      "dobře jsme si sedli", "ona je moc milá", "on je vtipný",
      "ona je okouzlující", "dobrá atmosféra", "líbilo se mi to",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "žádná chemie", "nebyla tam chemie", "nekliklo to",
      "nepřeskočila jiskra", "nerozuměli jsme si", "nesedli jsme si",
      "nic společného", "nemáme nic společného", "málo společného",
      "není můj typ", "ona není můj typ", "není pro mě",
      "nelíbila se mi", "nelíbil se mi", "šlo to špatně",
      "nešlo to dobře", "bylo to trapné", "cítil jsem se trapně",
      "cítil jsem se nepříjemně", "on byl hrubý", "ona byla nezdvořilá",
      "bylo to nudné", "konverzace byla nudná", "on je nudný",
      "ona je divná", "bylo to divné", "špatná atmosféra",
      "bylo to takové nijaké", "bylo to hrozné",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "chci se s ní znovu setkat", "rád bych se s ní znovu setkal", "chci se s ním znovu setkat",
      "chci ji znovu vidět", "chci se znovu setkat", "měli bychom se znovu setkat",
      "musíme se znovu setkat", "doufám, že se znovu uvidíme", "ještě jedno setkání",
      "pojďme to zopakovat", "bylo to skvělé, chci se s ní znovu setkat",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("declines read as no again", () => {
    const decline = [
      "nechci se s ní znovu setkat", "nechci ji znovu vidět", "nechci se s ním už setkávat",
      "nechci se už setkávat", "nechci další setkání", "žádné další setkání",
      "už se nesetkáme", "nechci se znovu setkat s ní",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("nechci se znovu setkat s Marií", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("nechci se znovu setkat s Marií", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("nechci se už setkávat s Marií", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("nechci se znovu setkat s Renée", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("nechci znovu vidět Marii", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("chci se znovu setkat s Marií", ["Marie"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["děkuji znovu", "neutral", false],
      ["děkuji", "neutral", false],
      ["moc děkuji znovu", "neutral", false],
      ["nevím, jestli se s ní chci znovu setkat", "neutral", false],
      ["nevím, jestli bychom se měli znovu setkat", "neutral", false],
      ["nebylo to trapné", "neutral", false],
      ["on nebyl hrubý", "neutral", false],
      ["nebylo to nudné", "neutral", false],
      ["nebylo to hrozné", "neutral", false],
      ["jídlo bylo skvělé", "neutral", false],
      ["jídlo bylo fantastické", "neutral", false],
      ["nelíbila se mi restaurace", "neutral", false],
      ["líbilo se mi jídlo", "neutral", false],
      ["film byl nudný", "neutral", false],
      ["lekce byla nudná", "neutral", false],
      ["film byl fantastický", "neutral", false],
      ["servírka je milá", "neutral", false],
      ["učitel byl hrubý", "neutral", false],
      ["chci se vrátit do baru", "neutral", false],
      ["je dobré to vědět", "neutral", false],
      ["nudím se", "neutral", false],
      ["židle byla nepohodlná", "neutral", false],
      ["jsem unavený", "neutral", false],
      ["nechci znovu vidět ten film", "neutral", false],
      ["chci znovu vidět film", "neutral", false],
      ["bylo pozdě", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["chci kávu", "neutral", false],
      ["ona přijde zítra", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
