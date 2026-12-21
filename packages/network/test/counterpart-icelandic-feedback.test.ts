import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Icelandic counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "þetta var frábært", "fundurinn var frábær",
      "samtalið var frábært", "stefnumótið var frábært",
      "þetta var yndislegt", "þetta var skemmtilegt",
      "ég naut þess virkilega", "ég skemmti mér vel",
      "ég hafði gaman", "þetta var mjög gaman",
      "við náðum vel saman", "það var góð tenging á milli okkar",
      "auðvelt að tala við hann", "auðvelt að tala við hana",
      "samtalið var auðvelt", "það gekk vel",
      "þetta gekk mjög vel", "hann er mjög indæll",
      "hún er mjög indæl", "hann er mjög skemmtilegur",
      "hún er mjög skemmtileg", "mér líkaði samtalið",
      "ég naut samtalisins",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "við eigum ekkert sameiginlegt", "við eigum lítið sameiginlegt",
      "það var engin tenging", "það var engin tenging á milli okkar",
      "það var engin kemía á milli okkar", "ekki mín týpa",
      "hann er ekki mín týpa", "ég naut þess ekki",
      "mér líkaði það ekki", "hann var dónalegur",
      "hún var dónaleg", "hann var ókurteis",
      "hún var ókurteis", "mér fannst óþægilegt",
      "þetta var óþægilegt", "þetta var leiðinlegt",
      "samtalið var leiðinlegt", "þetta var hræðilegt",
      "fundurinn var hræðilegur", "þetta var undarlegt",
      "andrúmsloftið var undarlegt", "þetta var svona í meðallagi",
      "þetta var ekki frábært", "samtalið var ekki frábært",
      "þetta gekk ekki vel", "ég skemmti mér ekki",
      "við náðum ekki vel saman",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "mig langar að hitta þig aftur", "ég vil hitta þig aftur",
      "ég vil sjá þig aftur", "mig langar að sjá þig aftur",
      "mig langar að hittast aftur", "ég vil hittast aftur",
      "hittumst aftur", "ég vona að við hittumst aftur",
      "mig langar að tala við þig aftur", "mig langar að hitta ana aftur",
      "ég vil hitta marko aftur", "mig langar að hitta ana maria aftur",
      "ég vil sjá ana aftur", "mig langar að hitta alpha-beta aftur",
      "þetta var frábært, mig langar að hitta þig aftur",
      "hittumst aftur fljótlega", "ég vona að við hittumst aftur fljótlega",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ég vil ekki hittast aftur", "ég vil ekki hitta þig aftur",
      "ég vil ekki sjá þig aftur", "mig langar ekki að hittast aftur",
      "mig langar ekki að hitta þig aftur", "mig langar ekki að sjá þig aftur",
      "ég hef engan áhuga á að hittast aftur", "ég hef engan áhuga á að hitta þig aftur",
      "ég vil frekar ekki hittast aftur", "ég vil frekar ekki hitta þig aftur",
      "einu sinni er nóg", "það er óþarfi að hittast aftur",
      "ég  vil ekki hittast aftur", "þetta gekk vel en ég vil ekki hittast aftur",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ég vil ekki hitta ana aftur", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ég vil ekki hitta ana aftur", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ég vil ekki hitta marko aftur", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("mig langar ekki að hitta ana aftur", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ég vil ekki sjá ana aftur", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ég vil frekar ekki hitta ana aftur", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ég hef engan áhuga á að hitta ana aftur", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ég hef engan áhuga á að sjá ana aftur", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mig langar ekki að sjá ana aftur", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ég vil ekki hitta ana maria aftur", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ég vil ekki hitta ana maria aftur", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ég vil ekki hitta josé aftur", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ég vil ekki hitta josé aftur", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("ég vil ekki hitta jose\u0301 aftur", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ég vil ekki hitta robin aftur", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("ég vil ekki hitta robin aftur", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("ég vil ekki hitta jon aftur", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("mig langar að hitta ana aftur", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mig langar að sjá myndina aftur", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ég vil ekki hitta bróður minn aftur", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ég vil ekki hitta þig aftur", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ég vil ekki hitta marko aftur", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ég er ekki viss, mig langar að hitta ana aftur", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ég vil ekki hitta alpha-beta aftur", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ég vil ekki hitta alpha-beta aftur", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ég vil ekki hitta alpha-beta aftur", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("mig langar ekki að hitta alpha-beta aftur", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("mig langar ekki að hitta alpha-beta aftur", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ég  vil ekki hitta ana aftur", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ég vil ekki hitta systur mína aftur", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["takk fyrir", "neutral", false],
      ["takk kærlega fyrir", "neutral", false],
      ["þakka þér fyrir", "neutral", false],
      ["takk fyrir aftur", "neutral", false],
      ["þakka þér fyrir aftur", "neutral", false],
      ["ég er ekki viss, mig langar að hitta þig aftur", "neutral", false],
      ["kannski hittumst við aftur", "neutral", false],
      ["ég er ekki viss, mig langar að hitta ana aftur", "neutral", false],
      ["mig langar að hitta þig aftur, en ég er ekki viss", "neutral", false],
      ["ég er ekki viss, en mig langar að hitta þig aftur", "neutral", true],
      ["ég er ekki viss, en mig langar að hitta ana aftur", "neutral", true],
      ["myndin var frábær", "neutral", false],
      ["myndin var leiðinleg", "neutral", false],
      ["kaffið var gott", "neutral", false],
      ["kaffið var vont", "neutral", false],
      ["maturinn var góður", "neutral", false],
      ["maturinn var vondur", "neutral", false],
      ["tónlistin var frábær", "neutral", false],
      ["veðrið var hræðilegt", "neutral", false],
      ["staðurinn var frábær", "neutral", false],
      ["starfsfólkið var indælt", "neutral", false],
      ["starfsfólkið var dónalegt", "neutral", false],
      ["stóllinn var óþægilegur", "neutral", false],
      ["mér líkaði kaffið", "neutral", false],
      ["mér líkaði ekki kaffið", "neutral", false],
      ["mér líkaði myndin", "neutral", false],
      ["mér líkaði tónlistin", "neutral", false],
      ["mig langar að sjá myndina aftur", "neutral", false],
      ["mig langar að heyra tónlistina aftur", "neutral", false],
      ["mig langar að hitta bróður minn aftur", "neutral", false],
      ["mig langar að hitta systur mína aftur", "neutral", false],
      ["ég vil ekki hitta bróður minn aftur", "neutral", false],
      ["ég vil ekki hitta systur mína aftur", "neutral", false],
      ["þetta var ekki leiðinlegt", "neutral", false],
      ["þetta var ekki óþægilegt", "neutral", false],
      ["hann var ekki dónalegur", "neutral", false],
      ["þetta var ekki undarlegt", "neutral", false],
      ["þetta var ekki hræðilegt", "neutral", false],
      ["ég er þreyttur", "neutral", false],
      ["ég er þreytt", "neutral", false],
      ["ég er svangur", "neutral", false],
      ["ég vinn á morgun", "neutral", false],
      ["við hittumst á morgun", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
