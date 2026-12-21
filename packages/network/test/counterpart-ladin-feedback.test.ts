import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Ladin counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "l ancont ie stat ezelent", "l ancont ie stat bel",
      "la sëira ie stata ezelenta", "la conversazion ie stata bona",
      "l ancont me à plasù truep", "la conversazion me à plasù truep",
      "l ancont me à plasù", "l ie na bona chimica danter nëus",
      "on na bona chimica",
      "l ie fazil rujené cun te",
      "me son divertì truep",
      "se on divertì truep",
      "me son sentì ben cun te",
      "l ie jit ben", "dut ie jit ben",
      "tu ies gentil", "tu ies simpatica",
      "l ancont ie stat bon", "la conversazion ie stata ezelenta",
      "la sëira ie stata bela", "on truep en comun",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "no on nia en comun",
      "no on truep en comun",
      "ne ie nia chimica danter nëus", "deguna chimica danter nëus",
      "no on clicà",
      "tu ne ies nia mi tip",
      "l ancont ne me à nia plasù", "l ancont ne ie nia stat bon",
      "ne me son nia divertì",
      "la conversazion ne ie nia jita ben", "tu ies stat maleducà",
      "tu ies maleducà", "l ancont ne ie nia stat ezelent",
      "me son sentì a disagio",
      "me son sentì mal cun te",
      "l ancont ie stat teribl", "la conversazion ie stata teribla",
      "l ancont ie stat noius", "la conversazion ie stata noiusa",
      "l ancont ie stat imbarazant", "l'atmosfera ie stata imbarazanta",
      "l'atmosfera ie stata strania", "l ancont ie stat mediocre",
      "l ancont ie stat nia de spezial", "la conversazion ne me à nia plasù",
      "no son cumpatibli",
      "la sëira ie stata teribla", "la sëira ie stata noiusa",
      "la conversazion ne ie nia stata bona",
      "nia en comun",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "uei ancunté te inò",
      "uei udëi te inò",
      "uei udëi ana inò",
      "uei ancunté ana inò",
      "uei ancunté ana marie inò",
      "uei udëi ana marie inò",
      "speri che se ancunton inò",
      "pudon se ancunté inò", "se ancunton inò",
      "uei rujené cun te inò",
      "uei udëi alpha-beta inò",
      "l ancont ie stat ezelent, uei udëi te inò",
      "uei udëi marko inò",
      "uei ancunté marko inò",
      "ne son nia segur, ma uei udëi te inò",
      "grazie truep, uei udëi te inò",
      "uei udëi ana inò prest",
      "uei fel inò",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ne uei nia ancunté te inò",
      "ne uei nia udëi te inò",
      "ne é nia nteres a ancunté te inò",
      "na iade basta", "ne é nia bujën de n auter ancont",
      "ne  uei nia ancunté te inò",
      "l ie jit ben, ma ne uei nia udëi te inò",
      "ne uei nia ancunté te inò prest",
      "ne  é nia nteres a ancunté te inò",
      "l ancont ie stat ezelent, ma ne uei nia udëi te inò",
      "no on nia en comun, ne uei nia udëi te inò",
      "ne uei nia udëi te inò prest",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ne uei nia udëi ana inò", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne uei nia udëi ana inò", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ne uei nia udëi marko inò", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ne uei nia ancunté ana inò", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne uei nia ancunté ana marie inò", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ne uei nia udëi ana marie inò", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ne uei nia udëi ana marie inò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne é nia nteres a ancunté ana inò", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne é nia nteres a ancunté ana inò", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ne uei nia udëi josé inò", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ne uei nia udëi josé inò", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("ne uei nia udëi josé inò", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ne uei nia udëi robin inò", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("ne uei nia udëi robin inò", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("ne uei nia udëi jon inò", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("uei udëi ana inò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne uei nia udëi l film inò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne uei nia udëi mi fra inò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne uei nia ancunté te inò", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne uei nia udëi marko inò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne son nia segur, uei udëi ana inò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne uei nia udëi alpha-beta inò", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ne uei nia udëi alpha-beta inò", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ne uei nia udëi alpha-beta inò", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("ne uei nia ancunté alpha-beta inò", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ne uei nia ancunté alpha-beta inò", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ne  uei nia udëi ana inò", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne uei nia udëi mi sor inò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne uei nia udëi ana inò", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ne uei nia ancunté ana marie inò", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne uei nia udëi mi fra inò", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ne uei nia udëi ana inò prest", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["grazie", "neutral", false],
      ["grazie truep", "neutral", false],
      ["grazie inò", "neutral", false],
      ["inò grazie", "neutral", false],
      ["ne son nia segur, uei udëi te inò", "neutral", false],
      ["forsi se ancunton inò", "neutral", false],
      ["ne son nia segur, uei udëi ana inò", "neutral", false],
      ["uei udëi te inò, ma ne son nia segur", "neutral", false],
      ["ne son nia segur, ma uei udëi te inò", "neutral", true],
      ["ne son nia segur, ma uei udëi ana inò", "neutral", true],
      ["l film ie stat ezelent", "neutral", false],
      ["l film ie stat noius", "neutral", false],
      ["l film ie stat teribl", "neutral", false],
      ["l café ie stat bon", "neutral", false],
      ["l café ie stat teribl", "neutral", false],
      ["l maié ie stat bon", "neutral", false],
      ["l maié ie stat teribl", "neutral", false],
      ["la mujiga ie stata ezelenta", "neutral", false],
      ["l tëmp ie stat teribl", "neutral", false],
      ["l post ie stat bel", "neutral", false],
      ["l personal ie stat gentil", "neutral", false],
      ["l personal ie stat maleducà", "neutral", false],
      ["la ciarea ie stata scomoda", "neutral", false],
      ["la mujiga ie stata noiusa", "neutral", false],
      ["me plej l café", "neutral", false],
      ["ne me plej nia l café", "neutral", false],
      ["me plej l film", "neutral", false],
      ["me plej la mujiga", "neutral", false],
      ["ne me plej nia l film", "neutral", false],
      ["uei cialé l film inò", "neutral", false],
      ["uei scuté la mujiga inò", "neutral", false],
      ["uei udëi mi fra inò", "neutral", false],
      ["uei udëi mi sor inò", "neutral", false],
      ["ne uei nia udëi mi fra inò", "neutral", false],
      ["ne uei nia udëi mi sor inò", "neutral", false],
      ["l ancont ne ie nia stat noius", "neutral", false],
      ["la conversazion ne ie nia stata noiusa", "neutral", false],
      ["tu ne ies nia stat maleducà", "neutral", false],
      ["l ancont ne ie nia stat stran", "neutral", false],
      ["l ancont ne ie nia stat teribl", "neutral", false],
      ["ne me son nia sentì a disagio", "neutral", false],
      ["son stanch", "neutral", false],
      ["é fam", "neutral", false],
      ["laore duman", "neutral", false],
      ["te vëighi duman", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
