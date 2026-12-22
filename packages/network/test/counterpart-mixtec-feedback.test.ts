import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Mixtec counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "va'a xaan",
      "va'a",
      "kuu va'a",
      "kuuni xaan",
      "kuu va'a xaan",
      "ini nduu va'a",
      "va'a ka'an ji'in ñayivi",
      "va'a xaan ka'an ji'in ñayivi",
      "kusii ini",
      "kusii ini xaan",
      "ñayivi va'a",
      "ñayivi va'a xaan",
      "kuu kusii ini",
      "va'a xaan, kuuni xaan",
      "ini nduu va'a, va'a ka'an ji'in ñayivi",
      "kuuni xaan, kusii ini",
      "ñayivi va'a, ini nduu va'a",
      "va'a, kuu va'a xaan",
      "kuu va'a, kusii ini xaan",
      "va'a ka'an ji'in ñayivi, kuuni xaan",
      "ñayivi va'a xaan, kusii ini",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ña iyo nduu ini",
      "sava iyo nduu ini",
      "ña va'a ka'an ji'in ñayivi",
      "ña kuu va'a",
      "ña kuuni ñayivi",
      "ña kuuni",
      "ñayivi ndeva'a",
      "ñayivi ndeva'a xaan",
      "kuu ndo'o ini",
      "ndo'o ini xaan",
      "ndo'o ini",
      "kusu ini xaan",
      "kuu sava va'a",
      "kuu kusu ini",
      "ña kuu ini nduu va'a",
      "ña kuu kusii ini",
      "ña kuu va'a, ndo'o ini",
      "ña iyo nduu ini, ña va'a ka'an ji'in ñayivi",
      "kusu ini xaan, ndo'o ini",
      "ñayivi ndeva'a, ña kuuni",
      "kuu sava va'a, sava iyo nduu ini",
      "kuu ndo'o ini, ña iyo nduu ini",
      "ña kuu kusii ini, ña kuuni ñayivi",
      "ndo'o ini, ña va'a ka'an ji'in ñayivi",
      "ñayivi ndeva'a xaan, ña kuuni",
      "kuu ndo'o ini, ña kuuni ñayivi",
      "kuu sava va'a, ña va'a ka'an ji'in ñayivi",
      "kuu kusu ini, ña kuuni",
      "ndo'o ini xaan, ña kuuni ñayivi",
      "kusu ini xaan, ña iyo nduu ini",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "kuuni kuni inka ichi",
      "kuuni kuni",
      "kuuni kuni ana inka ichi",
      "kuuni kuni ana marie inka ichi",
      "kuuni ka'an ji'in ana inka ichi",
      "kuuni ka'an ji'in ana marie inka ichi",
      "kuuni ka'an ji'in inka ichi",
      "kuuni kuni alpha-beta inka ichi",
      "va'a xaan, kuuni kuni",
      "kuuni kuni marko inka ichi",
      "kuuni ka'an ji'in marko inka ichi",
      "ña jini, peru kuuni kuni inka ichi",
      "tiavintío, kuuni kuni inka ichi",
      "kuuni kuni ana yutnee inka ichi",
      "inka ichi kuuni",
      "kuu va'a, kuuni kuni inka ichi",
      "ini nduu va'a, kuuni kuni",
      "kuuni kuni josé inka ichi",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ña kuuni kuni inka ichi",
      "ña kuuni kuni",
      "ña kuuni ka'an ji'in inka ichi",
      "ña iyo inka ichi",
      "inka ichi ña kuuni",
      "ña  kuuni kuni inka ichi",
      "va'a xaan, peru ña kuuni kuni",
      "ña kuuni kuni yutnee inka ichi",
      "ña  kuuni ka'an ji'in inka ichi",
      "va'a xaan, peru ña kuuni kuni inka ichi",
      "ña iyo nduu ini, ña kuuni kuni",
      "ña kuuni kuni inka ichi yutnee",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ña kuuni kuni ana inka ichi", ["Ana"]), "ña kuuni kuni ana inka ichi").toBe(true);
    expect(againDeclineForCounterpart("ña kuuni kuni ana inka ichi", ["Marko"]), "ña kuuni kuni ana inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña kuuni kuni marko inka ichi", ["Marko"]), "ña kuuni kuni marko inka ichi").toBe(true);
    expect(againDeclineForCounterpart("ña kuuni ka'an ji'in ana inka ichi", ["Ana"]), "ña kuuni ka'an ji'in ana inka ichi").toBe(true);
    expect(againDeclineForCounterpart("ña kuuni kuni ana marie inka ichi", ["Ana Marie"]), "ña kuuni kuni ana marie inka ichi").toBe(true);
    expect(againDeclineForCounterpart("ña kuuni ka'an ji'in ana marie inka ichi", ["Ana Marie"]), "ña kuuni ka'an ji'in ana marie inka ichi").toBe(true);
    expect(againDeclineForCounterpart("ña kuuni ka'an ji'in ana marie inka ichi", ["Ana"]), "ña kuuni ka'an ji'in ana marie inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña kuuni ka'an ji'in marko inka ichi", ["Marko"]), "ña kuuni ka'an ji'in marko inka ichi").toBe(true);
    expect(againDeclineForCounterpart("ña kuuni ka'an ji'in ana inka ichi", ["Marko"]), "ña kuuni ka'an ji'in ana inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña kuuni kuni josé inka ichi", ["José"]), "ña kuuni kuni josé inka ichi").toBe(true);
    expect(againDeclineForCounterpart("ña kuuni kuni josé inka ichi", ["Jos"]), "ña kuuni kuni josé inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña kuuni kuni josé inka ichi", ["José"]), "ña kuuni kuni josé inka ichi").toBe(true);
    expect(againDeclineForCounterpart("ña kuuni kuni robin inka ichi", ["Robin"]), "ña kuuni kuni robin inka ichi").toBe(true);
    expect(againDeclineForCounterpart("ña kuuni kuni robin inka ichi", ["Rob"]), "ña kuuni kuni robin inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña kuuni kuni jon inka ichi", ["Jo"]), "ña kuuni kuni jon inka ichi").toBe(false);
    expect(againDeclineForCounterpart("kuuni kuni ana inka ichi", ["Ana"]), "kuuni kuni ana inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña kuuni kuni cine inka ichi", ["Ana"]), "ña kuuni kuni cine inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña kuuni kuni ku'u inka ichi", ["Ana"]), "ña kuuni kuni ku'u inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña kuuni kuni inka ichi", ["Ana"]), "ña kuuni kuni inka ichi").toBe(true);
    expect(againDeclineForCounterpart("ña kuuni kuni marko inka ichi", ["Ana"]), "ña kuuni kuni marko inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña jini, kuuni kuni ana inka ichi", ["Ana"]), "ña jini, kuuni kuni ana inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña kuuni kuni alpha-beta inka ichi", ["Alpha-Beta"]), "ña kuuni kuni alpha-beta inka ichi").toBe(true);
    expect(againDeclineForCounterpart("ña kuuni kuni alpha-beta inka ichi", ["Beta"]), "ña kuuni kuni alpha-beta inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña kuuni kuni alpha-beta inka ichi", ["Alpha"]), "ña kuuni kuni alpha-beta inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña kuuni ka'an ji'in alpha-beta inka ichi", ["Alpha-Beta"]), "ña kuuni ka'an ji'in alpha-beta inka ichi").toBe(true);
    expect(againDeclineForCounterpart("ña kuuni ka'an ji'in alpha-beta inka ichi", ["Beta"]), "ña kuuni ka'an ji'in alpha-beta inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña  kuuni kuni ana inka ichi", ["Ana"]), "ña  kuuni kuni ana inka ichi").toBe(true);
    expect(againDeclineForCounterpart("ña kuuni ka'an ji'in ku'u inka ichi", ["Ana"]), "ña kuuni ka'an ji'in ku'u inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña kuuni kuni ana inka ichi", ["Ana", "Marko"]), "ña kuuni kuni ana inka ichi").toBe(true);
    expect(againDeclineForCounterpart("ña kuuni kuni ana marie inka ichi", ["Ana"]), "ña kuuni kuni ana marie inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña kuuni kuni ñani inka ichi", ["Marko"]), "ña kuuni kuni ñani inka ichi").toBe(false);
    expect(againDeclineForCounterpart("ña kuuni kuni ana yutnee inka ichi", ["Ana"]), "ña kuuni kuni ana yutnee inka ichi").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["tiavintío", "neutral", false],
      ["tiavintío inka ichi", "neutral", false],
      ["tiavintío, va'a xaan", "positive", false],
      ["ña jini, kuuni kuni inka ichi", "neutral", false],
      ["sava kuuni kuni", "neutral", false],
      ["ña jini, kuuni kuni ana inka ichi", "neutral", false],
      ["kuuni kuni inka ichi, peru ña jini", "neutral", false],
      ["ña jini, peru kuuni kuni inka ichi", "neutral", true],
      ["ña jini, peru kuuni kuni ana inka ichi", "neutral", true],
      ["cine va'a", "neutral", false],
      ["cine ndo'o ini", "neutral", false],
      ["cine va'a xaan", "neutral", false],
      ["café va'a", "neutral", false],
      ["café ndo'o ini", "neutral", false],
      ["ndeyu va'a xaan", "neutral", false],
      ["ndeyu ndo'o ini", "neutral", false],
      ["yaa va'a", "neutral", false],
      ["savi ndo'o ini", "neutral", false],
      ["ve'e va'a", "neutral", false],
      ["ñayivi ve'e va'a", "neutral", false],
      ["ñayivi ve'e ndo'o ini", "neutral", false],
      ["yaa ndo'o ini", "neutral", false],
      ["kuuni café", "neutral", false],
      ["kuuni cine", "neutral", false],
      ["kuuni yaa", "neutral", false],
      ["ña kuuni café", "neutral", false],
      ["ña kuuni yaa", "neutral", false],
      ["ña kuuni ndeyu", "neutral", false],
      ["kuuni kuni cine inka ichi", "neutral", false],
      ["kuuni ka'an ji'in yaa inka ichi", "neutral", false],
      ["kuuni kuni ku'u inka ichi", "neutral", false],
      ["kuuni kuni ñani inka ichi", "neutral", false],
      ["ña kuuni kuni ku'u inka ichi", "neutral", false],
      ["ña kuuni ka'an ji'in ku'u inka ichi", "neutral", false],
      ["ña kuu ndo'o ini", "neutral", false],
      ["ñayivi ña ndeva'a", "neutral", false],
      ["yutnee sa'a tiñu", "neutral", false],
      ["yutnee ki'in ve'e", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
