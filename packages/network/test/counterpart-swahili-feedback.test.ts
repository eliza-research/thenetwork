import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Swahili counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "nilifurahia sana", "nilifurahia kukutana naye",
      "mkutano ulikuwa mzuri sana", "mazungumzo yalikuwa mazuri sana",
      "kulikuwa na kemia kati yetu", "ilikuwa rahisi kuzungumza naye",
      "tulicheka sana", "tulikuwa na wakati mzuri",
      "tuna mambo mengi ya pamoja", "nimefurahi kukutana nawe",
      "kila kitu kilikwenda vizuri", "alikuwa mkarimu sana",
      "alikuwa mcheshi sana", "jioni ilikuwa nzuri sana",
      "tulifurahi sana", "nilimpenda sana",
      "mkutano ulikuwa mzuri", "mazungumzo yalikuwa ya kuvutia",
      "alikuwa mzuri sana", "mkutano ulikuwa wa kufurahisha",
      "mazungumzo yalikuwa mazuri", "kulikuwa na kemia",
      "alikuwa mwenye kuvutia", "jioni ilikuwa nzuri",
      "nilifurahia",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "hakukuwa na kemia kati yetu", "hakukuwa na kemia",
      "hatuna mambo ya pamoja", "hatuna mengi ya pamoja",
      "yeye si aina yangu", "hanifai",
      "sikufurahia", "sikufurahia mkutano",
      "mkutano ulikuwa wa kuchosha", "mazungumzo yalikuwa ya kuchosha",
      "alikuwa wa kuchosha", "nilijisikia vibaya",
      "alikuwa mkali sana", "hana adabu",
      "mkutano ulikuwa mbaya sana", "kila kitu kilikuwa kibaya",
      "alikuwa wa ajabu sana", "kulikuwa na hali ya ajabu",
      "hakukuwa na chochote maalum", "kila kitu kilikwenda vibaya",
      "mkutano haukuwa wa kufurahisha", "haukuwa wa kufurahisha",
      "hatukuendana", "hatukuendana kabisa",
      "ilikuwa ya kuchosha sana", "nilikuwa na wasiwasi",
      "alikuwa mkali", "mkutano haukuwa mzuri",
      "sikujisikia huru", "mazungumzo yalikuwa ya kuchosha sana",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "nataka kukutana tena", "nataka kukutana naye tena",
      "nataka kumwona tena", "tukutane tena",
      "natumaini tutakutana tena",
      "nataka kukutana na Ana tena",
      "nataka kumwona Ana tena",
      "nataka kurudia hili",
      "mkutano ulikuwa mzuri sana, nataka kukutana tena",
      "ningependa kukutana tena",
      "ningependa kumwona tena",
      "nataka tufanye hili tena",
      "nataka kukutana tena na Ana",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "sitaki kukutana tena", "sitaki kumwona tena",
      "sitaki kukutana naye tena",
      "sitaki mkutano wa pili",
      "mara moja inatosha", "hakuna maana ya kukutana tena",
      "singependa kukutana tena",
      "sitaki  kukutana  tena",
      "singependa kumwona tena",
      "sitaki kurudia hili",
      "sitaki tufanye hili tena",
      "Sitaki kukutana tena.",
      "SITAKI KUKUTANA TENA.",
      "Sitaki  kukutana  tena.",
      "singependa kukutana naye tena",
      "sitaki kukutana tena kabisa",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("sitaki kukutana na Ana tena", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kukutana na Ana tena", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("sitaki kukutana na Marko tena", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kukutana tena na Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kumwona Ana tena", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("singependa kukutana na Ana tena", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kukutana na Amina tena", ["Amina"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kumwona Amina tena", ["Amina"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kumwona Ana tena", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("sitaki kukutana na Juma tena", ["Juma"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kumwona Juma tena", ["Juma"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kukutana na Zawadi tena", ["Zawadi"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kumwona Zawadi tena", ["Zawadi"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kukutana na Sara tena", ["Sara"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kumwona Sara tena", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("nataka kukutana na Ana tena", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("sitaki kuiona filamu tena", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("sitaki kukutana na kaka yangu tena", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("sitaki kumwona tena", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("singependa kumwona Ana tena", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kukutana tena na Marko", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("sitaki kukutana na Baraka tena", ["Baraka"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kumwona Neema tena", ["Neema"])).toBe(true);
  });

  test("a hedge covers named and kurudia repeat phrases", () => {
    const hedged = [
      "labda nataka kukutana na Ana tena",
      "labda nataka kukutana tena na Ana",
      "labda nataka kumwona Ana tena",
      "labda ningependa kukutana na Ana tena",
      "labda ningependa kumwona Ana tena",
      "labda nataka kurudia hili",
      "labda nataka tufanye hili tena",
      "labda natumaini tutakutana tena",
      "sina uhakika kama nataka kukutana na Ana tena",
      "sina uhakika kama nataka kurudia hili",
      "sijui kama nataka kukutana na Ana tena",
      "sijui kama nataka kurudia hili",
      "labda nataka kukutana na José tena",
    ];
    for (const sample of hedged) {
      expect(feedbackOf(sample).again, sample).toBe(false);
    }
    // Removing the hedge flips the same phrases back to a yes.
    expect(feedbackOf("nataka kukutana na Ana tena").again).toBe(true);
    expect(feedbackOf("nataka kurudia hili").again).toBe(true);
  });

  test("a relative declines no counterpart in either word order", () => {
    for (const relative of ["kaka yangu", "dada yangu", "kaka", "dada"]) {
      expect(againDeclineForCounterpart(`sitaki kukutana na ${relative} tena`, ["Ana"]), relative).toBe(false);
      expect(againDeclineForCounterpart(`sitaki kukutana tena na ${relative}`, ["Ana"]), relative).toBe(false);
      expect(againDeclineForCounterpart(`singependa kukutana tena na ${relative}`, ["Ana"]), relative).toBe(false);
      expect(feedbackOf(`nataka kukutana na ${relative} tena`).again, relative).toBe(false);
      expect(feedbackOf(`nataka kukutana tena na ${relative}`).again, relative).toBe(false);
      expect(feedbackOf(`ningependa kukutana tena na ${relative}`).again, relative).toBe(false);
    }
    expect(againDeclineForCounterpart("sitaki kukutana tena na Ana", ["Ana"])).toBe(true);
    expect(feedbackOf("nataka kukutana tena na Ana").again).toBe(true);
  });

  test("an accented name is consumed whole and matched as a full token", () => {
    expect(againDeclineForCounterpart("sitaki kukutana tena na José", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kukutana tena na José", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("sitaki kukutana na José tena", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kukutana na José tena", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("sitaki kumwona José tena", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kumwona José tena", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("sitaki kukutana tena na Joséphine", ["José"])).toBe(false);
    expect(againDeclineForCounterpart("sitaki kukutana tena na Joséphine", ["Joséphine"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kukutana tena na Jose\u0301", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kukutana tena na Élodie", ["Élodie"])).toBe(true);
    expect(againDeclineForCounterpart("sitaki kukutana tena na Élodie", ["Elo"])).toBe(false);
    expect(feedbackOf("nataka kukutana na José tena").again).toBe(true);
    expect(feedbackOf("nataka kukutana tena na José").again).toBe(true);
  });

  test("staff feedback stays unread across the person adjectives", () => {
    for (const adjective of ["mkali", "mkarimu", "mcheshi", "mzuri", "mwenye kuvutia", "wa kuchosha", "wa ajabu"]) {
      expect(feedbackOf(`mhudumu alikuwa ${adjective}`).sentiment, adjective).toBe("neutral");
      expect(feedbackOf(`mhudumu alikuwa ${adjective} sana`).sentiment, adjective).toBe("neutral");
    }
    expect(feedbackOf("mhudumu hana adabu").sentiment).toBe("neutral");
    expect(feedbackOf("alikuwa mcheshi").sentiment).toBe("positive");
    expect(feedbackOf("alikuwa wa kuchosha").sentiment).toBe("negative");
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["asante tena", "neutral", false],
      ["asante sana", "neutral", false],
      ["asante", "neutral", false],
      ["sina uhakika kama nataka kukutana tena", "neutral", false],
      ["labda nataka kukutana tena", "neutral", false],
      ["sijui kama nataka kukutana tena", "neutral", false],
      ["labda tukutane tena", "neutral", false],
      ["nilifurahia kahawa sana", "neutral", false],
      ["nilifurahia chakula", "neutral", false],
      ["nilifurahia muziki", "neutral", false],
      ["nilifurahia filamu", "neutral", false],
      ["sikufurahia kahawa", "neutral", false],
      ["kahawa hii nilifurahia sana", "neutral", false],
      ["muziki nilifurahia", "neutral", false],
      ["mkutano haukuwa wa kuchosha", "neutral", false],
      ["haukuwa wa kuchosha", "neutral", false],
      ["hakuwa mkali", "neutral", false],
      ["sikujisikia vibaya", "neutral", false],
      ["mkutano haukuwa mbaya", "neutral", false],
      ["filamu ilikuwa ya kuchosha", "neutral", false],
      ["chakula kilikuwa kitamu", "neutral", false],
      ["hali ya hewa ilikuwa nzuri", "neutral", false],
      ["mhudumu alikuwa mkali", "neutral", false],
      ["nataka kuiona filamu tena", "neutral", false],
      ["sitaki kuiona filamu tena", "neutral", false],
      ["nimechoka", "neutral", false],
      ["kahawa nyingine tafadhali", "neutral", false],
      ["anakuja kesho", "neutral", false],
      ["sijui", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["mkutano ni kesho saa moja", "neutral", false],
      ["filamu ilikuwa ya kuvutia", "neutral", false],
      ["kiti kilikuwa kigumu", "neutral", false],
      ["it was great, asante sana", "positive", false],
      ["kahawa ilikuwa nzuri sana", "neutral", false],
      ["hakuwa wa ajabu", "neutral", false],
      ["hali ya hewa ilikuwa mbaya", "neutral", false],
      ["mhudumu alikuwa mkarimu", "neutral", false],
      ["muziki ulikuwa mzuri", "neutral", false],
      ["kahawa nilifurahia", "neutral", false],
      ["labda ningependa kukutana tena", "neutral", false],
      ["sina uhakika", "neutral", false],
      ["filamu ilikuwa ya kufurahisha", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
