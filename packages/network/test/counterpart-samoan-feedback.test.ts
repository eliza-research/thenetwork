import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Samoan counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "matua lelei",
      "lelei",
      "lelei matagofie",
      "fafine talanoa lelei",
      "fafine talanoa matua lelei",
      "lelei fiafia",
      "matua lelei fiafia",
      "fafine matua lelei",
      "fafine lelei",
      "fafine matagofie",
      "fafine matua matagofie",
      "matua lelei, lelei fiafia",
      "lelei matagofie, fafine talanoa lelei",
      "fafine matagofie, lelei fiafia",
      "fafine matua lelei, lelei matagofie",
      "lelei, matua lelei",
      "matua lelei, matua lelei fiafia",
      "fafine talanoa lelei, fafine matagofie",
      "fafine matua lelei, lelei fiafia",
      "lelei fiafia, lelei",
      "matua lelei fiafia, fafine matua lelei",
      "fafine fiafia",
      "fafine matua fiafia",
      "lelei tele",
      "fafine lelei tele",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "leai se tagata",
      "tagata itiiti",
      "fafine talanoa leaga",
      "e le lelei",
      "e le lelei le fafine",
      "e le fiafia",
      "fafine pepelo",
      "fafine matua pepelo",
      "ma'i",
      "matua ma'i",
      "vevela",
      "matua ma'i",
      "lelei itiiti",
      "ma'i",
      "e le lelei matagofie",
      "e le lelei fiafia",
      "e le lelei, ma'i",
      "leai se tagata, fafine talanoa leaga",
      "matua ma'i, ma'i",
      "fafine matua pepelo, e le fiafia",
      "lelei itiiti, tagata itiiti",
      "ma'i, leai se tagata",
      "e le lelei fiafia, e le lelei le fafine",
      "vevela, fafine talanoa leaga",
      "fafine pepelo, e le fiafia",
      "ma'i, e le lelei le fafine",
      "lelei itiiti, fafine talanoa leaga",
      "ma'i, e le fiafia",
      "matua ma'i, e le lelei le fafine",
      "matua ma'i, leai se tagata",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "e toe sau",
      "e toe sau",
      "e toe sau ana",
      "e toe sau ana marie",
      "e toe talanoa ana",
      "e toe talanoa ana marie",
      "e toe talanoa",
      "e toe sau alpha-beta",
      "matua lelei, e toe sau",
      "e toe sau marko",
      "e toe talanoa marko",
      "ou te le malamalama, ae e toe sau",
      "toe feiloai, e toe sau",
      "e toe talanoa le fafine",
      "e toe talanoa le fafine",
      "matua lelei, e toe sau",
      "lelei matagofie, e toe sau",
      "e toe sau josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "e le toe sau",
      "e le toe sau",
      "e le toe talanoa",
      "ou te le manao",
      "e le toe talanoa",
      "e  le toe sau",
      "matua lelei, ae e le toe sau",
      "e le toe talanoa le fafine",
      "e  le toe talanoa",
      "matua lelei, ae e le toe sau",
      "leai se tagata, e le toe sau",
      "e le toe sau le fafine",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("e le toe sau ana", ["Ana"]), "e le toe sau ana").toBe(true);
    expect(againDeclineForCounterpart("e le toe sau ana", ["Marko"]), "e le toe sau ana").toBe(false);
    expect(againDeclineForCounterpart("e le toe sau marko", ["Marko"]), "e le toe sau marko").toBe(true);
    expect(againDeclineForCounterpart("e le toe talanoa ana", ["Ana"]), "e le toe talanoa ana").toBe(true);
    expect(againDeclineForCounterpart("e le toe sau ana marie", ["Ana Marie"]), "e le toe sau ana marie").toBe(true);
    expect(againDeclineForCounterpart("e le toe talanoa ana marie", ["Ana Marie"]), "e le toe talanoa ana marie").toBe(true);
    expect(againDeclineForCounterpart("e le toe talanoa ana marie", ["Ana"]), "e le toe talanoa ana marie").toBe(false);
    expect(againDeclineForCounterpart("e le toe talanoa marko", ["Marko"]), "e le toe talanoa marko").toBe(true);
    expect(againDeclineForCounterpart("e le toe talanoa ana", ["Marko"]), "e le toe talanoa ana").toBe(false);
    expect(againDeclineForCounterpart("e le toe sau josé", ["José"]), "e le toe sau josé").toBe(true);
    expect(againDeclineForCounterpart("e le toe sau josé", ["Jos"]), "e le toe sau josé").toBe(false);
    expect(againDeclineForCounterpart("e le toe sau josé", ["José"]), "e le toe sau josé").toBe(true);
    expect(againDeclineForCounterpart("e le toe sau robin", ["Robin"]), "e le toe sau robin").toBe(true);
    expect(againDeclineForCounterpart("e le toe sau robin", ["Rob"]), "e le toe sau robin").toBe(false);
    expect(againDeclineForCounterpart("e le toe sau jon", ["Jo"]), "e le toe sau jon").toBe(false);
    expect(againDeclineForCounterpart("e toe sau ana", ["Ana"]), "e toe sau ana").toBe(false);
    expect(againDeclineForCounterpart("leai e toe sau le gagana", ["Ana"]), "leai e toe sau le gagana").toBe(false);
    expect(againDeclineForCounterpart("e le toe sau le tina", ["Ana"]), "e le toe sau le tina").toBe(false);
    expect(againDeclineForCounterpart("e le toe sau", ["Ana"]), "e le toe sau").toBe(true);
    expect(againDeclineForCounterpart("e le toe sau marko", ["Ana"]), "e le toe sau marko").toBe(false);
    expect(againDeclineForCounterpart("ou te le malamalama, e toe sau ana", ["Ana"]), "ou te le malamalama, e toe sau ana").toBe(false);
    expect(againDeclineForCounterpart("e le toe sau alpha-beta", ["Alpha-Beta"]), "e le toe sau alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("e le toe sau alpha-beta", ["Beta"]), "e le toe sau alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("e le toe sau alpha-beta", ["Alpha"]), "e le toe sau alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("e le toe talanoa alpha-beta", ["Alpha-Beta"]), "e le toe talanoa alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("e le toe talanoa alpha-beta", ["Beta"]), "e le toe talanoa alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("e le toe sau  ana", ["Ana"]), "e le toe sau  ana").toBe(true);
    expect(againDeclineForCounterpart("e le toe talanoa le tina", ["Ana"]), "e le toe talanoa le tina").toBe(false);
    expect(againDeclineForCounterpart("e le toe sau ana", ["Ana", "Marko"]), "e le toe sau ana").toBe(true);
    expect(againDeclineForCounterpart("e le toe sau ana marie", ["Ana"]), "e le toe sau ana marie").toBe(false);
    expect(againDeclineForCounterpart("e le toe sau le tama", ["Marko"]), "e le toe sau le tama").toBe(false);
    expect(againDeclineForCounterpart("e le toe talanoa josé", ["José"]), "e le toe talanoa josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["toe feiloai", "neutral", false],
      ["tofa", "neutral", false],
      ["faafetai, tofa soifua", "neutral", false],
      ["toe feiloai, matua lelei", "positive", false],
      ["ou te le malamalama, e toe sau", "neutral", false],
      ["ou te le malamalama e toe sau ana", "neutral", false],
      ["ou te le malamalama, e toe sau ana", "neutral", false],
      ["e toe sau, ae ou te le malamalama", "neutral", false],
      ["ou te le malamalama, ae e toe sau", "neutral", true],
      ["ou te le malamalama, ae e toe sau ana", "neutral", true],
      ["gagana lelei", "neutral", false],
      ["gagana fiafia", "neutral", false],
      ["e le lelei le gagana", "neutral", false],
      ["gagana matua lelei", "neutral", false],
      ["meaai lelei", "neutral", false],
      ["e le lelei le meaai", "neutral", false],
      ["masina matua lelei", "neutral", false],
      ["e le lelei le masina", "neutral", false],
      ["fuga lelei", "neutral", false],
      ["e le lelei le masina", "neutral", false],
      ["fale lelei", "neutral", false],
      ["fafine meaai fale lelei", "neutral", false],
      ["fafine meaai fale e le lelei", "neutral", false],
      ["e le lelei le fuga", "neutral", false],
      ["lelei meaai", "neutral", false],
      ["lelei gagana", "neutral", false],
      ["lelei fuga", "neutral", false],
      ["e le lelei meaai", "neutral", false],
      ["e le lelei fuga", "neutral", false],
      ["e le lelei masina", "neutral", false],
      ["e toe sau le gagana", "neutral", false],
      ["e toe talanoa le fuga", "neutral", false],
      ["e toe sau le tina", "neutral", false],
      ["e toe sau le tama", "neutral", false],
      ["e le toe sau le tina", "neutral", false],
      ["e le toe talanoa le tina", "neutral", false],
      ["e le ma'i", "neutral", false],
      ["e le pepelo le fafine", "neutral", false],
      ["manuia le taeao", "neutral", false],
      ["taeao fale", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
