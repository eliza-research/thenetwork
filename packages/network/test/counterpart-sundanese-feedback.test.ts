import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Sundanese counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "alus pisan", "pikaresepeun pisan",
      "bungah panggih jeung maneh", "obrolanana alus pisan",
      "urang cocok pisan", "kuring jeung manehna cocok pisan",
      "kuring seuri terus", "manehna bageur pisan",
      "manehna lucu pisan", "rasana genah",
      "waktuna pikaresepeun pisan", "patepunganana alus pisan",
      "obrolanana rame", "obrolanana gampang",
      "karesepna sarua", "nyambung pisan",
      "bungah panggih jeung manehna", "kuring bungah pisan",
      "bungah pisan panggih jeung maneh", "manehna someah",
      "obrolanana nyambung pisan", "gampang diajak ngobrol",
      "ngobrolna gampang pisan", "rasana genah pisan",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "teu aya kecocokan", "teu aya nu sarua",
      "urang teu cocok", "teu cocok pisan",
      "karesep teu aya nu sarua", "obrolanana teu pikaresepeun",
      "lain tipe kuring", "lain karesep kuring",
      "kuring teu resep pisan", "kuring teu resep",
      "obrolanana pikaboseneun", "patepunganana pikaboseneun",
      "pikaboseneun pisan", "kuring teu genah",
      "rasana aneh", "suasanana rasana aneh",
      "manehna teu sopan", "manehna kasar",
      "manehna kasar pisan", "patepunganana awon pisan",
      "biasa wae", "teu aya nu bisa diobrolkeun",
      "ngobrol jeung manehna hese", "rasana kagok",
      "kuring kagok pisan", "patepunganana teu pikaresepeun",
      "kitu wae", "obrolanana pikaboseneun pisan",
      "kuring teu genah pisan", "urang teu nyambung",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "hayang panggih deui", "bungah lamun panggih deui",
      "hayang ngobrol deui", "hayang panggih deui jeung manehna",
      "hayang panggih ana deui", "hayang panggih ana maria deui",
      "enya hayang panggih deui", "panggih deui nya",
      "bungah lamun bisa panggih deui", "hayang panggih deui jeung maneh",
      "hayang ngobrol deui jeung ana", "kuring hayang panggih deui",
      "hayang panggih sakali deui", "kuring hayang panggih sakali deui",
      "hayang panggih sakali deui jeung maneh", "hayang ngobrol deui jeung manehna",
      "hayang panggih alpha-beta deui",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "teu hayang panggih deui", "teu hayang panggih sakali deui",
      "teu hayang ngobrol deui", "teu hayang panggih deui jeung manehna",
      "teu hayang panggih deui jeung maneh", "sakali wae cukup",
      "keur kuring sakali wae cukup", "teu aya rencana panggih deui",
      "teu hayang ngobrol deui jeung manehna", "teu hayang  panggih deui",
      "teu aya kahayang panggih deui", "teu perlu panggih deui",
      "kuring teu hayang panggih deui", "teu hoyong panggih deui",
      "teu perlu panggih sakali deui", "abdi teu hoyong tepang deui",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("teu hayang panggih ana deui", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang panggih ana deui", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("teu hayang panggih marko deui", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang panggih deui jeung ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang ngobrol deui jeung ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang panggih ana maria deui", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang panggih ana maria deui", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("teu hayang panggih ana maria sakali deui", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang panggih josé deui", ["Jos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang panggih josé deui", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("teu hayang panggih josé deui", ["Jos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang panggih robin deui", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang panggih robin deui", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("teu hayang panggih jon deui", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("hayang panggih ana deui", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("hayang nongton film deui", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("teu hayang panggih adi kuring deui", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("teu hayang panggih deui jeung maneh", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang panggih marko deui", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("teu hayang panggih minh deui", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang panggih jeung minh deui", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("meureun hayang panggih ana deui", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("teu hayang panggih lanceuk kuring deui", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("teu hayang panggih teh ana deui", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang panggih alpha-beta deui", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang panggih alpha-beta deui", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("teu hayang panggih alpha-beta deui", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("teu hayang panggih deui jeung alpha-beta", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang panggih deui jeung alpha-beta", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("teu hayang ngobrol jeung alpha-beta deui", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("teu hayang ngobrol jeung alpha-beta deui", ["Beta"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["hatur nuhun", "neutral", false],
      ["hatur nuhun pisan", "neutral", false],
      ["hatur nuhun deui", "neutral", false],
      ["meureun hayang panggih deui", "neutral", false],
      ["meureun panggih deui nya", "neutral", false],
      ["meureun bungah lamun panggih deui", "neutral", false],
      ["meureun hayang panggih ana deui", "neutral", false],
      ["can tangtu, hayang panggih deui", "neutral", false],
      ["teu tangtu, hayang panggih deui", "neutral", false],
      ["can tangtu, hayang panggih ana deui", "neutral", false],
      ["hayang panggih deui, tapi can tangtu", "neutral", false],
      ["can tangtu, hayang panggih deui atawa henteu", "neutral", false],
      ["meureun hayang ngobrol deui", "neutral", false],
      ["meureun hayang panggih deui jeung maneh", "neutral", false],
      ["meureun hayang ngobrol deui jeung manehna", "neutral", false],
      ["meureun kuring hayang panggih deui jeung maneh", "neutral", false],
      ["can tangtu, hayang panggih deui jeung maneh", "neutral", false],
      ["masih ragu, hayang panggih deui", "neutral", false],
      ["meureun hayang panggih alpha-beta deui", "neutral", false],
      ["meureun hayang panggih deui jeung ana", "neutral", false],
      ["can tangtu, tapi hayang panggih deui", "neutral", true],
      ["can tangtu, tapi hayang panggih ana deui", "neutral", true],
      ["kopina ngeunah pisan", "neutral", false],
      ["kopina alus pisan", "neutral", false],
      ["kopi ngeunah", "neutral", false],
      ["dahareunana ngeunah pisan", "neutral", false],
      ["musikna alus pisan", "neutral", false],
      ["filmna pikaresepeun pisan", "neutral", false],
      ["tempatna alus pisan", "neutral", false],
      ["hawana alus pisan", "neutral", false],
      ["kopina awon pisan", "neutral", false],
      ["kopina pikaboseneun", "neutral", false],
      ["dahareun ngeunah pisan", "neutral", false],
      ["filmna alus pisan", "neutral", false],
      ["filmna pikaresepeun pisan enya", "neutral", false],
      ["filmna pikaboseneun", "neutral", false],
      ["musikna alus", "neutral", false],
      ["hawana awon pisan", "neutral", false],
      ["hawana awon", "neutral", false],
      ["pagawena someah pisan", "neutral", false],
      ["pagawena kasar pisan", "neutral", false],
      ["hayang panggih adi kuring deui", "neutral", false],
      ["hayang panggih lanceuk kuring deui", "neutral", false],
      ["tempatna awon pisan", "neutral", false],
      ["kursina teuas pisan", "neutral", false],
      ["kuring resep kopi", "neutral", false],
      ["kuring teu resep kopi", "neutral", false],
      ["kuring resep musik", "neutral", false],
      ["hayang nongton film", "neutral", false],
      ["hayang ngadengekeun musik", "neutral", false],
      ["hayang nongton film deui", "neutral", false],
      ["teu hayang panggih adi kuring deui", "neutral", false],
      ["teu hayang panggih lanceuk kuring deui", "neutral", false],
      ["hayang panggih adi kuring sakali deui", "neutral", false],
      ["hayang panggih deui jeung adi kuring", "neutral", false],
      ["hayang panggih sakali deui jeung adi kuring", "neutral", false],
      ["adi kuring hayang panggih deui", "neutral", false],
      ["adi kuring hayang panggih sakali deui", "neutral", false],
      ["obrolanana teu pikaboseneun", "neutral", false],
      ["rasana teu kagok", "neutral", false],
      ["manehna teu kasar", "neutral", false],
      ["rasana teu aneh", "neutral", false],
      ["patepunganana teu awon pisan", "neutral", false],
      ["kuring cape pisan", "neutral", false],
      ["kuring lapar pisan", "neutral", false],
      ["isukan kuring aya gawe", "neutral", false],
      ["isukan panggih jeung maneh", "neutral", false],
      ["kuring balik heula", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
