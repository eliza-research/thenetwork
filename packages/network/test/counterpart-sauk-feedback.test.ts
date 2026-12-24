import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Sauk counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "pêhki menwikenwi",
      "menwikenwi",
      "netêpethi",
      "kanawiweni menwikenwi",
      "kanawiweni pêhki menwikenwi",
      "kemenwênemene",
      "pêhki kemenwênemene",
      "ihkwêwa pêhki menwihkwêwiwa",
      "ihkwêwa menwihkwêwiwa",
      "ihkwêwa menwihkwêwiwa",
      "ihkwêwa pêhki menwihkwêwiwa",
      "pêhki menwikenwi, kemenwênemene",
      "netêpethi, kanawiweni menwikenwi",
      "ihkwêwa menwihkwêwiwa, kemenwênemene",
      "ihkwêwa pêhki menwihkwêwiwa, netêpethi",
      "menwikenwi, pêhki menwikenwi",
      "pêhki menwikenwi, pêhki kemenwênemene",
      "kanawiweni menwikenwi, ihkwêwa menwihkwêwiwa",
      "ihkwêwa pêhki menwihkwêwiwa, kemenwênemene",
      "kemenwênemene, menwikenwi",
      "pêhki kemenwênemene, ihkwêwa pêhki menwihkwêwiwa",
      "ihkwêwa menwihkwêwiwa",
      "ihkwêwa pêhki menwihkwêwiwa",
      "pêhki netêpethi",
      "ihkwêwa pêhki menwihkwêwiwa",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nemyâshipemâtethi",
      "ihkwêwa chakethiwa",
      "kanawiweni âkwi menwikenwini",
      "âkwi menwikenwini",
      "ihkwêwa myânâtethiwa",
      "âkwi menwênemenânini",
      "ihkwêwa myânâtethiwa",
      "netâhkomata",
      "pêhki netâhkomata",
      "nemyâshipemâtethi",
      "pêhki nemyâshipemâtethi",
      "anehkîhi menwikenwi",
      "âkwi têpethiyânini",
      "âkwi pêhki menwikenwini",
      "âkwi menwikenwini, netâhkomata",
      "nemyâshipemâtethi, kanawiweni âkwi menwikenwini",
      "pêhki netâhkomata, netâhkomata",
      "ihkwêwa myânâtethiwa, âkwi menwênemenânini",
      "anehkîhi menwikenwi, ihkwêwa chakethiwa",
      "netâhkomata, nemyâshipemâtethi",
      "âkwi pêhki menwikenwini, ihkwêwa myânâtethiwa",
      "nemyâshipemâtethi, kanawiweni âkwi menwikenwini",
      "ihkwêwa myânâtethiwa, âkwi menwênemenânini",
      "netâhkomata, ihkwêwa myânâtethiwa",
      "anehkîhi menwikenwi, kanawiweni âkwi menwikenwini",
      "netâhkomata, âkwi menwênemenânini",
      "pêhki netâhkomata, ihkwêwa myânâtethiwa",
      "pêhki netâhkomata, nemyâshipemâtethi",
      "âkwi têpethiyânini, nemyâshipemâtethi",
      "pêhki nemyâshipemâtethi, ihkwêwa chakethiwa",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "nâhkachi kîhnêwone",
      "kapôtwe kîhnêwone",
      "ana nâhkachi kîhnêwone",
      "ana marie nâhkachi kîhnêwone",
      "ana kapôtwe kîhnêwone",
      "ana marie kapôtwe kîhnêwone",
      "kapôtwe kîhnêwone",
      "alpha-beta nâhkachi kîhnêwone",
      "pêhki menwikenwi, nâhkachi kîhnêwone",
      "marko nâhkachi kîhnêwone",
      "marko kapôtwe kîhnêwone",
      "âkwi kehkênetamânini, nâhka nâhkachi kîhnêwone",
      "kapôtwe, nâhkachi kîhnêwone",
      "ihkwêwa kapôtwe kîhnêwone",
      "ihkwêwa kapôtwe kîhnêwone",
      "pêhki menwikenwi, nâhkachi kîhnêwone",
      "netêpethi, nâhkachi kîhnêwone",
      "josé nâhkachi kîhnêwone",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "âkwi nâhkachi nêwenânini",
      "âkwi nâhkachi nêwenânini",
      "âkwi kapôtwe nêwenânini",
      "âkwi pêhki nêwenânini",
      "âkwi kapôtwe nêwenânini",
      "ihkwêwa  âkwi nâhkachi nêwenânini",
      "pêhki menwikenwi, nâhka âkwi nâhkachi nêwenânini",
      "ihkwêwa âkwi kapôtwe nêwenânini",
      "ihkwêwa  âkwi kapôtwe nêwenânini",
      "pêhki menwikenwi, nâhka âkwi nâhkachi nêwenânini",
      "nemyâshipemâtethi, âkwi nâhkachi nêwenânini",
      "ihkwêwa âkwi nâhkachi nêwenânini",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana âkwi nâhkachi nêwenânini", ["Ana"]), "ana âkwi nâhkachi nêwenânini").toBe(true);
    expect(againDeclineForCounterpart("ana âkwi nâhkachi nêwenânini", ["Marko"]), "ana âkwi nâhkachi nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("marko âkwi nâhkachi nêwenânini", ["Marko"]), "marko âkwi nâhkachi nêwenânini").toBe(true);
    expect(againDeclineForCounterpart("ana âkwi kapôtwe nêwenânini", ["Ana"]), "ana âkwi kapôtwe nêwenânini").toBe(true);
    expect(againDeclineForCounterpart("ana marie âkwi nâhkachi nêwenânini", ["Ana Marie"]), "ana marie âkwi nâhkachi nêwenânini").toBe(true);
    expect(againDeclineForCounterpart("ana marie âkwi kapôtwe nêwenânini", ["Ana Marie"]), "ana marie âkwi kapôtwe nêwenânini").toBe(true);
    expect(againDeclineForCounterpart("ana marie âkwi kapôtwe nêwenânini", ["Ana"]), "ana marie âkwi kapôtwe nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("marko âkwi kapôtwe nêwenânini", ["Marko"]), "marko âkwi kapôtwe nêwenânini").toBe(true);
    expect(againDeclineForCounterpart("ana âkwi kapôtwe nêwenânini", ["Marko"]), "ana âkwi kapôtwe nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("josé âkwi nâhkachi nêwenânini", ["José"]), "josé âkwi nâhkachi nêwenânini").toBe(true);
    expect(againDeclineForCounterpart("josé âkwi nâhkachi nêwenânini", ["Jos"]), "josé âkwi nâhkachi nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("josé âkwi nâhkachi nêwenânini", ["José"]), "josé âkwi nâhkachi nêwenânini").toBe(true);
    expect(againDeclineForCounterpart("robin âkwi nâhkachi nêwenânini", ["Robin"]), "robin âkwi nâhkachi nêwenânini").toBe(true);
    expect(againDeclineForCounterpart("robin âkwi nâhkachi nêwenânini", ["Rob"]), "robin âkwi nâhkachi nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("jon âkwi nâhkachi nêwenânini", ["Jo"]), "jon âkwi nâhkachi nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("ana nâhkachi kîhnêwone", ["Ana"]), "ana nâhkachi kîhnêwone").toBe(false);
    expect(againDeclineForCounterpart("thâkiwâtowêweni âkwi nâhkachi nêwenânini", ["Ana"]), "thâkiwâtowêweni âkwi nâhkachi nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("nekya âkwi nâhkachi nêwenânini", ["Ana"]), "nekya âkwi nâhkachi nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("âkwi nâhkachi nêwenânini", ["Ana"]), "âkwi nâhkachi nêwenânini").toBe(true);
    expect(againDeclineForCounterpart("marko âkwi nâhkachi nêwenânini", ["Ana"]), "marko âkwi nâhkachi nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("âkwi kehkênetamânini, ana nâhkachi kîhnêwone", ["Ana"]), "âkwi kehkênetamânini, ana nâhkachi kîhnêwone").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta âkwi nâhkachi nêwenânini", ["Alpha-Beta"]), "alpha-beta âkwi nâhkachi nêwenânini").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta âkwi nâhkachi nêwenânini", ["Beta"]), "alpha-beta âkwi nâhkachi nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta âkwi nâhkachi nêwenânini", ["Alpha"]), "alpha-beta âkwi nâhkachi nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta âkwi kapôtwe nêwenânini", ["Alpha-Beta"]), "alpha-beta âkwi kapôtwe nêwenânini").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta âkwi kapôtwe nêwenânini", ["Beta"]), "alpha-beta âkwi kapôtwe nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("ana  âkwi nâhkachi nêwenânini", ["Ana"]), "ana  âkwi nâhkachi nêwenânini").toBe(true);
    expect(againDeclineForCounterpart("nekya âkwi kapôtwe nêwenânini", ["Ana"]), "nekya âkwi kapôtwe nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("ana âkwi nâhkachi nêwenânini", ["Ana", "Marko"]), "ana âkwi nâhkachi nêwenânini").toBe(true);
    expect(againDeclineForCounterpart("ana marie âkwi nâhkachi nêwenânini", ["Ana"]), "ana marie âkwi nâhkachi nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("nôtha âkwi nâhkachi nêwenânini", ["Marko"]), "nôtha âkwi nâhkachi nêwenânini").toBe(false);
    expect(againDeclineForCounterpart("josé âkwi kapôtwe nêwenânini", ["José"]), "josé âkwi kapôtwe nêwenânini").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["kapôtwe", "neutral", false],
      ["kapôtwe", "neutral", false],
      ["kewâwiyâmene, kapôtwe", "neutral", false],
      ["kapôtwe, pêhki menwikenwi", "positive", false],
      ["âkwi kehkênetamânini, nâhkachi kîhnêwone", "neutral", false],
      ["âkwi kehkênetamânini ana nâhkachi kîhnêwone", "neutral", false],
      ["âkwi kehkênetamânini, ana nâhkachi kîhnêwone", "neutral", false],
      ["nâhkachi kîhnêwone, nâhka âkwi kehkênetamânini", "neutral", false],
      ["âkwi kehkênetamânini, nâhka nâhkachi kîhnêwone", "neutral", true],
      ["âkwi kehkênetamânini, nâhka ana nâhkachi kîhnêwone", "neutral", true],
      ["thâkiwâtowêweni menwikenwi", "neutral", false],
      ["thâkiwâtowêweni pêhki menwikenwi", "neutral", false],
      ["thâkiwâtowêweni âkwi menwikenwini", "neutral", false],
      ["thâkiwâtowêweni pêhki menwikenwi", "neutral", false],
      ["pahkwêshikani menwikenwi", "neutral", false],
      ["pahkwêshikani âkwi menwikenwini", "neutral", false],
      ["kîshethwa pêhki menwihkwêwiwa", "neutral", false],
      ["kîshethwa myânâtethiwa", "neutral", false],
      ["mehtekwi menwikenwi", "neutral", false],
      ["kîshethwa myânâtethiwa", "neutral", false],
      ["wîkiyâpi menwikenwi", "neutral", false],
      ["ihkwêwa pahkwêshikani wîkiyâpi menwikenwi", "neutral", false],
      ["ihkwêwa pahkwêshikani wîkiyâpi âkwi menwikenwini", "neutral", false],
      ["mehtekwi âkwi menwikenwini", "neutral", false],
      ["pahkwêshikani menwikenwi", "neutral", false],
      ["thâkiwâtowêweni menwikenwi", "neutral", false],
      ["mehtekwi menwikenwi", "neutral", false],
      ["pahkwêshikani âkwi menwikenwini", "neutral", false],
      ["mehtekwi âkwi menwikenwini", "neutral", false],
      ["kîshethwa myânâtethiwa", "neutral", false],
      ["thâkiwâtowêweni nâhkachi kîhnêwone", "neutral", false],
      ["mehtekwi kapôtwe kîhnêwone", "neutral", false],
      ["nekya nâhkachi kîhnêwone", "neutral", false],
      ["nôtha nâhkachi kîhnêwone", "neutral", false],
      ["nekya âkwi nâhkachi nêwenânini", "neutral", false],
      ["nekya âkwi kapôtwe nêwenânini", "neutral", false],
      ["âkwi âhkomatamânini", "neutral", false],
      ["âkwi chakethichini", "neutral", false],
      ["wâthâpanwi", "neutral", false],
      ["wâthâpanwi wîkiyâpi", "neutral", false],
      ["ahô", "neutral", false],
      ["nemenwipemâtethi", "neutral", false],
      ["kapôtwe", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
