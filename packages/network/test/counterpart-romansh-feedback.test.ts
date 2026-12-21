import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Romansh counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "l'inscunter è stà excellent", "l'inscunter è stà plaschaivel",
      "la saira è stada excellenta", "il discurs è stà bun",
      "l'inscunter m'ha plaschì fitg", "il discurs m'ha plaschì fitg",
      "l'inscunter m'ha plaschì", "i ha dà ina buna chemia tranter nus",
      "nus avain gì ina buna chemia",
      "igl è lev da discurrer cun tai",
      "jau hai gì divertiment",
      "nus avain gì divertiment ensemen",
      "jau ma sun sentì bain cun tai",
      "i è ì bain", "tut è ì bain",
      "ti es amiaivel", "ti es simpatica",
      "l'inscunter è stà bun", "il discurs è stà excellent",
      "la saira è stada plaschaivla", "nus avain bler cuminaivel",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nus avain nagut cuminaivel",
      "nus avain betg bler cuminaivel",
      "i ha dà nagina chemia tranter nus", "nagina chemia tranter nus",
      "nus n'avain betg cliccà",
      "ti n'es betg mes tip",
      "l'inscunter na m'ha betg plaschì", "l'inscunter n'è betg stà bun",
      "jau n'hai gì nagin divertiment",
      "il discurs n'è betg ì bain", "ti es stà malpolitic",
      "ti es malpolitic", "l'inscunter n'è betg stà excellent",
      "jau ma sun sentì dischagreabel",
      "jau ma sun sentì betg bain cun tai",
      "l'inscunter è stà terribl", "il discurs è stà terribl",
      "l'inscunter è stà lungurus", "il discurs è stà lungurus",
      "l'inscunter è stà dischagreabel", "l'atmosfera è stada dischagreabla",
      "l'atmosfera è stada curiusa", "l'inscunter è stà mediocher",
      "l'inscunter è stà betg spezial", "il discurs na m'ha betg plaschì",
      "nus na passain betg ensemen",
      "la saira è stada terribla", "la saira è stada lungurusa",
      "il discurs n'è betg stà bun",
      "nagut cuminaivel",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "jau vi gugent inscuntrar tai puspè",
      "jau vi inscuntrar tai puspè",
      "jau vi gugent vesair tai puspè",
      "jau vi gugent vesair ana puspè",
      "jau vi gugent inscuntrar ana puspè",
      "jau vi gugent inscuntrar ana maria puspè",
      "jau vi gugent vesair ana maria puspè",
      "jau sper, che nus ans inscuntrin puspè",
      "nus pudain ans inscuntrar puspè", "nus ans inscuntrin puspè",
      "jau vi gugent discurrer cun tai puspè",
      "jau vi gugent vesair alpha-beta puspè",
      "l'inscunter è stà excellent, jau vi gugent inscuntrar tai puspè",
      "jau vi gugent vesair marko puspè",
      "jau vi gugent inscuntrar marko puspè",
      "jau na sun betg segir, ma jau vi gugent inscuntrar tai puspè",
      "grazia fitg, jau vi gugent inscuntrar tai puspè",
      "jau vi gugent vesair ana puspè spert",
      "jau vi far quai puspè",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "jau na vi betg inscuntrar tai puspè",
      "jau na vi betg vesair tai puspè",
      "jau n'hai nagin interess d'inscuntrar tai puspè",
      "ina giada è avunda", "jau n'hai nagin basegn d'in auter inscunter",
      "jau  na vi betg inscuntrar tai puspè",
      "i è ì bain, ma jau na vi betg inscuntrar tai puspè",
      "jau na vi betg inscuntrar tai puspè spert",
      "jau  n'hai nagin interess d'inscuntrar tai puspè",
      "l'inscunter è stà excellent, ma jau na vi betg inscuntrar tai puspè",
      "nus avain nagut cuminaivel, jau na vi betg inscuntrar tai puspè",
      "jau na vi betg vesair tai puspè spert",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("jau na vi betg vesair ana puspè", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("jau na vi betg vesair ana puspè", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("jau na vi betg vesair marko puspè", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("jau na vi betg inscuntrar ana puspè", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("jau na vi betg inscuntrar ana maria puspè", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("jau na vi betg vesair ana maria puspè", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("jau na vi betg vesair ana maria puspè", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("jau n'hai nagin interess d'inscuntrar ana puspè", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("jau n'hai nagin interess d'inscuntrar ana puspè", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("jau na vi betg vesair josé puspè", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("jau na vi betg vesair josé puspè", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("jau na vi betg vesair josé puspè", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("jau na vi betg vesair robin puspè", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("jau na vi betg vesair robin puspè", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jau na vi betg vesair jon puspè", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("jau vi gugent vesair ana puspè", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("jau na vi betg vesair il film puspè", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("jau na vi betg vesair mes frar puspè", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("jau na vi betg inscuntrar tai puspè", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("jau na vi betg vesair marko puspè", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("jau na sun betg segir, jau vi gugent vesair ana puspè", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("jau na vi betg vesair alpha-beta puspè", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("jau na vi betg vesair alpha-beta puspè", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("jau na vi betg vesair alpha-beta puspè", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("jau na vi betg inscuntrar alpha-beta puspè", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("jau na vi betg inscuntrar alpha-beta puspè", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("jau  na vi betg vesair ana puspè", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("jau na vi betg vesair mia sora puspè", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("jau na vi betg vesair ana puspè", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("jau na vi betg inscuntrar ana maria puspè", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("jau na vi betg vesair mes frar puspè", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("jau na vi betg vesair ana puspè spert", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["grazia", "neutral", false],
      ["grazia fitg", "neutral", false],
      ["grazia puspè", "neutral", false],
      ["puspè grazia", "neutral", false],
      ["jau na sun betg segir, jau vi gugent inscuntrar tai puspè", "neutral", false],
      ["forsa nus ans inscuntrin puspè", "neutral", false],
      ["jau na sun betg segir, jau vi gugent vesair ana puspè", "neutral", false],
      ["jau vi gugent inscuntrar tai puspè, ma jau na sun betg segir", "neutral", false],
      ["jau na sun betg segir, ma jau vi gugent inscuntrar tai puspè", "neutral", true],
      ["jau na sun betg segir, ma jau vi gugent vesair ana puspè", "neutral", true],
      ["il film è stà excellent", "neutral", false],
      ["il film è stà lungurus", "neutral", false],
      ["il film è stà terribl", "neutral", false],
      ["il café è stà bun", "neutral", false],
      ["il café è stà terribl", "neutral", false],
      ["il mangiar è stà bun", "neutral", false],
      ["il mangiar è stà terribl", "neutral", false],
      ["la musica è stada excellenta", "neutral", false],
      ["l'aura è stada terribla", "neutral", false],
      ["il lieu è stà plaschaivel", "neutral", false],
      ["il personal è stà amiaivel", "neutral", false],
      ["il personal è stà malpolitic", "neutral", false],
      ["la sutga è stada dischagreabla", "neutral", false],
      ["la musica è stada lungurusa", "neutral", false],
      ["jau hai gugent il café", "neutral", false],
      ["jau n'hai betg gugent il café", "neutral", false],
      ["jau hai gugent il film", "neutral", false],
      ["jau hai gugent la musica", "neutral", false],
      ["jau n'hai betg gugent il film", "neutral", false],
      ["jau vi gugent vesair il film puspè", "neutral", false],
      ["jau vi gugent tadlar la musica puspè", "neutral", false],
      ["jau vi gugent vesair mes frar puspè", "neutral", false],
      ["jau vi gugent vesair mia sora puspè", "neutral", false],
      ["jau na vi betg vesair mes frar puspè", "neutral", false],
      ["jau na vi betg vesair mia sora puspè", "neutral", false],
      ["l'inscunter n'è betg stà lungurus", "neutral", false],
      ["il discurs n'è betg stà lungurus", "neutral", false],
      ["ti n'es betg stà malpolitic", "neutral", false],
      ["l'inscunter n'è betg stà curius", "neutral", false],
      ["l'inscunter n'è betg stà terribl", "neutral", false],
      ["jau na sun betg stà dischagreabel", "neutral", false],
      ["jau sun stanchel", "neutral", false],
      ["jau hai fom", "neutral", false],
      ["jau lavur damaun", "neutral", false],
      ["jau ves tai damaun", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
