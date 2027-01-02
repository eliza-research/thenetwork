import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Igbo counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "oma nke ukwuu",
      "oma",
      "obi di anyi uto",
      "o di mfe ikwu okwu",
      "o di mfe nke ukwuu ikwu okwu",
      "obi di m uto",
      "obi di m uto nke ukwuu",
      "nwanyi oma nke ukwuu",
      "nwanyi oma",
      "nwanyi mara mma",
      "nwanyi mara mma nke ukwuu",
      "oma nke ukwuu, obi di m uto",
      "obi di anyi uto, o di mfe ikwu okwu",
      "nwanyi mara mma, obi di m uto",
      "nwanyi oma nke ukwuu, obi di anyi uto",
      "oma, oma nke ukwuu",
      "oma nke ukwuu, obi di m uto nke ukwuu",
      "o di mfe ikwu okwu, nwanyi mara mma",
      "nwanyi oma nke ukwuu, obi di m uto",
      "obi di m uto, oma",
      "obi di m uto nke ukwuu, nwanyi oma nke ukwuu",
      "nwanyi nwere anuri",
      "nwanyi nwere anuri nke ukwuu",
      "ezigbo oma",
      "ezigbo nwanyi",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "onweghi mmadu",
      "mmadu ole na ole",
      "o siri ike ikwu okwu",
      "o dighi mma",
      "nwanyi adighi mma",
      "obi adighi m uto",
      "nwanyi na-ekwu ugha",
      "nwanyi na-ekwu ugha nke ukwuu",
      "ahu adighi m",
      "ahu adighi m cha cha",
      "o di oku",
      "ahu adighi m cha cha",
      "oma obere",
      "ahu adighi m",
      "obi adighi anyi uto",
      "o dighi mma cha cha",
      "o dighi mma, ahu adighi m",
      "onweghi mmadu, o siri ike ikwu okwu",
      "ahu adighi m cha cha, ahu adighi m",
      "nwanyi na-ekwu ugha nke ukwuu, obi adighi m uto",
      "oma obere, mmadu ole na ole",
      "ahu adighi m, onweghi mmadu",
      "o dighi mma cha cha, nwanyi adighi mma",
      "o di oku, o siri ike ikwu okwu",
      "nwanyi na-ekwu ugha, obi adighi m uto",
      "ahu adighi m, nwanyi adighi mma",
      "oma obere, o siri ike ikwu okwu",
      "ahu adighi m, obi adighi m uto",
      "ahu adighi m cha cha, nwanyi adighi mma",
      "ahu adighi m cha cha, onweghi mmadu",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "anyi ga-ahu ozo",
      "anyi ga-ahu ozo",
      "achoro m ihu ana ozo",
      "achoro m ihu ana marie ozo",
      "achoro m ikwu okwu na ana ozo",
      "achoro m ikwu okwu na ana marie ozo",
      "anyi ga-ekwu okwu ozo",
      "achoro m ihu alpha-beta ozo",
      "oma nke ukwuu, anyi ga-ahu ozo",
      "achoro m ihu marko ozo",
      "achoro m ikwu okwu na marko ozo",
      "aghotaghi m, mana anyi ga-ahu ozo",
      "ka o di, anyi ga-ahu ozo",
      "achoro m ikwu okwu na nwanyi ozo",
      "achoro m ikwu okwu na nwanyi ozo",
      "oma nke ukwuu, anyi ga-ahu ozo",
      "obi di anyi uto, anyi ga-ahu ozo",
      "achoro m ihu josé ozo",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "achoghi m ihu ya ozo",
      "achoghi m ihu ya ozo",
      "achoghi m ikwu okwu ozo",
      "achoghi m cha cha",
      "achoghi m ikwu okwu ozo",
      "achoghi  m ihu ya ozo",
      "oma nke ukwuu, mana achoghi m ihu ya ozo",
      "achoghi m ikwu okwu na nwanyi ozo",
      "achoghi  m ikwu okwu ozo",
      "oma nke ukwuu, mana achoghi m ihu ya ozo",
      "onweghi mmadu, achoghi m ihu ya ozo",
      "achoghi m ihu nwanyi ozo",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("achoghi m ihu ana ozo", ["Ana"]), "achoghi m ihu ana ozo").toBe(true);
    expect(againDeclineForCounterpart("achoghi m ihu ana ozo", ["Marko"]), "achoghi m ihu ana ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ihu marko ozo", ["Marko"]), "achoghi m ihu marko ozo").toBe(true);
    expect(againDeclineForCounterpart("achoghi m ikwu okwu na ana ozo", ["Ana"]), "achoghi m ikwu okwu na ana ozo").toBe(true);
    expect(againDeclineForCounterpart("achoghi m ihu ana marie ozo", ["Ana Marie"]), "achoghi m ihu ana marie ozo").toBe(true);
    expect(againDeclineForCounterpart("achoghi m ikwu okwu na ana marie ozo", ["Ana Marie"]), "achoghi m ikwu okwu na ana marie ozo").toBe(true);
    expect(againDeclineForCounterpart("achoghi m ikwu okwu na ana marie ozo", ["Ana"]), "achoghi m ikwu okwu na ana marie ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ikwu okwu na marko ozo", ["Marko"]), "achoghi m ikwu okwu na marko ozo").toBe(true);
    expect(againDeclineForCounterpart("achoghi m ikwu okwu na ana ozo", ["Marko"]), "achoghi m ikwu okwu na ana ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ihu josé ozo", ["José"]), "achoghi m ihu josé ozo").toBe(true);
    expect(againDeclineForCounterpart("achoghi m ihu josé ozo", ["Jos"]), "achoghi m ihu josé ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ihu josé ozo", ["José"]), "achoghi m ihu josé ozo").toBe(true);
    expect(againDeclineForCounterpart("achoghi m ihu robin ozo", ["Robin"]), "achoghi m ihu robin ozo").toBe(true);
    expect(againDeclineForCounterpart("achoghi m ihu robin ozo", ["Rob"]), "achoghi m ihu robin ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ihu jon ozo", ["Jo"]), "achoghi m ihu jon ozo").toBe(false);
    expect(againDeclineForCounterpart("achoro m ihu ana ozo", ["Ana"]), "achoro m ihu ana ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ihu asusu ozo", ["Ana"]), "achoghi m ihu asusu ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ihu nne ozo", ["Ana"]), "achoghi m ihu nne ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ihu ya ozo", ["Ana"]), "achoghi m ihu ya ozo").toBe(true);
    expect(againDeclineForCounterpart("achoghi m ihu marko ozo", ["Ana"]), "achoghi m ihu marko ozo").toBe(false);
    expect(againDeclineForCounterpart("aghotaghi m, achoro m ihu ana ozo", ["Ana"]), "aghotaghi m, achoro m ihu ana ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ihu alpha-beta ozo", ["Alpha-Beta"]), "achoghi m ihu alpha-beta ozo").toBe(true);
    expect(againDeclineForCounterpart("achoghi m ihu alpha-beta ozo", ["Beta"]), "achoghi m ihu alpha-beta ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ihu alpha-beta ozo", ["Alpha"]), "achoghi m ihu alpha-beta ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ikwu okwu na alpha-beta ozo", ["Alpha-Beta"]), "achoghi m ikwu okwu na alpha-beta ozo").toBe(true);
    expect(againDeclineForCounterpart("achoghi m ikwu okwu na alpha-beta ozo", ["Beta"]), "achoghi m ikwu okwu na alpha-beta ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ihu  ana ozo", ["Ana"]), "achoghi m ihu  ana ozo").toBe(true);
    expect(againDeclineForCounterpart("achoghi m ikwu okwu na nne ozo", ["Ana"]), "achoghi m ikwu okwu na nne ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ihu ana ozo", ["Ana", "Marko"]), "achoghi m ihu ana ozo").toBe(true);
    expect(againDeclineForCounterpart("achoghi m ihu ana marie ozo", ["Ana"]), "achoghi m ihu ana marie ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ihu nna ozo", ["Marko"]), "achoghi m ihu nna ozo").toBe(false);
    expect(againDeclineForCounterpart("achoghi m ikwu okwu na josé ozo", ["José"]), "achoghi m ikwu okwu na josé ozo").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ka o di", "neutral", false],
      ["ka o di", "neutral", false],
      ["daalu nke ukwuu, ka o di", "neutral", false],
      ["ka o di, oma nke ukwuu", "positive", false],
      ["aghotaghi m, anyi ga-ahu ozo", "neutral", false],
      ["aghotaghi m achoro m ihu ana ozo", "neutral", false],
      ["aghotaghi m, achoro m ihu ana ozo", "neutral", false],
      ["anyi ga-ahu ozo, mana aghotaghi m", "neutral", false],
      ["aghotaghi m, mana anyi ga-ahu ozo", "neutral", true],
      ["aghotaghi m, mana achoro m ihu ana ozo", "neutral", true],
      ["asusu oma", "neutral", false],
      ["asusu nwere anuri", "neutral", false],
      ["asusu adighi mma", "neutral", false],
      ["asusu oma nke ukwuu", "neutral", false],
      ["nri oma", "neutral", false],
      ["nri adighi mma", "neutral", false],
      ["onwa oma nke ukwuu", "neutral", false],
      ["onwa adighi mma", "neutral", false],
      ["ifuru oma", "neutral", false],
      ["onwa adighi mma", "neutral", false],
      ["ulo oma", "neutral", false],
      ["nwanyi nri ulo oma", "neutral", false],
      ["nwanyi nri ulo adighi mma", "neutral", false],
      ["ifuru adighi mma", "neutral", false],
      ["nri oma", "neutral", false],
      ["asusu oma", "neutral", false],
      ["ifuru oma", "neutral", false],
      ["nri adighi mma", "neutral", false],
      ["ifuru adighi mma", "neutral", false],
      ["onwa adighi mma", "neutral", false],
      ["achoro m ihu asusu ozo", "neutral", false],
      ["achoro m ikwu okwu na ifuru ozo", "neutral", false],
      ["achoro m ihu nne ozo", "neutral", false],
      ["achoro m ihu nna ozo", "neutral", false],
      ["achoghi m ihu nne ozo", "neutral", false],
      ["achoghi m ikwu okwu na nne ozo", "neutral", false],
      ["anaghi m aria oria", "neutral", false],
      ["nwanyi anaghi ekwu ugha", "neutral", false],
      ["ututu oma", "neutral", false],
      ["ututu ulo", "neutral", false],
      ["nno", "neutral", false],
      ["obi di m uto izute gi", "neutral", false],
      ["ka e mesia", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
