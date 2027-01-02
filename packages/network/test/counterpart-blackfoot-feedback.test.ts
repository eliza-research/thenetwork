import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Blackfoot counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "iikssoka'pii",
      "soka'pii",
      "nitaisokimmo",
      "i'poyihsin soka'pii",
      "i'poyihsin iikssoka'pii",
      "kitsakomimmo",
      "kitsiikakomimmo",
      "aakiiwa iikssoka'piiwa",
      "aakiiwa soka'piiwa",
      "aakiiwa soka'piiwa",
      "aakiiwa iikssoka'piiwa",
      "iikssoka'pii, kitsakomimmo",
      "nitaisokimmo, i'poyihsin soka'pii",
      "aakiiwa soka'piiwa, kitsakomimmo",
      "aakiiwa iikssoka'piiwa, nitaisokimmo",
      "soka'pii, iikssoka'pii",
      "iikssoka'pii, kitsiikakomimmo",
      "i'poyihsin soka'pii, aakiiwa soka'piiwa",
      "aakiiwa iikssoka'piiwa, kitsakomimmo",
      "kitsakomimmo, soka'pii",
      "kitsiikakomimmo, aakiiwa iikssoka'piiwa",
      "aakiiwa soka'piiwa",
      "aakiiwa iikssoka'piiwa",
      "nitiikaisokimmo",
      "aakiiwa iikssoka'piiwa",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nimaatohkoikiihpa",
      "aakiiwa inaksiwa",
      "i'poyihsin matssoka'pii",
      "matssoka'pii",
      "aakiiwa maatsoka'piiwaatsiksi",
      "kimaatakomimmohpa",
      "aakiiwa maatsoka'piiwaatsiksi",
      "nitai'tohko'si",
      "nitiikai'tohko'si",
      "nimaatohkoikiihpa",
      "nimaatiikohkoikiihpa",
      "inakohzi soka'pii",
      "nimaataisokimmohpa",
      "maatiikssoka'piihpa",
      "matssoka'pii, nitai'tohko'si",
      "nimaatohkoikiihpa, i'poyihsin matssoka'pii",
      "nitiikai'tohko'si, nitai'tohko'si",
      "aakiiwa maatsoka'piiwaatsiksi, kimaatakomimmohpa",
      "inakohzi soka'pii, aakiiwa inaksiwa",
      "nitai'tohko'si, nimaatohkoikiihpa",
      "maatiikssoka'piihpa, aakiiwa maatsoka'piiwaatsiksi",
      "nimaatohkoikiihpa, i'poyihsin matssoka'pii",
      "aakiiwa maatsoka'piiwaatsiksi, kimaatakomimmohpa",
      "nitai'tohko'si, aakiiwa maatsoka'piiwaatsiksi",
      "inakohzi soka'pii, i'poyihsin matssoka'pii",
      "nitai'tohko'si, kimaatakomimmohpa",
      "nitiikai'tohko'si, aakiiwa maatsoka'piiwaatsiksi",
      "nitiikai'tohko'si, nimaatohkoikiihpa",
      "nimaataisokimmohpa, nimaatohkoikiihpa",
      "nimaatiikohkoikiihpa, aakiiwa inaksiwa",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "kitakamattsino",
      "nitaakamatta'poyi",
      "ana kitakamattsino",
      "ana marie kitakamattsino",
      "ana nitaakamatta'poyi",
      "ana marie nitaakamatta'poyi",
      "nitaakamatta'poyi",
      "alpha-beta kitakamattsino",
      "iikssoka'pii, kitakamattsino",
      "marko kitakamattsino",
      "marko nitaakamatta'poyi",
      "nimaatssksinii'pa, kii kitakamattsino",
      "kaitama'tsin, kitakamattsino",
      "aakiiwa nitaakamatta'poyi",
      "aakiiwa nitaakamatta'poyi",
      "iikssoka'pii, kitakamattsino",
      "nitaisokimmo, kitakamattsino",
      "josé kitakamattsino",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "kimaatakamattsinohpa",
      "kimaatakamattsinohpa",
      "nimaataakamatta'poyihpa",
      "nimaatiikaakamatta'poyihpa",
      "nimaataakamatta'poyihpa",
      "aakiiwa  kimaatakamattsinohpa",
      "iikssoka'pii, kii kimaatakamattsinohpa",
      "aakiiwa nimaataakamatta'poyihpa",
      "aakiiwa  nimaataakamatta'poyihpa",
      "iikssoka'pii, kii kimaatakamattsinohpa",
      "nimaatohkoikiihpa, kimaatakamattsinohpa",
      "aakiiwa kimaatakamattsinohpa",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana kimaatakamattsinohpa", ["Ana"]), "ana kimaatakamattsinohpa").toBe(true);
    expect(againDeclineForCounterpart("ana kimaatakamattsinohpa", ["Marko"]), "ana kimaatakamattsinohpa").toBe(false);
    expect(againDeclineForCounterpart("marko kimaatakamattsinohpa", ["Marko"]), "marko kimaatakamattsinohpa").toBe(true);
    expect(againDeclineForCounterpart("ana nimaataakamatta'poyihpa", ["Ana"]), "ana nimaataakamatta'poyihpa").toBe(true);
    expect(againDeclineForCounterpart("ana marie kimaatakamattsinohpa", ["Ana Marie"]), "ana marie kimaatakamattsinohpa").toBe(true);
    expect(againDeclineForCounterpart("ana marie nimaataakamatta'poyihpa", ["Ana Marie"]), "ana marie nimaataakamatta'poyihpa").toBe(true);
    expect(againDeclineForCounterpart("ana marie nimaataakamatta'poyihpa", ["Ana"]), "ana marie nimaataakamatta'poyihpa").toBe(false);
    expect(againDeclineForCounterpart("marko nimaataakamatta'poyihpa", ["Marko"]), "marko nimaataakamatta'poyihpa").toBe(true);
    expect(againDeclineForCounterpart("ana nimaataakamatta'poyihpa", ["Marko"]), "ana nimaataakamatta'poyihpa").toBe(false);
    expect(againDeclineForCounterpart("josé kimaatakamattsinohpa", ["José"]), "josé kimaatakamattsinohpa").toBe(true);
    expect(againDeclineForCounterpart("josé kimaatakamattsinohpa", ["Jos"]), "josé kimaatakamattsinohpa").toBe(false);
    expect(againDeclineForCounterpart("josé kimaatakamattsinohpa", ["José"]), "josé kimaatakamattsinohpa").toBe(true);
    expect(againDeclineForCounterpart("robin kimaatakamattsinohpa", ["Robin"]), "robin kimaatakamattsinohpa").toBe(true);
    expect(againDeclineForCounterpart("robin kimaatakamattsinohpa", ["Rob"]), "robin kimaatakamattsinohpa").toBe(false);
    expect(againDeclineForCounterpart("jon kimaatakamattsinohpa", ["Jo"]), "jon kimaatakamattsinohpa").toBe(false);
    expect(againDeclineForCounterpart("ana kitakamattsino", ["Ana"]), "ana kitakamattsino").toBe(false);
    expect(againDeclineForCounterpart("niitsi'powahsin kimaatakamattsinohpa", ["Ana"]), "niitsi'powahsin kimaatakamattsinohpa").toBe(false);
    expect(againDeclineForCounterpart("niksista kimaatakamattsinohpa", ["Ana"]), "niksista kimaatakamattsinohpa").toBe(false);
    expect(againDeclineForCounterpart("kimaatakamattsinohpa", ["Ana"]), "kimaatakamattsinohpa").toBe(true);
    expect(againDeclineForCounterpart("marko kimaatakamattsinohpa", ["Ana"]), "marko kimaatakamattsinohpa").toBe(false);
    expect(againDeclineForCounterpart("nimaatssksinii'pa, ana kitakamattsino", ["Ana"]), "nimaatssksinii'pa, ana kitakamattsino").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta kimaatakamattsinohpa", ["Alpha-Beta"]), "alpha-beta kimaatakamattsinohpa").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta kimaatakamattsinohpa", ["Beta"]), "alpha-beta kimaatakamattsinohpa").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta kimaatakamattsinohpa", ["Alpha"]), "alpha-beta kimaatakamattsinohpa").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta nimaataakamatta'poyihpa", ["Alpha-Beta"]), "alpha-beta nimaataakamatta'poyihpa").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta nimaataakamatta'poyihpa", ["Beta"]), "alpha-beta nimaataakamatta'poyihpa").toBe(false);
    expect(againDeclineForCounterpart("ana  kimaatakamattsinohpa", ["Ana"]), "ana  kimaatakamattsinohpa").toBe(true);
    expect(againDeclineForCounterpart("niksista nimaataakamatta'poyihpa", ["Ana"]), "niksista nimaataakamatta'poyihpa").toBe(false);
    expect(againDeclineForCounterpart("ana kimaatakamattsinohpa", ["Ana", "Marko"]), "ana kimaatakamattsinohpa").toBe(true);
    expect(againDeclineForCounterpart("ana marie kimaatakamattsinohpa", ["Ana"]), "ana marie kimaatakamattsinohpa").toBe(false);
    expect(againDeclineForCounterpart("ninna kimaatakamattsinohpa", ["Marko"]), "ninna kimaatakamattsinohpa").toBe(false);
    expect(againDeclineForCounterpart("josé nimaataakamatta'poyihpa", ["José"]), "josé nimaataakamatta'poyihpa").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["kaitama'tsin", "neutral", false],
      ["kaitama'tsin", "neutral", false],
      ["nitsiniiyi'taki, kaitama'tsin", "neutral", false],
      ["kaitama'tsin, iikssoka'pii", "positive", false],
      ["nimaatssksinii'pa, kitakamattsino", "neutral", false],
      ["nimaatssksinii'pa ana kitakamattsino", "neutral", false],
      ["nimaatssksinii'pa, ana kitakamattsino", "neutral", false],
      ["kitakamattsino, kii nimaatssksinii'pa", "neutral", false],
      ["nimaatssksinii'pa, kii kitakamattsino", "neutral", true],
      ["nimaatssksinii'pa, kii ana kitakamattsino", "neutral", true],
      ["niitsi'powahsin soka'pii", "neutral", false],
      ["niitsi'powahsin iikssoka'pii", "neutral", false],
      ["niitsi'powahsin matssoka'pii", "neutral", false],
      ["niitsi'powahsin iikssoka'pii", "neutral", false],
      ["mikskapayini soka'pii", "neutral", false],
      ["mikskapayini matssoka'pii", "neutral", false],
      ["naato'si iikssoka'piiwa", "neutral", false],
      ["naato'si maatsoka'piiwaatsiksi", "neutral", false],
      ["aapistsisskitsi soka'pii", "neutral", false],
      ["naato'si maatsoka'piiwaatsiksi", "neutral", false],
      ["niitoyis soka'pii", "neutral", false],
      ["aakiiwa mikskapayini niitoyis soka'pii", "neutral", false],
      ["aakiiwa mikskapayini niitoyis matssoka'pii", "neutral", false],
      ["aapistsisskitsi matssoka'pii", "neutral", false],
      ["mikskapayini soka'pii", "neutral", false],
      ["niitsi'powahsin soka'pii", "neutral", false],
      ["aapistsisskitsi soka'pii", "neutral", false],
      ["mikskapayini matssoka'pii", "neutral", false],
      ["aapistsisskitsi matssoka'pii", "neutral", false],
      ["naato'si maatsoka'piiwaatsiksi", "neutral", false],
      ["niitsi'powahsin kitakamattsino", "neutral", false],
      ["aapistsisskitsi nitaakamatta'poyi", "neutral", false],
      ["niksista kitakamattsino", "neutral", false],
      ["ninna kitakamattsino", "neutral", false],
      ["niksista kimaatakamattsinohpa", "neutral", false],
      ["niksista nimaataakamatta'poyihpa", "neutral", false],
      ["nimaatai'tohko'sihpa", "neutral", false],
      ["maatinaksiwaatsiksi", "neutral", false],
      ["iitaamiksskanaotoni", "neutral", false],
      ["iitaamiksskanaotoni niitoyis", "neutral", false],
      ["oki", "neutral", false],
      ["sokapi", "neutral", false],
      ["kaitama'tsin", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
