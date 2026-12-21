import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Sami counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "deaivvadeapmi lei erenoamáš buorre", "deaivvadeapmi lei hui buorre",
      "eahket lei erenoamáš buorre", "ságastallan lei buorre",
      "mun liikon deaivvadeapmái hui ollu", "mun liikon ságastallamii hui ollu",
      "mun liikon deaivvadeapmái", "moai lea buorre kemiija",
      "mus lea buorre kemiija duinna",
      "munnje lei álki ságastallat duinna",
      "mus lei hui somá",
      "moai lei hui somá",
      "mun dovden bures duinna",
      "manai bures", "buot manai bures",
      "don leat ustitlaš", "don leat somá",
      "deaivvadeapmi lei buorre", "ságastallan lei erenoamáš buorre",
      "eahket lei buorre", "moai lea ollu oktasaččat",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "moai ean leat mihkkege oktasaččat",
      "moai ean leat ollu oktasaččat",
      "ii leat kemiija moai gaskkas", "moai ean leat kemiija",
      "moai ean heiven",
      "don it leat mu lágan",
      "mun in liikon deaivvadeapmái", "deaivvadeapmi ii lean buorre",
      "mus ii lean somá",
      "ságastallan ii mannan bures", "don ledjet bahá",
      "don leat bahá", "deaivvadeapmi ii lean erenoamáš buorre",
      "mun dovden eahpemugavaš",
      "mun dovden eahpemugavaš duinna",
      "deaivvadeapmi lei hirbmat", "ságastallan lei hirbmat",
      "deaivvadeapmi lei bahá", "ságastallan lei bahá",
      "deaivvadeapmi lei eahpemugavaš", "áibmu lei eahpemugavaš",
      "áibmu lei ipmaš", "deaivvadeapmi lei gaskamearálaš",
      "deaivvadeapmi ii lean erenoamáš", "mun in liikon ságastallamii",
      "moai ean leat heivvolaččat",
      "eahket lei hirbmat", "eahket lei bahá",
      "ságastallan ii lean buorre",
      "mihkkege oktasaččat",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "mun háliidan deaivvadit duinna fas",
      "mun háliidan oaidnit du fas",
      "mun háliidan oaidnit ana fas",
      "mun háliidan deaivvadit ana fas",
      "mun háliidan deaivvadit ana marie fas",
      "mun háliidan oaidnit ana marie fas",
      "mun doaivvun ahte moai deaivvadeatne fas",
      "moai sáhtte deaivvadit fas", "moai deaivvadeatne fas",
      "mun háliidan ságastallat duinna fas",
      "mun háliidan oaidnit alpha-beta fas",
      "deaivvadeapmi lei erenoamáš buorre, mun háliidan oaidnit du fas",
      "mun háliidan oaidnit marko fas",
      "mun háliidan deaivvadit marko fas",
      "mun in leat sihkar, muhto mun háliidan oaidnit du fas",
      "giitu ollu, mun háliidan oaidnit du fas",
      "mun háliidan oaidnit ana fas ihttin",
      "mun háliidan dahkat dán fas",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "mun in háliit deaivvadit duinna fas",
      "mun in háliit oaidnit du fas",
      "mus ii leat beroštupmi deaivvadit duinna fas",
      "oktai lea doarvái", "ii leat dárbu nuppi deaivvadeapmái",
      "mun  in háliit deaivvadit duinna fas",
      "manai bures, muhto mun in háliit oaidnit du fas",
      "mun in háliit deaivvadit duinna fas ihttin",
      "mus  ii leat beroštupmi deaivvadit duinna fas",
      "deaivvadeapmi lei erenoamáš buorre, muhto mun in háliit oaidnit du fas",
      "moai ean leat mihkkege oktasaččat, mun in háliit oaidnit du fas",
      "mun in háliit oaidnit du fas ihttin",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("mun in háliit oaidnit ana fas", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mun in háliit oaidnit ana fas", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("mun in háliit oaidnit marko fas", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("mun in háliit deaivvadit ana fas", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mun in háliit deaivvadit ana marie fas", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("mun in háliit oaidnit ana marie fas", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("mun in háliit oaidnit ana marie fas", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mus ii leat beroštupmi deaivvadit ana fas", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mus ii leat beroštupmi deaivvadit ana fas", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("mun in háliit oaidnit josé fas", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("mun in háliit oaidnit josé fas", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("mun in háliit oaidnit josé fas", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("mun in háliit oaidnit robin fas", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("mun in háliit oaidnit robin fas", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("mun in háliit oaidnit jon fas", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("mun háliidan oaidnit ana fas", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mun in háliit oaidnit filbma fas", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mun in háliit oaidnit mu vielja fas", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mun in háliit deaivvadit duinna fas", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mun in háliit oaidnit marko fas", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mun in leat sihkar, mun háliidan oaidnit ana fas", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mun in háliit oaidnit alpha-beta fas", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("mun in háliit oaidnit alpha-beta fas", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("mun in háliit oaidnit alpha-beta fas", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("mun in háliit deaivvadit alpha-beta fas", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("mun in háliit deaivvadit alpha-beta fas", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("mun  in háliit oaidnit ana fas", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mun in háliit oaidnit mu oabbá fas", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mun in háliit oaidnit ana fas", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("mun in háliit deaivvadit ana marie fas", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mun in háliit oaidnit mu vielja fas", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("mun in háliit oaidnit ana fas ihttin", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["giitu", "neutral", false],
      ["giitu ollu", "neutral", false],
      ["giitu fas", "neutral", false],
      ["fas giitu", "neutral", false],
      ["mun in leat sihkar, mun háliidan oaidnit du fas", "neutral", false],
      ["vejolaččat moai deaivvadeatne fas", "neutral", false],
      ["mun in leat sihkar, mun háliidan oaidnit ana fas", "neutral", false],
      ["mun háliidan oaidnit du fas, muhto mun in leat sihkar", "neutral", false],
      ["mun in leat sihkar, muhto mun háliidan oaidnit du fas", "neutral", true],
      ["mun in leat sihkar, muhto mun háliidan oaidnit ana fas", "neutral", true],
      ["filbma lei erenoamáš buorre", "neutral", false],
      ["filbma lei bahá", "neutral", false],
      ["filbma lei hirbmat", "neutral", false],
      ["káffe lei buorre", "neutral", false],
      ["káffe lei hirbmat", "neutral", false],
      ["borramuš lei buorre", "neutral", false],
      ["borramuš lei hirbmat", "neutral", false],
      ["musihkka lei erenoamáš buorre", "neutral", false],
      ["dálki lei hirbmat", "neutral", false],
      ["báiki lei čáppa", "neutral", false],
      ["bargit ledje ustitlaš", "neutral", false],
      ["bargit ledje bahát", "neutral", false],
      ["stuollu lei eahpemugavaš", "neutral", false],
      ["musihkka lei bahá", "neutral", false],
      ["mun liikon káffái", "neutral", false],
      ["mun in liiko káffái", "neutral", false],
      ["mun liikon filbmii", "neutral", false],
      ["mun liikon musihkkii", "neutral", false],
      ["mun in liiko filbmii", "neutral", false],
      ["mun háliidan geahččat filbma fas", "neutral", false],
      ["mun háliidan guldalit musihka fas", "neutral", false],
      ["mun háliidan oaidnit mu vielja fas", "neutral", false],
      ["mun háliidan oaidnit mu oabbá fas", "neutral", false],
      ["mun in háliit oaidnit mu vielja fas", "neutral", false],
      ["mun in háliit oaidnit mu oabbá fas", "neutral", false],
      ["deaivvadeapmi ii lean bahá", "neutral", false],
      ["ságastallan ii lean bahá", "neutral", false],
      ["don it lean bahá", "neutral", false],
      ["deaivvadeapmi ii lean ipmaš", "neutral", false],
      ["deaivvadeapmi ii lean hirbmat", "neutral", false],
      ["mun in dovden eahpemugavaš", "neutral", false],
      ["mun lean váibbaš", "neutral", false],
      ["mus lea nelgu", "neutral", false],
      ["mun barggan ihttin", "neutral", false],
      ["mun oainnán du ihttin", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
