import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Nahuatl counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "cenca cualli", "cualli",
      "tlanamiquiliztli cenca cualli",
      "nicpactia",
      "onipaqui",
      "cenca onipaqui",
      "titopactiah",
      "cualli otitotlapohuique",
      "ahtle ohui otitotlapohuique",
      "otihuetzcaque",
      "cenca otihuetzcaque",
      "yehuatl cualli", "yehuatl cenca cualli",
      "onihuelittac",
      "cenca cualli, cenca onipaqui",
      "titopactiah, cualli otitotlapohuique",
      "nicpactia, otihuetzcaque",
      "yehuatl cualli, titopactiah",
      "cualli, onipaqui",
      "tlanamiquiliztli cualli, otihuetzcaque",
      "cualli otitotlapohuique, cenca onipaqui",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ahtle ticpiah in tlein titonenehuiah",
      "zan tepiton in tlein titonenehuiah",
      "amo titonenehuiah",
      "amo cualli",
      "amo nechpactia",
      "amo nicpactia",
      "yehuatl tlahueliloc",
      "yehuatl cenca tlahueliloc", "amo cualli onimomachili",
      "amo onipaqui",
      "onipinahuac",
      "amo tlapactia", "zan ihqui",
      "tlanamiquiliztli amo cualli",
      "amo cualli, onipinahuac",
      "amo titonenehuiah, ahtle ticpiah in tlein titonenehuiah",
      "amo tlapactia, onipinahuac",
      "yehuatl tlahueliloc, amo nicpactia",
      "zan ihqui, zan tepiton in tlein titonenehuiah",
      "amo cualli onimomachili, amo titonenehuiah",
      "tlanamiquiliztli amo cualli, amo onipaqui",
      "amo cualli, amo nicpactia",
      "onipinahuac, ahtle ticpiah in tlein titonenehuiah",
      "yehuatl cenca tlahueliloc, amo nicpactia",
      "amo cualli onimomachili, amo nechpactia",
      "zan ihqui, ahtle ticpiah in tlein titonenehuiah",
      "tlanamiquiliztli amo cualli, amo nicpactia",
      "amo onipaqui, amo nechpactia",
      "amo tlapactia, amo titonenehuiah",
      "amo cualli, amo cualli onimomachili",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "nicnequi occepa ticnamiquizque",
      "nicnequi occepa niquittaz",
      "nicnequi occepa niquittaz ana",
      "nicnequi occepa nicnamiquiz ana",
      "nicnequi occepa nicnamiquiz ana marie",
      "nicnequi occepa niquittaz ana marie",
      "nicnequi occepa ihuan nitlahtoz",
      "nicnequi occepa ana ihuan nitlahtoz",
      "nicnequi occepa nicnamiquiz alpha-beta",
      "cenca cualli, nicnequi occepa niquittaz",
      "nicnequi occepa nicnamiquiz marko",
      "nicnequi occepa niquittaz marko",
      "amo nicmati, yece nicnequi occepa ticnamiquizque",
      "tlazohcamati, nicnequi occepa ticnamiquizque",
      "nicnequi occepa nicnamiquiz ana moztla",
      "occe tlanamiquiliztli nicnequi",
      "onipaqui, nicnequi occepa ticnamiquizque",
      "titopactiah, nicnequi occepa niquittaz",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "amo nicnequi occepa ticnamiquizque",
      "amo nicnequi occepa niquittaz",
      "amo nicnequi occepa ihuan nitlahtoz",
      "aic occepa", "occe tlanamiquiliztli amo nicnequi",
      "amo nicnequi  occepa ticnamiquizque",
      "cenca cualli, yece amo nicnequi occepa niquittaz",
      "amo nicnequi occepa niquittaz moztla",
      "amo nicnequi  occepa ihuan nitlahtoz",
      "cenca cualli, yece amo nicnequi occepa ticnamiquizque",
      "ahtle ticpiah in tlein titonenehuiah, amo nicnequi occepa niquittaz",
      "amo nicnequi occepa ticnamiquizque moztla",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz ana", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz marko", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("amo nicnequi occepa niquittaz ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz ana marie", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("amo nicnequi occepa niquittaz ana marie", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("amo nicnequi occepa niquittaz ana marie", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi occepa ana ihuan nitlahtoz", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("amo nicnequi occepa ana ihuan nitlahtoz", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz josé", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz josé", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz jose\u0301", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz robin", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz robin", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz jon", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("nicnequi occepa nicnamiquiz ana", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi occepa niquittaz cine", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz nocniuh", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi occepa ticnamiquizque", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz marko", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicmati, nicnequi occepa nicnamiquiz ana", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz alpha-beta", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz alpha-beta", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz alpha-beta", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi occepa niquittaz alpha-beta", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("amo nicnequi occepa niquittaz alpha-beta", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi  occepa nicnamiquiz ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("amo nicnequi occepa nocniuh ihuan nitlahtoz", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz ana", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz ana marie", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz nocniuh", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("amo nicnequi occepa nicnamiquiz ana moztla", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["tlazohcamati", "neutral", false],
      ["tlazohcamati occepa", "neutral", false],
      ["occepa tlazohcamati", "neutral", false],
      ["tlazohcamati, cenca cualli", "positive", false],
      ["amo nicmati, nicnequi occepa ticnamiquizque", "neutral", false],
      ["ahzo nicnequi occepa niquittaz", "neutral", false],
      ["amo nicmati, nicnequi occepa nicnamiquiz ana", "neutral", false],
      ["nicnequi occepa ticnamiquizque, yece amo nicmati", "neutral", false],
      ["amo nicmati, yece nicnequi occepa ticnamiquizque", "neutral", true],
      ["amo nicmati, yece nicnequi occepa nicnamiquiz ana", "neutral", true],
      ["cine cualli", "neutral", false],
      ["cine amo cualli", "neutral", false],
      ["cine cenca cualli", "neutral", false],
      ["cafe cualli", "neutral", false],
      ["cafe amo cualli", "neutral", false],
      ["tlacualli cenca cualli", "neutral", false],
      ["tlacualli amo cualli", "neutral", false],
      ["cuicatl cualli", "neutral", false],
      ["quiahuitl amo cualli", "neutral", false],
      ["calli cualli", "neutral", false],
      ["tequitqui cualli", "neutral", false],
      ["tequitqui tlahueliloc", "neutral", false],
      ["cuicatl amo cualli", "neutral", false],
      ["nicpactia in cafe", "neutral", false],
      ["nicpactia in cine", "neutral", false],
      ["nicpactia in cuicatl", "neutral", false],
      ["amo nicpactia in cafe", "neutral", false],
      ["amo nicpactia in cuicatl", "neutral", false],
      ["amo nicpactia in tlacualli", "neutral", false],
      ["nicnequi occepa niquittaz cine", "neutral", false],
      ["nicnequi occepa cuicatl ihuan nitlahtoz", "neutral", false],
      ["nicnequi occepa nicnamiquiz nocniuh", "neutral", false],
      ["nicnequi occepa niquittaz nocniuh", "neutral", false],
      ["amo nicnequi occepa nicnamiquiz nocniuh", "neutral", false],
      ["amo nicnequi occepa nocniuh ihuan nitlahtoz", "neutral", false],
      ["amo onipinahuac", "neutral", false],
      ["yehuatl amo tlahueliloc", "neutral", false],
      ["nisiauhqui", "neutral", false],
      ["onicocox", "neutral", false],
      ["moztla nitequiti", "neutral", false],
      ["moztla niyaz", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
