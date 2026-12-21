import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Sardinian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "s'atòbiu est istadu eccellente", "s'atòbiu est istadu bellu",
      "sa serada est istada eccellente", "sa cunversatzione est istada bona",
      "s'atòbiu m'est praghidu meda", "sa cunversatzione m'est praghida meda",
      "s'atòbiu m'est praghidu", "b'at una chimica bona intre nois",
      "tenimus una chimica bona",
      "est fàtzile a chistionare cun tegus",
      "mi so divertidu meda",
      "nos semus divertidos",
      "mi so sentidu bene cun tegus",
      "est andadu bene", "totu est andadu bene",
      "ses amigàbile", "ses simpàtica",
      "s'atòbiu est istadu bonu", "sa cunversatzione est istada eccellente",
      "sa serada est istada bella", "tenimus meda in comune",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "no tenimus nudda in comune",
      "no tenimus meda in comune",
      "no b'at chimica intre nois", "nudda chimica intre nois",
      "no amus cliccadu",
      "no ses su tipu meu",
      "s'atòbiu no m'est praghidu", "s'atòbiu no est istadu bonu",
      "no mi so divertidu",
      "sa cunversatzione no est andada bene", "ses istadu maleducadu",
      "ses maleducadu", "s'atòbiu no est istadu eccellente",
      "mi so sentidu a disagiu",
      "mi so sentidu male cun tegus",
      "s'atòbiu est istadu terribbile", "sa cunversatzione est istada terribbile",
      "s'atòbiu est istadu noiosu", "sa cunversatzione est istada noiosa",
      "s'atòbiu est istadu incòmodu", "s'atmosfera est istada incòmoda",
      "s'atmosfera est istada strana", "s'atòbiu est istadu mediocre",
      "s'atòbiu est istadu nudda de ispetziale", "sa cunversatzione no m'est praghida",
      "no semus compatìbiles",
      "sa serada est istada terribbile", "sa serada est istada noiosa",
      "sa cunversatzione no est istada bona",
      "nudda in comune",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "cherzo abbistare tie torra",
      "cherzo bìdere tie torra",
      "cherzo bìdere ana torra",
      "cherzo abbistare ana torra",
      "cherzo abbistare ana maria torra",
      "cherzo bìdere ana maria torra",
      "ispeto chi nos abbistemus torra",
      "podimus nos abbistare torra", "nos abbistemus torra",
      "cherzo chistionare cun tegus torra",
      "cherzo bìdere alpha-beta torra",
      "s'atòbiu est istadu eccellente, cherzo bìdere tie torra",
      "cherzo bìdere marko torra",
      "cherzo abbistare marko torra",
      "no so seguru, ma cherzo bìdere tie torra",
      "gràtzias medas, cherzo bìdere tie torra",
      "cherzo bìdere ana torra spertu",
      "cherzo fàghere custu torra",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "no cherzo abbistare tie torra",
      "no cherzo bìdere tie torra",
      "no tenzo interessu a abbistare tie torra",
      "una borta bastat", "no tenzo bisòngiu de un'àteru atòbiu",
      "no  cherzo abbistare tie torra",
      "est andadu bene, ma no cherzo bìdere tie torra",
      "no cherzo abbistare tie torra spertu",
      "no  tenzo interessu a abbistare tie torra",
      "s'atòbiu est istadu eccellente, ma no cherzo bìdere tie torra",
      "no tenimus nudda in comune, no cherzo bìdere tie torra",
      "no cherzo bìdere tie torra spertu",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("no cherzo bìdere ana torra", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("no cherzo bìdere ana torra", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("no cherzo bìdere marko torra", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("no cherzo abbistare ana torra", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("no cherzo abbistare ana maria torra", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("no cherzo bìdere ana maria torra", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("no cherzo bìdere ana maria torra", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no tenzo interessu a abbistare ana torra", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("no tenzo interessu a abbistare ana torra", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("no cherzo bìdere josé torra", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("no cherzo bìdere josé torra", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("no cherzo bìdere josé torra", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("no cherzo bìdere robin torra", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("no cherzo bìdere robin torra", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("no cherzo bìdere jon torra", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("cherzo bìdere ana torra", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no cherzo bìdere su film torra", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no cherzo bìdere frade meu torra", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no cherzo abbistare tie torra", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("no cherzo bìdere marko torra", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no so seguru, cherzo bìdere ana torra", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no cherzo bìdere alpha-beta torra", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("no cherzo bìdere alpha-beta torra", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("no cherzo bìdere alpha-beta torra", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("no cherzo abbistare alpha-beta torra", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("no cherzo abbistare alpha-beta torra", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("no  cherzo bìdere ana torra", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("no cherzo bìdere sorre mia torra", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no cherzo bìdere ana torra", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("no cherzo abbistare ana maria torra", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("no cherzo bìdere frade meu torra", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("no cherzo bìdere ana torra spertu", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["gràtzias", "neutral", false],
      ["gràtzias medas", "neutral", false],
      ["gràtzias torra", "neutral", false],
      ["torra gràtzias", "neutral", false],
      ["no so seguru, cherzo bìdere tie torra", "neutral", false],
      ["forsis nos abbistemus torra", "neutral", false],
      ["no so seguru, cherzo bìdere ana torra", "neutral", false],
      ["cherzo bìdere tie torra, ma no so seguru", "neutral", false],
      ["no so seguru, ma cherzo bìdere tie torra", "neutral", true],
      ["no so seguru, ma cherzo bìdere ana torra", "neutral", true],
      ["su film est istadu eccellente", "neutral", false],
      ["su film est istadu noiosu", "neutral", false],
      ["su film est istadu terribbile", "neutral", false],
      ["su cafè est istadu bonu", "neutral", false],
      ["su cafè est istadu terribbile", "neutral", false],
      ["su mandigare est istadu bonu", "neutral", false],
      ["su mandigare est istadu terribbile", "neutral", false],
      ["sa mùsica est istada eccellente", "neutral", false],
      ["su tempus est istadu terribbile", "neutral", false],
      ["su logu est istadu bellu", "neutral", false],
      ["su personale est istadu amigàbile", "neutral", false],
      ["su personale est istadu maleducadu", "neutral", false],
      ["sa cadrea est istada incòmoda", "neutral", false],
      ["sa mùsica est istada noiosa", "neutral", false],
      ["mi praghet su cafè", "neutral", false],
      ["no mi praghet su cafè", "neutral", false],
      ["mi praghet su film", "neutral", false],
      ["mi praghet sa mùsica", "neutral", false],
      ["no mi praghet su film", "neutral", false],
      ["cherzo bìdere su film torra", "neutral", false],
      ["cherzo ascurtare sa mùsica torra", "neutral", false],
      ["cherzo bìdere frade meu torra", "neutral", false],
      ["cherzo bìdere sorre mia torra", "neutral", false],
      ["no cherzo bìdere frade meu torra", "neutral", false],
      ["no cherzo bìdere sorre mia torra", "neutral", false],
      ["s'atòbiu no est istadu noiosu", "neutral", false],
      ["sa cunversatzione no est istada noiosa", "neutral", false],
      ["no ses istadu maleducadu", "neutral", false],
      ["s'atòbiu no est istadu stranu", "neutral", false],
      ["s'atòbiu no est istadu terribbile", "neutral", false],
      ["no mi so sentidu a disagiu", "neutral", false],
      ["so istancu", "neutral", false],
      ["tenzo fame", "neutral", false],
      ["traballo cras", "neutral", false],
      ["ti bìo cras", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
