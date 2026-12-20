import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Danish counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "jeg kunne rigtig godt lide hende", "mødet var fantastisk",
      "mødet var virkelig hyggeligt", "samtalen var interessant",
      "det var virkelig dejligt", "han er virkelig sød",
      "vi havde god kemi", "vi klikkede godt",
      "nem at tale med", "vi grinede meget",
      "jeg havde det virkelig sjovt", "vi har meget til fælles",
      "hun er sød", "hun er virkelig sjov",
      "han er interessant", "dejligt at møde hende",
      "det gik rigtig godt", "vi havde det hyggeligt",
      "jeg nød mødet", "aftenen var dejlig",
      "hun er sympatisk", "de er søde",
      "han er venlig", "de er venlige",
      "møderne var fantastiske", "samtalerne var interessante",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "der var ingen kemi", "ingen kemi",
      "vi klikkede ikke", "vi har intet til fælles",
      "ikke meget til fælles", "ikke min type",
      "ikke noget for mig", "jeg kunne ikke lide ham",
      "jeg nød det ikke", "mødet var kedeligt",
      "samtalen var kedelig", "han var virkelig kedelig",
      "det føltes akavet", "det var ubehageligt",
      "det var akavet", "han var uhøflig",
      "han opførte sig uhøfligt", "han var kold",
      "mødet var forfærdeligt", "det var forfærdeligt",
      "han var mærkelig", "mærkelig stemning",
      "det var okay", "ikke noget særligt",
      "det gik helt galt", "det var ikke sjovt",
      "ubehagelig oplevelse", "jeg kedede mig",
      "vi passede ikke sammen", "vi klikkede slet ikke",
      "vi klikkede overhovedet ikke", "vi passede slet ikke sammen",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "jeg vil gerne mødes igen", "jeg vil gerne møde ham igen",
      "jeg vil gerne se hende igen", "lad os mødes igen",
      "jeg håber vi mødes igen", "jeg håber, at vi mødes igen",
      "jeg vil gerne møde Maria igen",
      "jeg kunne godt tænke mig at mødes igen",
      "jeg vil meget gerne se ham igen",
      "jeg vil gerne gøre det igen",
      "mødet var fantastisk, jeg vil gerne mødes igen",
      "jeg vil gerne mødes med ham igen",
      "jeg vil meget gerne mødes med hende igen",
      "jeg kunne godt tænke mig at mødes med hende igen",
      "jeg vil meget gerne gøre det igen",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "jeg vil ikke mødes igen", "jeg vil ikke møde ham igen",
      "jeg vil ikke se hende igen",
      "jeg har ikke lyst til at mødes igen",
      "én gang er nok", "der er ingen grund til at mødes igen",
      "jeg vil ikke møde dem igen",
      "jeg  vil  ikke  mødes  igen",
      "vi skal ikke mødes igen",
      "jeg ønsker ikke at mødes igen",
      "jeg vil ikke mødes med ham igen",
      "jeg vil ikke mødes med hende igen",
      "jeg vil ikke mødes med dem igen",
      "vi havde god kemi, men jeg vil ikke mødes med ham igen",
      "jeg har ikke lyst til at mødes med ham igen",
      "vi skal ikke mødes med hende igen",
      "jeg ønsker ikke at mødes med dem igen",
      "der er ingen grund til at mødes med ham igen",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("jeg vil ikke møde Maria igen", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("jeg vil ikke møde Maria igen", ["Jonas"])).toBe(false);
    expect(againDeclineForCounterpart("jeg vil ikke møde Jonas igen", ["Jonas"])).toBe(true);
    expect(againDeclineForCounterpart("jeg vil ikke se Freja igen", ["Freja"])).toBe(true);
    expect(againDeclineForCounterpart("jeg vil ikke møde Søren igen", ["Søren"])).toBe(true);
    expect(againDeclineForCounterpart("jeg vil ikke mødes med Maria igen", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("jeg vil ikke møde Renée igen", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("jeg vil gerne møde Maria igen", ["Maria"])).toBe(false);
    expect(againDeclineForCounterpart("jeg vil ikke mødes med Maria igen", ["Jonas"])).toBe(false);
  });

  test("praise with a decline stays positive but not again", () => {
    const sample = "vi havde god kemi, men jeg vil ikke mødes med ham igen";
    expect(feedbackOf(sample).sentiment).toBe("positive");
    expect(feedbackOf(sample).again).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["tak igen", "neutral", false],
      ["tak", "neutral", false],
      ["mange tak", "neutral", false],
      ["jeg er ikke sikker på, om jeg vil mødes igen", "neutral", false],
      ["jeg ved ikke, om jeg vil mødes igen", "neutral", false],
      ["det var ikke kedeligt", "neutral", false],
      ["samtalen var ikke kedelig", "neutral", false],
      ["han var ikke uhøflig", "neutral", false],
      ["det føltes ikke ubehageligt", "neutral", false],
      ["det var ikke akavet", "neutral", false],
      ["filmen var kedelig", "neutral", false],
      ["maden var fantastisk", "neutral", false],
      ["vejret var dejligt", "neutral", false],
      ["tjeneren var uhøflig", "neutral", false],
      ["tjeneren var venlig", "neutral", false],
      ["jeg vil gerne se filmen igen", "neutral", false],
      ["jeg vil meget gerne se filmen igen", "neutral", false],
      ["vi havde god kemi", "positive", false],
      ["vi klikkede godt", "positive", false],
      ["vi klikkede slet ikke", "negative", false],
      ["jeg er træt", "neutral", false],
      ["en kop kaffe mere, tak", "neutral", false],
      ["han kommer i morgen", "neutral", false],
      ["jeg ved det ikke", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["middagen var fantastisk", "neutral", false],
      ["mødet er i morgen klokken syv", "neutral", false],
      ["filmen var interessant", "neutral", false],
      ["stolen var ubehagelig", "neutral", false],
      ["it was great, tak", "positive", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
