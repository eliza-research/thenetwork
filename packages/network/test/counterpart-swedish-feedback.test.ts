import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Swedish counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "Det var fantastiskt", "det var underbart", "det var jättebra",
      "det var riktigt roligt", "det var trevligt", "det var mysigt",
      "det gick riktigt bra", "vi skrattade mycket", "jag hade riktigt roligt",
      "jag hade en trevlig kväll", "lätt att prata med henne", "samtalet flöt bra",
      "det fanns kemi", "vi hade kemi", "det klickade direkt",
      "det klickade", "vi förstod varandra direkt", "vi kom bra överens",
      "hon är riktigt trevlig", "han är rolig", "jag tyckte hon var charmig",
      "bra stämning", "jag njöt", "hon är charmig",
      "det klickade verkligen", "vi klickade verkligen", "vi klickade direkt",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ingen kemi", "det fanns ingen kemi", "det klickade inte",
      "vi klickade inte", "vi förstod inte varandra", "inget gemensamt",
      "vi hade inget gemensamt", "lite gemensamt", "inte min typ",
      "han är inte min typ", "inte för mig", "jag tyckte inte om henne",
      "det gick inte bra", "det gick dåligt", "det var pinsamt",
      "jag kände mig obekväm", "han var oartig", "hon var ohövlig",
      "det var tråkigt", "samtalet var tråkigt", "han är tråkig",
      "hon är konstig", "det var konstigt", "dålig stämning",
      "det var sådär", "det var hemskt", "det var inte roligt",
      // An emphatic adverb before "inte" must not let the positive row win.
      "Det klickade verkligen inte.", "vi klickade verkligen inte",
      "det klickade faktiskt inte", "det klickade absolut inte",
      "det klickade tyvärr inte", "vi förstod verkligen inte varandra",
      "vi kom verkligen inte överens", "vi kom inte bra överens",
      "det fanns verkligen ingen kemi", "jag tyckte verkligen inte om henne",
      "det gick verkligen inte bra", "det gick inte riktigt bra",
      "det var verkligen inte roligt", "det var inte särskilt trevligt",
      "samtalet flöt inte bra", "samtalet flöt verkligen inte bra",
      "jag hade inte roligt", "jag hade verkligen inte roligt",
      "jag njöt inte", "jag njöt verkligen inte",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "jag vill träffa henne igen", "jag skulle gärna träffa henne igen", "jag vill gärna träffa honom igen",
      "jag vill se henne igen", "jag vill gärna ses igen", "vi borde ses igen",
      "vi måste ses igen", "jag hoppas vi ses igen", "jag vill ha en träff till",
      "låt oss göra det igen", "det var fantastiskt, jag vill träffa henne igen",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("declines read as no again", () => {
    const decline = [
      "jag vill inte träffa henne igen", "jag vill inte se honom igen", "jag vill helst inte träffa henne igen",
      "jag vill inte träffa någon igen", "ingen ny träff", "jag vill inte ha en ny träff",
      "vi ses inte igen", "jag vill inte ses igen",
      "jag vill verkligen inte träffa henne igen", "jag vill absolut inte se honom igen",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("jag vill inte träffa Maria igen", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("jag vill inte träffa Maria igen", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("jag vill helst inte träffa Maria igen", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("jag vill inte träffa Renée igen", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("jag vill inte se Maria igen", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("jag vill verkligen inte träffa Maria igen", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("jag vill verkligen inte träffa Maria igen", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("jag vill träffa Maria igen", ["Maria"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["tack igen", "neutral", false],
      ["tack", "neutral", false],
      ["tack så mycket igen", "neutral", false],
      ["jag vet inte om jag vill träffa henne igen", "neutral", false],
      ["jag vet inte om vi borde ses igen", "neutral", false],
      ["det var inte pinsamt", "neutral", false],
      ["han var inte oartig", "neutral", false],
      ["det var inte tråkigt", "neutral", false],
      ["det var inte hemskt", "neutral", false],
      ["det var verkligen inte pinsamt", "neutral", false],
      ["han var verkligen inte oartig", "neutral", false],
      ["det var verkligen inte tråkigt", "neutral", false],
      ["maten var god", "neutral", false],
      ["maten var fantastisk", "neutral", false],
      ["jag tyckte inte om restaurangen", "neutral", false],
      ["jag tyckte om maten", "neutral", false],
      ["filmen var tråkig", "neutral", false],
      ["lektionen var tråkig", "neutral", false],
      ["filmen var fantastisk", "neutral", false],
      ["servitrisen är trevlig", "neutral", false],
      ["läraren var oartig", "neutral", false],
      ["jag vill tillbaka till baren", "neutral", false],
      ["bra att veta", "neutral", false],
      ["jag har tråkigt", "neutral", false],
      ["stolen var obehaglig", "neutral", false],
      ["jag är trött", "neutral", false],
      ["jag vill inte se filmen igen", "neutral", false],
      ["jag vill se filmen igen", "neutral", false],
      ["det var sent", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["jag vill ha kaffe", "neutral", false],
      ["hon kommer imorgon", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
