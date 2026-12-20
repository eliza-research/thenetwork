import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Serbian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "mnogo mi se dopao", "mnogo mi se dopala",
      "sastanak je bio sjajan", "razgovor je bio zanimljiv",
      "bilo je baš prijatno", "veoma je ljubazan",
      "između nas je bilo hemije", "lako se razgovaralo s njom",
      "mnogo smo se smejali", "lepo smo se proveli",
      "imamo mnogo zajedničkog", "je veoma ljubazna",
      "je veoma zanimljiva", "drago mi je što sam te upoznao",
      "sve je prošlo sjajno", "bilo nam je lepo",
      "bilo je zabavno", "veče je bilo divno",
      "je veoma simpatična", "bili su veoma ljubazni",
      "razgovori su bili zanimljivi", "sastanak je bio prijatan",
      "baš sam uživao", "dopao mi se",
      "много ми се допао",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nije bilo hemije", "nikakve hemije",
      "nemamo ništa zajedničko", "nemamo mnogo zajedničkog",
      "nije moj tip", "nije za mene",
      "nije mi se dopao", "nije mi se dopala",
      "nisam uživao", "sastanak je bio dosadan",
      "razgovor je bio dosadan", "veoma je dosadan",
      "bilo mi je neprijatno", "bilo je neprijatno",
      "bio je neljubazan", "bila je neljubazna",
      "bio je hladan", "sastanak je bio užasan",
      "bilo je užasno", "veoma je čudan",
      "čudna atmosfera", "nije bilo ništa posebno",
      "išlo je veoma loše", "nije bilo zabavno",
      "neprijatno iskustvo", "bilo je dosadno",
      "nismo se uklopili", "je veoma čudna",
      "nije bilo prijatno", "није било хемије",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "voleo bih da se ponovo vidimo", "volela bih da se ponovo vidimo",
      "voleo bih ponovo da ga vidim", "hajde da se ponovo vidimo",
      "nadam se da ćemo se ponovo videti",
      "želim da se ponovo vidimo",
      "voleo bih da se ponovo vidim s Anom",
      "volela bih da se ponovo vidim sa Stefanom",
      "voleo bih da ponovimo",
      "želim da ponovimo",
      "sastanak je bio sjajan, voleo bih da se ponovo vidimo",
      "voleo bih još jednom da se vidimo",
      "волео бих да се поново видимо",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ne želim da se ponovo vidimo", "ne želim više da ga vidim",
      "ne želim više da je vidim",
      "ne želim novi sastanak",
      "jednom je bilo dovoljno", "nema smisla da se ponovo vidimo",
      "ne želim više da se vidimo",
      "ne želim  da  se  ponovo  vidimo",
      "ne bih voleo da se ponovo vidimo",
      "ne bih volela da se ponovo vidimo",
      "više ne želim da se vidimo",
      "не желим да се поново видимо",
      "Ne želim da ponovimo.",
      "ne želim da to ponovimo",
      "НЕ ЖЕЛИМ ДА ПОНОВИМО.",
      "Ne zelim da  ponovimo.",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ne želim da se ponovo vidim s Anom", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim da se ponovo vidim s Anom", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim da se ponovo vidim s Markom", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("s Anom ne želim više da se vidim", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim da se s Anom ponovo vidim", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim da se ponovo vidim s Milicom", ["Milica"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim više da vidim Milicu", ["Milica"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim više da vidim Anu", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim Anu više da vidim", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim više da vidim Anu", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ne bih voleo da se ponovo vidim s Anom", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim više da vidim Marka", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim da se ponovo vidim s Petrom", ["Petar"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim ponovo da vidim Petra", ["Petar"])).toBe(true);
    expect(againDeclineForCounterpart("не желим да се поново видим с Аном", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("voleo bih da se ponovo vidim s Anom", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim još jednom da gledam film", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim da se ponovo vidim s Milošem", ["Miloš"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim da se ponovo vidim s Milošem", ["Милош"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim da se ponovo vidim s Milošem", ["Ivan"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim da se ponovo vidim s Đorđem", ["Đorđe"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["hvala još jednom", "neutral", false],
      ["još jednom hvala", "neutral", false],
      ["mnogo hvala", "neutral", false],
      ["hvala", "neutral", false],
      ["nisam siguran da li želim da se ponovo vidimo", "neutral", false],
      ["ne znam da li želim da se ponovo vidimo", "neutral", false],
      ["nisam sigurna da li želim da se ponovo vidimo", "neutral", false],
      ["možda bih voleo da se ponovo vidimo", "neutral", false],
      ["možda se ponovo vidimo", "neutral", false],
      ["ne znam da li želim da ponovimo", "neutral", false],
      ["Mnogo mi se dopala hrana.", "neutral", false],
      ["Mnogo mi se dopala kafa.", "neutral", false],
      ["film mi se dopao", "neutral", false],
      ["nije bilo dosadno", "neutral", false],
      ["razgovor nije bio dosadan", "neutral", false],
      ["nije bio neljubazan", "neutral", false],
      ["nije mi bilo neprijatno", "neutral", false],
      ["nije bilo neprijatno", "neutral", false],
      ["film je bio dosadan", "neutral", false],
      ["hrana je bila odlična", "neutral", false],
      ["vreme je bilo lepo", "neutral", false],
      ["konobar je bio neljubazan", "neutral", false],
      ["voleo bih još jednom da pogledam film", "neutral", false],
      ["ne želim još jednom da gledam film", "neutral", false],
      ["umoran sam", "neutral", false],
      ["još jednu kafu, molim", "neutral", false],
      ["dolazi sutra", "neutral", false],
      ["ne znam", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["večera je bila super", "neutral", false],
      ["sastanak je sutra u sedam", "neutral", false],
      ["film je bio zanimljiv", "neutral", false],
      ["stolica je bila neprijatna", "neutral", false],
      ["it was great, hvala", "positive", false],
      ["kafa mi se nije dopala", "neutral", false],
      ["nije čudan", "neutral", false],
      ["muzika mi se dopala", "neutral", false],
      ["nije mi se dopala kafa", "neutral", false],
      ["Nije mi se dopala ova kafa.", "neutral", false],
      ["Mnogo mi se dopala ova kafa.", "neutral", false],
      ["ova kafa mi se dopala", "neutral", false],
      ["ova kafa mi se nije dopala", "neutral", false],
      ["dopala mi se ta muzika", "neutral", false],
      ["nije mi se dopao ovaj film", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
