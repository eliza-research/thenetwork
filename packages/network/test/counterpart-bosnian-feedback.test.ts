import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Bosnian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "sviđa mi se mnogo", "sviđa mi se",
      "sastanak je bio odličan", "razgovor je bio zanimljiv",
      "bilo je veoma ugodno", "on je veoma ljubazan",
      "bilo je hemije među nama", "bilo je lako razgovarati s njom",
      "mnogo smo se smijali", "lijepo smo se proveli",
      "imamo mnogo zajedničkog", "ona je veoma ljubazna",
      "ona je veoma zanimljiva", "drago mi je što sam te upoznao",
      "prošlo je veoma dobro", "odlično smo se proveli",
      "bilo je zabavno", "večer je bila divna",
      "ona je veoma simpatična", "bili su veoma ljubazni",
      "razgovori su bili zanimljivi", "razgovor je bio ugodan",
      "uživao sam mnogo", "mnogo mi se sviđa",
      "sastanak je bio veoma dobar",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nije bilo hemije", "bez hemije",
      "nemamo ništa zajedničko", "nemamo mnogo zajedničkog",
      "nije moj tip", "nije za mene",
      "ne sviđa mi se", "nisam uživao",
      "sastanak je bio dosadan", "razgovor je bio dosadan",
      "on je veoma dosadan", "osjećao sam se neugodno",
      "bilo je neugodno", "bio je nepristojan",
      "bila je nepristojna", "bio je hladan",
      "sastanak je bio užasan", "bilo je užasno",
      "on je veoma čudan", "čudna atmosfera",
      "nije bilo ništa posebno", "prošlo je veoma loše",
      "nije bilo zabavno", "neugodno iskustvo",
      "bilo je dosadno", "nismo kliknuli",
      "ona je veoma čudna", "nije bilo ugodno",
      "hemije nije bilo", "razgovor je bio neugodan",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "volio bih se ponovo vidjeti", "želim se ponovo vidjeti",
      "volio bih je ponovo vidjeti", "hajdemo se ponovo vidjeti",
      "nadam se da ćemo se ponovo vidjeti",
      "voljela bih se ponovo sastati",
      "volio bih se ponovo vidjeti s Anom",
      "volio bih ponovo vidjeti Marka",
      "volio bih ovo ponoviti",
      "želim ovo ponoviti",
      "sastanak je bio odličan, volio bih se ponovo vidjeti",
      "voljela bih ponovo vidjeti ga",
      "želim se ponovo sastati",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ne želim se ponovo vidjeti", "ne želim je više vidjeti",
      "ne želim ga više vidjeti",
      "ne želim drugi sastanak",
      "jednom je dovoljno", "nema smisla ponovo se vidjeti",
      "ne želim se više vidjeti",
      "ne želim  se  ponovo  vidjeti",
      "ne bih volio se ponovo vidjeti",
      "ne želim se vidjeti ponovo",
      "ne želim se ponovo vidjeti s njom",
      "Ne želim ovo ponoviti.",
      "ne želim se ponovo sastati",
      "NE ŽELIM OVO PONOVITI.",
      "Ne želim  ovo  ponoviti.",
      "ne želim više vidjeti ga",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ne želim se ponovo vidjeti s Anom", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim se ponovo vidjeti s Anom", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim se ponovo vidjeti s Markom", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("s Anom se ne želim ponovo vidjeti", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim se vidjeti s Anom ponovo", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim se ponovo vidjeti s Lejlom", ["Lejla"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim ponovo vidjeti Lejlu", ["Lejla"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim ponovo vidjeti Anu", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Anu ne želim više vidjeti", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim ponovo vidjeti Anu", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ne bih volio se ponovo vidjeti s Anom", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim ponovo vidjeti Marka", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim se ponovo vidjeti s Emirom", ["Emir"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim ponovo vidjeti Emira", ["Emir"])).toBe(true);
    expect(againDeclineForCounterpart("volio bih se ponovo vidjeti s Anom", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim ponovo vidjeti film", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim se više vidjeti s Anom", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim se ponovo vidjeti sa Sarom", ["Sara"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim se ponovo vidjeti sa Sarom", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim ponovo vidjeti Harisa", ["Haris"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim više vidjeti Anu", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim vidjeti Anu ponovo", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim se ponovo vidjeti s bratom", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["hvala još jednom", "neutral", false],
      ["mnogo hvala", "neutral", false],
      ["hvala", "neutral", false],
      ["nisam siguran da li želim se ponovo vidjeti", "neutral", false],
      ["ne znam da li želim se ponovo vidjeti", "neutral", false],
      ["nisam sigurna da li želim se ponovo vidjeti", "neutral", false],
      ["možda bih volio se ponovo vidjeti", "neutral", false],
      ["možda se ponovo vidimo", "neutral", false],
      ["ne znam da li želim ovo ponoviti", "neutral", false],
      ["Sviđa mi se mnogo hrana.", "neutral", false],
      ["Sviđa mi se mnogo kafa.", "neutral", false],
      ["film mi se sviđa", "neutral", false],
      ["nije bio dosadan", "neutral", false],
      ["sastanak nije bio dosadan", "neutral", false],
      ["nije bio nepristojan", "neutral", false],
      ["nisam se osjećao neugodno", "neutral", false],
      ["nije bilo užasno", "neutral", false],
      ["film je bio dosadan", "neutral", false],
      ["hrana je bila odlična", "neutral", false],
      ["vrijeme je bilo lijepo", "neutral", false],
      ["konobar je bio nepristojan", "neutral", false],
      ["volio bih ponovo vidjeti film", "neutral", false],
      ["ne želim ponovo vidjeti film", "neutral", false],
      ["umoran sam", "neutral", false],
      ["još jednu kafu, molim", "neutral", false],
      ["dolazi sutra", "neutral", false],
      ["ne znam", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["večera je bila divna", "neutral", false],
      ["sastanak je sutra u sedam", "neutral", false],
      ["film je bio zanimljiv", "neutral", false],
      ["stolica je bila neugodna", "neutral", false],
      ["it was great, hvala", "positive", false],
      ["kafa mi se ne sviđa", "neutral", false],
      ["nije čudan", "neutral", false],
      ["muzika mi se sviđa", "neutral", false],
      ["ne sviđa mi se kafa", "neutral", false],
      ["Ne sviđa mi se ova kafa.", "neutral", false],
      ["Sviđa mi se mnogo ova kafa.", "neutral", false],
      ["ova kafa mi se sviđa", "neutral", false],
      ["ova kafa mi se ne sviđa", "neutral", false],
      ["sviđa mi se ona muzika", "neutral", false],
      ["ne sviđa mi se ovaj film", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
