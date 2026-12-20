import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Croatian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "ona mi se jako svidjela", "sastanak je bio sjajan",
      "sastanak je bio jako ugodan", "razgovor je bio zanimljiv",
      "bilo je jako ugodno", "on je jako ljubazan",
      "među nama je bilo kemije", "kliknuli smo",
      "lako je razgovarati s njom", "puno smo se smijali",
      "sjajno smo se proveli", "imamo puno toga zajedničkog",
      "ona je ljubazna", "ona je jako zabavna",
      "on je zanimljiv", "drago mi je što smo se upoznali",
      "prošlo je jako dobro", "sjajno smo se zabavili",
      "bilo je zabavno", "večer je bila sjajna",
      "ona je simpatična", "oni su ljubazni",
      "sastanci su bili sjajni", "razgovori su bili zanimljivi",
      "jako sam uživao",
      "svidio mi se", "svidjela mi se",
      "razgovor mi se svidio", "sastanak mi se svidio",
      "kliknuli smo, ali svidio mi se",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nije bilo kemije", "nikakve kemije",
      "nismo kliknuli", "nemamo ništa zajedničko",
      "nemamo puno zajedničkog", "nije moj tip",
      "nije za mene", "ona mi se nije svidjela",
      "nisam se zabavio", "sastanak je bio dosadan",
      "razgovor je bio dosadan", "on je bio jako dosadan",
      "osjećao sam se neugodno", "bilo je neugodno",
      "on je bio grub", "ponašao se grubo",
      "ona je bila hladna", "sastanak je bio užasan",
      "bilo je užasno", "ona je čudna",
      "čudna atmosfera", "ništa posebno",
      "prošlo je jako loše", "nije bilo zabavno",
      "neugodno iskustvo", "bilo je dosadno",
      "nije mi se svidio", "on je čudan",
      "osjećala sam se neugodno", "sastanak je bio grozan",
      "razgovor je bio jako dosadan",
      "SASTANAK JE BIO JAKO DOSADAN",
      "sastanak je bio jako dosadan",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "htjela bih se opet naći", "želim je opet vidjeti",
      "želim ga opet vidjeti", "hajdemo se opet naći",
      "nadam se da ćemo se opet naći",
      "nadam se da ćemo se ponovno vidjeti",
      "želim opet vidjeti Anu",
      "želim opet vidjeti Morenu",
      "želim se opet naći s Anom",
      "želim se opet naći",
      "želim to ponoviti",
      "sastanak je bio sjajan, želim se opet naći",
      "htio bih se opet naći",
      "želim je ponovno vidjeti",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ne želim se opet naći", "ne želim je više vidjeti",
      "ne želim ga više vidjeti",
      "ne želim ponovni sastanak",
      "jednom je dovoljno", "nema smisla da se opet nađemo",
      "ne želim ih više vidjeti",
      "ne  želim  se  opet  naći",
      "više se ne želim nalaziti",
      "ne bih htjela opet se naći",
      "ne želim to ponoviti",
      "ne želim ga opet vidjeti",
      "ne želim je opet vidjeti",
      "ne želim ih ponovno vidjeti",
      "kliknuli smo, ali ne želim ga opet vidjeti",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ne želim opet vidjeti Anu", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim opet vidjeti Anu", ["Ivan"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim opet vidjeti Ivana", ["Ivan"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim se više nalaziti s Anom", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim se opet naći s Marijom", ["Marija"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim opet vidjeti Renée", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("želim opet vidjeti Anu", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim opet vidjeti film", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim opet vidjeti Anđelu", ["Anđela"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim opet vidjeti Anđelu", ["Irena"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim opet vidjeti more", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim opet vidjeti fotografije", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim opet vidjeti muzej", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim opet vidjeti hotel", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim se opet naći s muzejom", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne želim opet vidjeti Morenu", ["Morena"])).toBe(true);
  });

  test("a hedge about repeating is neither a yes nor a decline", () => {
    for (const sample of [
      "nisam sigurna da želim to ponoviti",
      "nisam siguran da želim to ponoviti",
      "ne znam želim li to ponoviti",
      "nisam baš sigurna da želim to ponoviti",
      "nisam više sigurna da želim to ponoviti",
      "nisam baš siguran da želim to ponoviti",
      "nisam više siguran želim li se opet naći",
      "nisam baš sigurna želim li se opet naći",
      "nisam sasvim sigurna da želim je opet vidjeti",
      "nisam potpuno siguran da želim to ponoviti",
      "ne znam baš želim li to ponoviti",
    ]) {
      expect(feedbackOf(sample).sentiment, sample).toBe("neutral");
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(false);
    }
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["hvala opet", "neutral", false],
      ["opet hvala", "neutral", false],
      ["puno hvala", "neutral", false],
      ["hvala", "neutral", false],
      ["nisam sigurna želim li se opet naći", "neutral", false],
      ["ne znam želim li je opet vidjeti", "neutral", false],
      ["nije bilo dosadno", "neutral", false],
      ["razgovor nije bio dosadan", "neutral", false],
      ["on nije bio grub", "neutral", false],
      ["nisam se osjećao neugodno", "neutral", false],
      ["nije bilo neugodno", "neutral", false],
      ["film je bio dosadan", "neutral", false],
      ["hrana je bila sjajna", "neutral", false],
      ["vrijeme je bilo lijepo", "neutral", false],
      ["konobar je bio grub", "neutral", false],
      ["želim opet pogledati film", "neutral", false],
      ["ne želim opet pogledati film", "neutral", false],
      ["umorna sam", "neutral", false],
      ["još jednu kavu, molim", "neutral", false],
      ["on stiže sutra", "neutral", false],
      ["ne znam", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["večera je bila sjajna", "neutral", false],
      ["sastanak je sutra u sedam", "neutral", false],
      ["film je bio zanimljiv", "neutral", false],
      ["stolica je bila neugodna", "neutral", false],
      ["it was great, hvala", "positive", false],
      ["nije mi se svidjela hrana", "neutral", false],
      ["ona nije čudna", "neutral", false],
      ["želim opet vidjeti film", "neutral", false],
      ["ne želim opet vidjeti film", "neutral", false],
      ["svidio mi se film", "neutral", false],
      ["nije mi se svidjela glazba", "neutral", false],
      ["glazba mi se svidjela", "neutral", false],
      ["film mi se nije svidio", "neutral", false],
      ["svidjela mi se glazba", "neutral", false],
      ["nisam sigurna da želim to ponoviti", "neutral", false],
      ["želim opet vidjeti more", "neutral", false],
      ["želim opet vidjeti fotografije", "neutral", false],
      ["ne želim opet vidjeti more", "neutral", false],
      ["ne želim opet vidjeti fotografije", "neutral", false],
      ["želim opet vidjeti muzej", "neutral", false],
      ["želim opet vidjeti hotel", "neutral", false],
      ["želim opet vidjeti restoran", "neutral", false],
      ["želim opet vidjeti mjesto", "neutral", false],
      ["želim opet vidjeti auto", "neutral", false],
      ["želim opet vidjeti kafić", "neutral", false],
      ["želim opet vidjeti kino", "neutral", false],
      ["želim opet vidjeti park", "neutral", false],
      ["želim opet vidjeti galeriju", "neutral", false],
      ["želim opet vidjeti kazalište", "neutral", false],
      ["ne želim opet vidjeti muzej", "neutral", false],
      ["ne želim opet vidjeti hotel", "neutral", false],
      ["ne želim opet vidjeti restoran", "neutral", false],
      ["želim se opet naći s muzejom", "neutral", false],
      ["ne želim se više nalaziti s hotelom", "neutral", false],
      ["svidio mi se muzej", "neutral", false],
      ["nije mi se svidjela galerija", "neutral", false],
      ["nisam baš sigurna da želim to ponoviti", "neutral", false],
      ["nisam više sigurna da želim to ponoviti", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
