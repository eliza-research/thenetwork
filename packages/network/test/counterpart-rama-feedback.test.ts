import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Rama counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "malima baing",
      "malima",
      "malima aakwaala",
      "kumaa u alkwis malima",
      "kumaa u alkwis malima baing",
      "malima aakar",
      "malima aakar baing",
      "kumaa malima baing",
      "kumaa malima",
      "kumaa aakwaala",
      "kumaa aakwaala baing",
      "malima baing, malima aakar",
      "malima aakwaala, kumaa u alkwis malima",
      "kumaa aakwaala, malima aakar",
      "kumaa malima baing, malima aakwaala",
      "malima, malima baing",
      "malima baing, malima aakar baing",
      "kumaa u alkwis malima, kumaa aakwaala",
      "kumaa malima baing, malima aakar",
      "malima aakar, malima",
      "malima aakar baing, kumaa malima baing",
      "kumaa mliika",
      "kumaa mliika baing",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "kauling taama",
      "kauling tiiskama",
      "kumaa u alkwis malima taama",
      "malima taama",
      "kumaa malima taama",
      "mliika taama",
      "kumaa kuaala",
      "kumaa kuaala baing",
      "astaik aakar",
      "astaik aakar baing",
      "apsing",
      "astaik baing",
      "malima tiiskama",
      "astaik",
      "malima aakwaala taama",
      "malima aakar taama",
      "malima taama, astaik aakar",
      "kauling taama, kumaa u alkwis malima taama",
      "astaik baing, astaik aakar",
      "kumaa kuaala baing, mliika taama",
      "malima tiiskama, kauling tiiskama",
      "astaik aakar, kauling taama",
      "malima aakar taama, kumaa malima taama",
      "apsing, kumaa u alkwis malima taama",
      "kumaa kuaala, mliika taama",
      "astaik aakar, kumaa malima taama",
      "malima tiiskama, kumaa u alkwis malima taama",
      "astaik, mliika taama",
      "astaik aakar baing, kumaa malima taama",
      "astaik baing, kauling taama",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "sungatkar",
      "sungatkar",
      "ana sungatkar",
      "ana marie sungatkar",
      "ana u alkwisatkar",
      "ana marie u alkwisatkar",
      "alkwisatkar",
      "alpha-beta sungatkar",
      "malima baing, sungatkar",
      "marko sungatkar",
      "marko u alkwisatkar",
      "taisung, an sungatkar",
      "kingkingma, sungatkar",
      "kumaa u alkwisatkar",
      "kumaa u alkwisatkar",
      "malima baing, sungatkar",
      "malima aakwaala, sungatkar",
      "josé sungatkar",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "sungatkar taama",
      "sung taama",
      "alkwisatkar taama",
      "angka sungatkar",
      "alkwis taama",
      "sungatkar  taama",
      "malima baing, an sungatkar taama",
      "kumaa u alkwisatkar taama",
      "alkwisatkar  taama",
      "malima baing, an sung taama",
      "kauling taama, sung taama",
      "kumaa sungatkar taama",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana sungatkar taama", ["Ana"]), "ana sungatkar taama").toBe(true);
    expect(againDeclineForCounterpart("ana sungatkar taama", ["Marko"]), "ana sungatkar taama").toBe(false);
    expect(againDeclineForCounterpart("marko sungatkar taama", ["Marko"]), "marko sungatkar taama").toBe(true);
    expect(againDeclineForCounterpart("ana u alkwisatkar taama", ["Ana"]), "ana u alkwisatkar taama").toBe(true);
    expect(againDeclineForCounterpart("ana marie sungatkar taama", ["Ana Marie"]), "ana marie sungatkar taama").toBe(true);
    expect(againDeclineForCounterpart("ana marie u alkwisatkar taama", ["Ana Marie"]), "ana marie u alkwisatkar taama").toBe(true);
    expect(againDeclineForCounterpart("ana marie u alkwisatkar taama", ["Ana"]), "ana marie u alkwisatkar taama").toBe(false);
    expect(againDeclineForCounterpart("marko u alkwisatkar taama", ["Marko"]), "marko u alkwisatkar taama").toBe(true);
    expect(againDeclineForCounterpart("ana u alkwisatkar taama", ["Marko"]), "ana u alkwisatkar taama").toBe(false);
    expect(againDeclineForCounterpart("josé sungatkar taama", ["José"]), "josé sungatkar taama").toBe(true);
    expect(againDeclineForCounterpart("josé sungatkar taama", ["Jos"]), "josé sungatkar taama").toBe(false);
    expect(againDeclineForCounterpart("josé sungatkar taama", ["José"]), "josé sungatkar taama").toBe(true);
    expect(againDeclineForCounterpart("robin sungatkar taama", ["Robin"]), "robin sungatkar taama").toBe(true);
    expect(againDeclineForCounterpart("robin sungatkar taama", ["Rob"]), "robin sungatkar taama").toBe(false);
    expect(againDeclineForCounterpart("jon sungatkar taama", ["Jo"]), "jon sungatkar taama").toBe(false);
    expect(againDeclineForCounterpart("ana sungatkar", ["Ana"]), "ana sungatkar").toBe(false);
    expect(againDeclineForCounterpart("kuup sungatkar taama", ["Ana"]), "kuup sungatkar taama").toBe(false);
    expect(againDeclineForCounterpart("airung sungatkar taama", ["Ana"]), "airung sungatkar taama").toBe(false);
    expect(againDeclineForCounterpart("sungatkar taama", ["Ana"]), "sungatkar taama").toBe(true);
    expect(againDeclineForCounterpart("marko sungatkar taama", ["Ana"]), "marko sungatkar taama").toBe(false);
    expect(againDeclineForCounterpart("taisung, ana sungatkar", ["Ana"]), "taisung, ana sungatkar").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta sungatkar taama", ["Alpha-Beta"]), "alpha-beta sungatkar taama").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta sungatkar taama", ["Beta"]), "alpha-beta sungatkar taama").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta sungatkar taama", ["Alpha"]), "alpha-beta sungatkar taama").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta u alkwisatkar taama", ["Alpha-Beta"]), "alpha-beta u alkwisatkar taama").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta u alkwisatkar taama", ["Beta"]), "alpha-beta u alkwisatkar taama").toBe(false);
    expect(againDeclineForCounterpart("ana  sungatkar taama", ["Ana"]), "ana  sungatkar taama").toBe(true);
    expect(againDeclineForCounterpart("airung u alkwisatkar taama", ["Ana"]), "airung u alkwisatkar taama").toBe(false);
    expect(againDeclineForCounterpart("ana sungatkar taama", ["Ana", "Marko"]), "ana sungatkar taama").toBe(true);
    expect(againDeclineForCounterpart("ana marie sungatkar taama", ["Ana"]), "ana marie sungatkar taama").toBe(false);
    expect(againDeclineForCounterpart("taata sungatkar taama", ["Marko"]), "taata sungatkar taama").toBe(false);
    expect(againDeclineForCounterpart("josé u alkwisatkar taama", ["José"]), "josé u alkwisatkar taama").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["kingkingma", "neutral", false],
      ["mliika kingkingma", "neutral", false],
      ["kingkingma, malima baing", "positive", false],
      ["taisung, sungatkar", "neutral", false],
      ["taisung ana sungatkar", "neutral", false],
      ["taisung, ana sungatkar", "neutral", false],
      ["sungatkar, an taisung", "neutral", false],
      ["taisung, an sungatkar", "neutral", true],
      ["taisung, an ana sungatkar", "neutral", true],
      ["kuup malima", "neutral", false],
      ["kuup mliika", "neutral", false],
      ["kuup malima taama", "neutral", false],
      ["kuup malima baing", "neutral", false],
      ["suulikaas malima", "neutral", false],
      ["suulikaas malima taama", "neutral", false],
      ["tauli malima baing", "neutral", false],
      ["tauli malima taama", "neutral", false],
      ["katuruk malima", "neutral", false],
      ["tauli malima taama", "neutral", false],
      ["nguu malima", "neutral", false],
      ["kumaa suulikaas nguu malima", "neutral", false],
      ["kumaa suulikaas nguu malima taama", "neutral", false],
      ["katuruk malima taama", "neutral", false],
      ["malima suulikaas", "neutral", false],
      ["malima kuup", "neutral", false],
      ["malima katuruk", "neutral", false],
      ["malima taama suulikaas", "neutral", false],
      ["malima taama katuruk", "neutral", false],
      ["malima taama tauli", "neutral", false],
      ["kuup sungatkar", "neutral", false],
      ["katuruk u alkwisatkar", "neutral", false],
      ["airung sungatkar", "neutral", false],
      ["taata sungatkar", "neutral", false],
      ["airung sungatkar taama", "neutral", false],
      ["airung u alkwisatkar taama", "neutral", false],
      ["astaik aakar taama", "neutral", false],
      ["kumaa kuaala taama", "neutral", false],
      ["tamaaski ninik", "neutral", false],
      ["tamaaski nguu", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
