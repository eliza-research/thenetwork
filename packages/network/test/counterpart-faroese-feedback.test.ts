import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Faroese counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "fundurin var frálíkur", "fundurin var deiligur",
      "kvøldið var frálíkt", "samrøðan var góð",
      "mær dámdi fundin væl", "mær dámdi samrøðuna væl",
      "mær dámdi fundin", "tað var góð kemi millum okkum",
      "vit høvdu góða kemi",
      "tað er lætt at tosa við teg",
      "eg hevði tað stuttligt",
      "vit høvdu tað stuttligt saman",
      "eg føldi meg væl við tær",
      "tað gekk væl", "alt gekk væl",
      "tú ert vinarligur", "tú ert fittur",
      "fundurin var góður", "samrøðan var frálík",
      "kvøldið var deiligt", "vit hava nógv í felag",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "vit hava einki í felag",
      "vit hava ikki nógv í felag",
      "tað var eingin kemi millum okkum", "eingin kemi millum okkum",
      "vit klikkaðu ikki",
      "tú ert ikki mín typa",
      "mær dámdi ikki fundin", "fundurin var ikki góður",
      "eg hevði ikki stuttligt",
      "samrøðan gekk ikki væl", "tú vart ófólkaligur",
      "tú ert ófólkaligur", "fundurin var ikki frálíkur",
      "eg var ótilpassaður",
      "eg føldi meg ikki væl við tær",
      "fundurin var ræðuligur", "samrøðan var ræðulig",
      "fundurin var keðiligur", "samrøðan var keðilig",
      "fundurin var ótilpassaður", "stemningurin var ótilpassaður",
      "stemningurin var løgin", "fundurin var miðal",
      "fundurin var ikki serligur", "mær dámdi ikki samrøðuna",
      "vit passa ikki saman",
      "kvøldið var ræðuligt", "kvøldið var keðiligt",
      "samrøðan var ikki góð",
      "einki í felag",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "eg vil fegin møta tær aftur",
      "eg vil møta tær aftur",
      "eg vil fegin síggja teg aftur",
      "eg vil fegin síggja ana aftur",
      "eg vil fegin møta ana aftur",
      "eg vil fegin møta ana maria aftur",
      "eg vil fegin síggja ana maria aftur",
      "eg vóni, at vit møtast aftur",
      "vit kunnu møtast aftur", "vit møtast aftur",
      "eg vil fegin tosa við teg aftur",
      "eg vil fegin síggja alpha-beta aftur",
      "fundurin var frálíkur, eg vil fegin møta tær aftur",
      "eg vil fegin síggja marko aftur",
      "eg vil fegin møta marko aftur",
      "eg eri ikki vissur, men eg vil fegin møta tær aftur",
      "takk fyri, eg vil fegin møta tær aftur",
      "eg vil fegin síggja ana aftur snart",
      "eg vil gera hetta aftur",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "eg vil ikki møta tær aftur",
      "eg vil ikki síggja teg aftur",
      "eg havi ikki áhuga í at møta tær aftur",
      "eina ferð er nóg mikið", "eg havi ikki tørv á einum fundi afturat",
      "eg  vil ikki møta tær aftur",
      "tað gekk væl, men eg vil ikki møta tær aftur",
      "eg vil ikki møta tær aftur snart",
      "eg havi  ikki áhuga í at møta tær aftur",
      "fundurin var frálíkur, men eg vil ikki møta tær aftur",
      "vit hava einki í felag, eg vil ikki møta tær aftur",
      "eg vil ikki síggja teg aftur snart",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("eg vil ikki síggja ana aftur", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("eg vil ikki síggja ana aftur", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("eg vil ikki síggja marko aftur", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("eg vil ikki møta ana aftur", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("eg vil ikki møta ana maria aftur", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("eg vil ikki síggja ana maria aftur", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("eg vil ikki síggja ana maria aftur", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("eg havi ikki áhuga í at møta ana aftur", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("eg havi ikki áhuga í at møta ana aftur", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("eg vil ikki síggja josé aftur", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("eg vil ikki síggja josé aftur", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("eg vil ikki síggja josé aftur", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("eg vil ikki síggja robin aftur", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("eg vil ikki síggja robin aftur", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("eg vil ikki síggja jon aftur", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("eg vil fegin síggja ana aftur", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("eg vil ikki síggja filmin aftur", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("eg vil ikki síggja bróður mín aftur", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("eg vil ikki møta tær aftur", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("eg vil ikki síggja marko aftur", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("eg eri ikki vissur, eg vil fegin síggja ana aftur", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("eg vil ikki síggja alpha-beta aftur", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("eg vil ikki síggja alpha-beta aftur", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("eg vil ikki síggja alpha-beta aftur", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("eg vil ikki møta alpha-beta aftur", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("eg vil ikki møta alpha-beta aftur", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("eg  vil ikki síggja ana aftur", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("eg vil ikki síggja systur mína aftur", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("eg vil ikki síggja ana aftur", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("eg vil ikki møta ana maria aftur", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("eg vil ikki síggja bróður mín aftur", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("eg vil ikki síggja ana aftur snart", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["takk", "neutral", false],
      ["takk fyri", "neutral", false],
      ["takk aftur", "neutral", false],
      ["aftur takk", "neutral", false],
      ["eg eri ikki vissur, eg vil fegin møta tær aftur", "neutral", false],
      ["kanska vit møtast aftur", "neutral", false],
      ["eg eri ikki vissur, eg vil fegin síggja ana aftur", "neutral", false],
      ["eg vil fegin møta tær aftur, men eg eri ikki vissur", "neutral", false],
      ["eg eri ikki vissur, men eg vil fegin møta tær aftur", "neutral", true],
      ["eg eri ikki vissur, men eg vil fegin síggja ana aftur", "neutral", true],
      ["filmurin var frálíkur", "neutral", false],
      ["filmurin var keðiligur", "neutral", false],
      ["filmurin var ræðuligur", "neutral", false],
      ["kaffið var gott", "neutral", false],
      ["kaffið var ræðuligt", "neutral", false],
      ["maturin var góður", "neutral", false],
      ["maturin var ræðuligur", "neutral", false],
      ["tónleikurin var frálíkur", "neutral", false],
      ["veðrið var ræðuligt", "neutral", false],
      ["staðið var deiligt", "neutral", false],
      ["starvsfólkini vóru vinarlig", "neutral", false],
      ["starvsfólkini vóru ófólkalig", "neutral", false],
      ["stólurin var óhentur", "neutral", false],
      ["tónleikurin var keðiligur", "neutral", false],
      ["mær dámar kaffið", "neutral", false],
      ["mær dámar ikki kaffið", "neutral", false],
      ["mær dámar filmin", "neutral", false],
      ["mær dámar tónleikin", "neutral", false],
      ["mær dámar ikki filmin", "neutral", false],
      ["eg vil fegin síggja filmin aftur", "neutral", false],
      ["eg vil fegin hoyra tónleikin aftur", "neutral", false],
      ["eg vil fegin síggja bróður mín aftur", "neutral", false],
      ["eg vil fegin síggja systur mína aftur", "neutral", false],
      ["eg vil ikki síggja bróður mín aftur", "neutral", false],
      ["eg vil ikki síggja systur mína aftur", "neutral", false],
      ["fundurin var ikki keðiligur", "neutral", false],
      ["samrøðan var ikki keðilig", "neutral", false],
      ["tú vart ikki ófólkaligur", "neutral", false],
      ["fundurin var ikki løgin", "neutral", false],
      ["fundurin var ikki ræðuligur", "neutral", false],
      ["eg var ikki ótilpassaður", "neutral", false],
      ["eg eri troyttur", "neutral", false],
      ["eg eri svangur", "neutral", false],
      ["eg arbeiði í morgin", "neutral", false],
      ["eg síggji teg í morgin", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
