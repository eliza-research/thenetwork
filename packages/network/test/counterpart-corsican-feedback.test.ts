import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Corsican counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "u scontru era assai piacevule", "u scontru era piacevule",
      "a cunversazione era piacevule", "a serata era assai piacevule",
      "u scontru era maravigliosu", "a cunversazione era maravigliosa",
      "u scontru era magnificu", "u scontru era bellu",
      "mi hè piaciutu assai u scontru", "mi hè piaciutu assai a cunversazione",
      "aghju passatu un bellu mumentu cun tè", "ci capimu bè",
      "avemu una bona chimica trà noi", "avemu assai in cumunu",
      "semu cumpatibili", "mi sentu à mio agiu",
      "hè faciule di parlà cun ellu", "hè faciule di parlà cun ella",
      "a cunversazione era faciule", "tuttu hè andatu bè",
      "u scontru hè andatu bè", "hè assai gentile",
      "hè una persona maravigliosa", "hè assai simpaticu",
      "sò cuntentu d'avè ti cunnisciutu", "mi sò divertita",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ùn avemu nunda in cumunu", "avemu pocu in cumunu",
      "ùn avemu micca assai in cumunu", "ùn ci hè chimica trà noi",
      "ùn semu cumpatibili", "a chimica manca",
      "ùn hè micca u mo tipu", "micca u mo tipu",
      "ùn mi hè piaciutu u scontru", "u scontru ùn era micca piacevule",
      "ùn sò cuntenta d'avè ti cunnisciutu", "ùn ci capimu bè",
      "a cunversazione ùn era micca faciule", "hè scortesu",
      "era scortesu", "mi sò sentitu scumudu",
      "mi sò sentita scumuda", "ùn mi sentu à mio agiu",
      "u scontru era noiosu", "a cunversazione era noiosa",
      "u scontru era imbarazzante", "u scontru era assai imbarazzante",
      "u scontru era terribile", "u scontru era assai terribile",
      "a cunversazione era terribile", "l'atmosfera era strana",
      "u scontru era stranu", "u scontru era mediocre",
      "u scontru era solu ordinariu", "u scontru era cusì cusì",
      "u scontru ùn era micca maravigliosu", "u scontru ùn hè micca andatu bè",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "vogliu scontratti torna", "vuleria scontratti torna",
      "vogliu vedeti torna", "vogliu scontrà torna",
      "vogliu scontrà ana torna", "vogliu vede ana torna",
      "vogliu scontrà ana maria torna", "vogliu vede ana maria torna",
      "speru chì ci scontreremu torna", "scontrèmuci torna",
      "scontrèmuci torna prestu", "vogliu parlà cun tè torna",
      "vogliu scontrà alpha-beta torna",
      "u scontru era maravigliosu, vogliu scontratti torna",
      "vogliu scontrà marko torna", "vogliu vede marko torna",
      "ùn sò micca sicuru, ma vogliu scontratti torna",
      "grazie assai, vogliu scontratti torna",
      "vogliu scontrà ana torna prestu",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ùn vogliu scontratti torna", "ùn vogliu vedeti torna",
      "ùn sò interessatu à scontratti torna", "ùn sò interessata à scontrà torna",
      "una volta basta", "un secondu scontru ùn hè micca necessariu",
      "ùn  vogliu scontratti torna",
      "u scontru hè andatu bè, ma ùn vogliu scontratti torna",
      "ùn vogliu scontratti torna prestu",
      "ùn  sò interessatu à scontratti torna",
      "u scontru era maravigliosu, ma ùn vogliu scontratti torna",
      "ùn avemu nunda in cumunu, ùn vogliu scontratti torna",
      "ùn sò interessata à scontratti torna prestu",
      "ùn vogliu vedeti torna prestu",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ùn vogliu scontrà ana torna", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ùn vogliu scontrà ana torna", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ùn vogliu scontrà marko torna", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ùn sò interessatu à scontrà ana torna", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ùn sò interessata à scontrà ana maria torna", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ùn vogliu scontrà ana maria torna", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ùn vogliu scontrà ana maria torna", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ùn vogliu vede ana torna", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ùn vogliu vede ana torna", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ùn vogliu scontrà josé torna", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ùn vogliu scontrà josé torna", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("ùn vogliu scontrà josé torna", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ùn vogliu scontrà robin torna", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("ùn vogliu scontrà robin torna", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("ùn vogliu scontrà jon torna", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("vogliu scontrà ana torna", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ùn vogliu vede u filmu torna", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ùn vogliu scontrà u mo fratellu torna", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ùn vogliu scontratti torna", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ùn vogliu scontrà marko torna", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ùn sò micca sicuru, vogliu scontrà ana torna", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ùn vogliu scontrà alpha-beta torna", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ùn vogliu scontrà alpha-beta torna", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ùn vogliu scontrà alpha-beta torna", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("ùn sò interessatu à scontrà alpha-beta torna", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ùn sò interessatu à scontrà alpha-beta torna", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ùn  vogliu scontrà ana torna", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ùn vogliu scontrà a mo surella torna", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ùn vogliu scontrà ana torna", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ùn sò interessata à scontrà ana maria torna", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ùn vogliu scontrà u mo fratellu torna", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ùn vogliu scontrà ana torna prestu", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["grazie", "neutral", false],
      ["grazie assai", "neutral", false],
      ["grazie torna", "neutral", false],
      ["torna grazie", "neutral", false],
      ["ùn sò micca sicuru, vogliu scontratti torna", "neutral", false],
      ["forse ci scontreremu torna", "neutral", false],
      ["ùn sò micca sicura, vogliu scontrà ana torna", "neutral", false],
      ["vogliu scontratti torna, ma ùn sò micca sicuru", "neutral", false],
      ["ùn sò micca sicuru, ma vogliu scontratti torna", "neutral", true],
      ["ùn sò micca sicuru, ma vogliu scontrà ana torna", "neutral", true],
      ["u filmu era maravigliosu", "neutral", false],
      ["u filmu era noiosu", "neutral", false],
      ["u filmu era piacevule", "neutral", false],
      ["u filmu era terribile", "neutral", false],
      ["u caffè era bonu", "neutral", false],
      ["u caffè era terribile", "neutral", false],
      ["u cibu era bonu", "neutral", false],
      ["u cibu era terribile", "neutral", false],
      ["a musica era maravigliosa", "neutral", false],
      ["u tempu era terribile", "neutral", false],
      ["u locu era maravigliosu", "neutral", false],
      ["u persunale era gentile", "neutral", false],
      ["u persunale era scortesu", "neutral", false],
      ["a sedia era scumuda", "neutral", false],
      ["mi piace u caffè", "neutral", false],
      ["ùn mi piace micca u caffè", "neutral", false],
      ["mi piace u filmu", "neutral", false],
      ["mi piace a musica", "neutral", false],
      ["ùn mi piace micca u filmu", "neutral", false],
      ["vogliu vede u filmu torna", "neutral", false],
      ["vogliu sente a musica torna", "neutral", false],
      ["vogliu scontrà u mo fratellu torna", "neutral", false],
      ["vogliu scontrà a mo surella torna", "neutral", false],
      ["ùn vogliu scontrà u mo fratellu torna", "neutral", false],
      ["ùn vogliu scontrà a mo surella torna", "neutral", false],
      ["u scontru ùn era micca noiosu", "neutral", false],
      ["a cunversazione ùn era micca noiosa", "neutral", false],
      ["ùn hè micca scortesu", "neutral", false],
      ["u scontru ùn era micca stranu", "neutral", false],
      ["u scontru ùn era micca terribile", "neutral", false],
      ["u scontru ùn era micca imbarazzante", "neutral", false],
      ["sò stancu", "neutral", false],
      ["sò stanca", "neutral", false],
      ["aghju fame", "neutral", false],
      ["travagliu dumane", "neutral", false],
      ["ci scontreremu dumane", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
