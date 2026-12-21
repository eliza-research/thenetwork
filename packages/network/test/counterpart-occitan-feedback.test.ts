import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Occitan counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "l'encontre es estat excellent", "l'encontre es estat bèu",
      "la serada es estada excellenta", "la conversacion es estada bona",
      "l'encontre m'a agradat fòrça", "la conversacion m'a agradat fòrça",
      "l'encontre m'a agradat", "i a una bona quimia entre nosautres",
      "avèm una bona quimia",
      "es facil de parlar amb tu",
      "me soi plan divertit",
      "nos sèm plan divertits",
      "me soi sentit ben amb tu",
      "s'es plan passat", "tot s'es plan passat",
      "sès agradable", "sès simpatica",
      "l'encontre es estat bon", "la conversacion es estada excellenta",
      "la serada es estada bèla", "avèm fòrça en comun",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "avèm res en comun",
      "avèm pas gaire en comun",
      "i a pas de quimia entre nosautres", "ges de quimia entre nosautres",
      "avèm pas clicat",
      "sès pas mon tipe",
      "l'encontre m'a pas agradat", "l'encontre es pas estat bon",
      "me soi pas divertit",
      "la conversacion s'es pas plan passada", "sès estat maleducat",
      "sès maleducat", "l'encontre es pas estat excellent",
      "me soi sentit mal a l'aise",
      "me soi sentit mal amb tu",
      "l'encontre es estat orrìble", "la conversacion es estada terribla",
      "l'encontre es estat enutjós", "la conversacion es estada enutjosa",
      "l'encontre es estat incomòde", "l'atmosfèra es estada incomòda",
      "l'atmosfèra es estada estranha", "l'encontre es estat mediòcre",
      "l'encontre es estat res d'especial", "la conversacion m'a pas agradat",
      "sèm pas compatibles",
      "la serada es estada terribla", "la serada es estada enutjosa",
      "la conversacion es pas estada bona",
      "res en comun",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "vòli te rescontrar un autre còp",
      "vòli te veire un autre còp",
      "vòli veire ana un autre còp",
      "vòli rescontrar ana un autre còp",
      "vòli rescontrar ana maria un autre còp",
      "vòli veire ana maria un autre còp",
      "espèri que nos tornarem veire",
      "podèm nos tornar veire", "nos tornarem veire",
      "vòli parlar amb tu un autre còp",
      "vòli veire alpha-beta un autre còp",
      "l'encontre es estat excellent, vòli te veire un autre còp",
      "vòli veire marko un autre còp",
      "vòli rescontrar marko un autre còp",
      "soi pas segur, mas vòli te veire un autre còp",
      "mercés fòrça, vòli te veire un autre còp",
      "vòli veire ana un autre còp lèu",
      "vòli tornar far aquò",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "vòli pas te rescontrar un autre còp",
      "vòli pas te veire un autre còp",
      "ai pas d'interès a te rescontrar un autre còp",
      "un còp sufís", "ai pas besonh d'un autre encontre",
      "vòli  pas te rescontrar un autre còp",
      "s'es plan passat, mas vòli pas te veire un autre còp",
      "vòli pas te rescontrar un autre còp lèu",
      "ai  pas d'interès a te rescontrar un autre còp",
      "l'encontre es estat excellent, mas vòli pas te veire un autre còp",
      "avèm res en comun, vòli pas te veire un autre còp",
      "vòli pas te veire un autre còp lèu",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("vòli pas veire ana un autre còp", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("vòli pas veire ana un autre còp", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("vòli pas veire marko un autre còp", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("vòli pas rescontrar ana un autre còp", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("vòli pas rescontrar ana maria un autre còp", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("vòli pas veire ana maria un autre còp", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("vòli pas veire ana maria un autre còp", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ai pas d'interès a rescontrar ana un autre còp", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ai pas d'interès a rescontrar ana un autre còp", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("vòli pas veire josé un autre còp", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("vòli pas veire josé un autre còp", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("vòli pas veire josé un autre còp", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("vòli pas veire robin un autre còp", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("vòli pas veire robin un autre còp", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("vòli pas veire jon un autre còp", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("vòli veire ana un autre còp", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("vòli pas veire lo film un autre còp", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("vòli pas veire mon fraire un autre còp", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("vòli pas te rescontrar un autre còp", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("vòli pas veire marko un autre còp", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("soi pas segur, vòli veire ana un autre còp", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("vòli pas veire alpha-beta un autre còp", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("vòli pas veire alpha-beta un autre còp", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("vòli pas veire alpha-beta un autre còp", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("vòli pas rescontrar alpha-beta un autre còp", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("vòli pas rescontrar alpha-beta un autre còp", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("vòli  pas veire ana un autre còp", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("vòli pas veire ma sòrre un autre còp", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("vòli pas veire ana un autre còp", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("vòli pas rescontrar ana maria un autre còp", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("vòli pas veire mon fraire un autre còp", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("vòli pas veire ana un autre còp lèu", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["mercés", "neutral", false],
      ["mercés fòrça", "neutral", false],
      ["mercés tornarmai", "neutral", false],
      ["tornarmai mercés", "neutral", false],
      ["soi pas segur, vòli te veire un autre còp", "neutral", false],
      ["benlèu nos tornarem veire", "neutral", false],
      ["soi pas segur, vòli veire ana un autre còp", "neutral", false],
      ["vòli te veire un autre còp, mas soi pas segur", "neutral", false],
      ["soi pas segur, mas vòli te veire un autre còp", "neutral", true],
      ["soi pas segur, mas vòli veire ana un autre còp", "neutral", true],
      ["lo film es estat excellent", "neutral", false],
      ["lo film es estat enutjós", "neutral", false],
      ["lo film es estat orrìble", "neutral", false],
      ["lo cafè es estat bon", "neutral", false],
      ["lo cafè es estat orrìble", "neutral", false],
      ["lo manjar es estat bon", "neutral", false],
      ["lo manjar es estat orrìble", "neutral", false],
      ["la musica es estada excellenta", "neutral", false],
      ["lo temps es estat orrìble", "neutral", false],
      ["lo luòc es estat bèu", "neutral", false],
      ["lo personal es estat agradable", "neutral", false],
      ["lo personal es estat maleducat", "neutral", false],
      ["la cadièra es estada incomòda", "neutral", false],
      ["la musica es estada enutjosa", "neutral", false],
      ["m'agrada lo cafè", "neutral", false],
      ["m'agrada pas lo cafè", "neutral", false],
      ["m'agrada lo film", "neutral", false],
      ["m'agrada la musica", "neutral", false],
      ["m'agrada pas lo film", "neutral", false],
      ["vòli veire lo film un autre còp", "neutral", false],
      ["vòli escotar la musica un autre còp", "neutral", false],
      ["vòli veire mon fraire un autre còp", "neutral", false],
      ["vòli veire ma sòrre un autre còp", "neutral", false],
      ["vòli pas veire mon fraire un autre còp", "neutral", false],
      ["vòli pas veire ma sòrre un autre còp", "neutral", false],
      ["l'encontre es pas estat enutjós", "neutral", false],
      ["la conversacion es pas estada enutjosa", "neutral", false],
      ["sès pas estat maleducat", "neutral", false],
      ["l'encontre es pas estat estranh", "neutral", false],
      ["l'encontre es pas estat orrìble", "neutral", false],
      ["me soi pas sentit mal a l'aise", "neutral", false],
      ["soi fatigat", "neutral", false],
      ["ai fam", "neutral", false],
      ["trabalhi deman", "neutral", false],
      ["te veirai deman", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
