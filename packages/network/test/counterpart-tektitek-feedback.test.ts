import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Tektitek counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "b'an galan",
      "galan",
      "galan qk'u'j",
      "galan yol tuky'i ichan",
      "b'an galan yol tuky'i ichan",
      "galan nk'u'j",
      "b'an galan nk'u'j",
      "b'an galan ichan",
      "galan ichan",
      "b'a'n ichan",
      "b'an b'a'n ichan",
      "b'an galan, galan nk'u'j",
      "galan qk'u'j, galan yol tuky'i ichan",
      "b'a'n ichan, galan nk'u'j",
      "b'an galan ichan, galan qk'u'j",
      "galan, b'an galan",
      "b'an galan, b'an galan nk'u'j",
      "galan yol tuky'i ichan, b'a'n ichan",
      "b'an galan ichan, galan nk'u'j",
      "galan nk'u'j, galan",
      "b'an galan nk'u'j, b'an galan ichan",
      "galan xjal",
      "b'an galan xjal",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "k'onti'l junan",
      "ch'in junan",
      "nya'tx galan yol tuky'i ichan",
      "nya'tx galan",
      "k'onti'l galan ichan",
      "k'onti'l galan",
      "nya'tx galan ichan",
      "b'an nya'tx galan ichan",
      "b'is nk'u'j",
      "b'an b'is nk'u'j",
      "xhcho'nal",
      "b'an b'is",
      "ch'in galan",
      "b'is",
      "nya'tx galan qk'u'j",
      "nya'tx galan nk'u'j",
      "nya'tx galan, b'is nk'u'j",
      "k'onti'l junan, nya'tx galan yol tuky'i ichan",
      "b'an b'is, b'is nk'u'j",
      "b'an nya'tx galan ichan, k'onti'l galan",
      "ch'in galan, ch'in junan",
      "b'is nk'u'j, k'onti'l junan",
      "nya'tx galan nk'u'j, k'onti'l galan ichan",
      "xhcho'nal, nya'tx galan yol tuky'i ichan",
      "nya'tx galan ichan, k'onti'l galan",
      "b'is nk'u'j, k'onti'l galan ichan",
      "ch'in galan, nya'tx galan yol tuky'i ichan",
      "b'is, k'onti'l galan",
      "b'an b'is nk'u'j, k'onti'l galan ichan",
      "b'an b'is, k'onti'l junan",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "wen junky",
      "wen",
      "wen ana junky",
      "wen ana marie junky",
      "yol tuky'i ana junky",
      "yol tuky'i ana marie junky",
      "yol tuky'i junky",
      "wen alpha-beta junky",
      "b'an galan, wen",
      "wen marko junky",
      "yol tuky'i marko junky",
      "k'onti'l web'en, per wen junky",
      "gracias, wen junky",
      "yol tuky'i ichan junky",
      "junky wen",
      "b'an galan, wen junky",
      "galan qk'u'j, wen",
      "wen josé junky",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "k'onti'l wen junky",
      "k'onti'l wen",
      "k'onti'l yol tuky'i junky",
      "k'onti'l junky",
      "junky k'onti'l wen",
      "k'onti'l  wen junky",
      "b'an galan, per k'onti'l wen junky",
      "k'onti'l yol tuky'i ichan junky",
      "k'onti'l  yol tuky'i junky",
      "b'an galan, per k'onti'l wen",
      "k'onti'l junan, k'onti'l wen",
      "k'onti'l wen ichan junky",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("k'onti'l wen ana junky", ["Ana"]), "k'onti'l wen ana junky").toBe(true);
    expect(againDeclineForCounterpart("k'onti'l wen ana junky", ["Marko"]), "k'onti'l wen ana junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l wen marko junky", ["Marko"]), "k'onti'l wen marko junky").toBe(true);
    expect(againDeclineForCounterpart("k'onti'l yol tuky'i ana junky", ["Ana"]), "k'onti'l yol tuky'i ana junky").toBe(true);
    expect(againDeclineForCounterpart("k'onti'l wen ana marie junky", ["Ana Marie"]), "k'onti'l wen ana marie junky").toBe(true);
    expect(againDeclineForCounterpart("k'onti'l yol tuky'i ana marie junky", ["Ana Marie"]), "k'onti'l yol tuky'i ana marie junky").toBe(true);
    expect(againDeclineForCounterpart("k'onti'l yol tuky'i ana marie junky", ["Ana"]), "k'onti'l yol tuky'i ana marie junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l yol tuky'i marko junky", ["Marko"]), "k'onti'l yol tuky'i marko junky").toBe(true);
    expect(againDeclineForCounterpart("k'onti'l yol tuky'i ana junky", ["Marko"]), "k'onti'l yol tuky'i ana junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l wen josé junky", ["José"]), "k'onti'l wen josé junky").toBe(true);
    expect(againDeclineForCounterpart("k'onti'l wen josé junky", ["Jos"]), "k'onti'l wen josé junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l wen josé junky", ["José"]), "k'onti'l wen josé junky").toBe(true);
    expect(againDeclineForCounterpart("k'onti'l wen robin junky", ["Robin"]), "k'onti'l wen robin junky").toBe(true);
    expect(againDeclineForCounterpart("k'onti'l wen robin junky", ["Rob"]), "k'onti'l wen robin junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l wen jon junky", ["Jo"]), "k'onti'l wen jon junky").toBe(false);
    expect(againDeclineForCounterpart("wen ana junky", ["Ana"]), "wen ana junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l wen pelikula junky", ["Ana"]), "k'onti'l wen pelikula junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l wen nan junky", ["Ana"]), "k'onti'l wen nan junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l wen junky", ["Ana"]), "k'onti'l wen junky").toBe(true);
    expect(againDeclineForCounterpart("k'onti'l wen marko junky", ["Ana"]), "k'onti'l wen marko junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l web'en, wen ana junky", ["Ana"]), "k'onti'l web'en, wen ana junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l wen alpha-beta junky", ["Alpha-Beta"]), "k'onti'l wen alpha-beta junky").toBe(true);
    expect(againDeclineForCounterpart("k'onti'l wen alpha-beta junky", ["Beta"]), "k'onti'l wen alpha-beta junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l wen alpha-beta junky", ["Alpha"]), "k'onti'l wen alpha-beta junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l yol tuky'i alpha-beta junky", ["Alpha-Beta"]), "k'onti'l yol tuky'i alpha-beta junky").toBe(true);
    expect(againDeclineForCounterpart("k'onti'l yol tuky'i alpha-beta junky", ["Beta"]), "k'onti'l yol tuky'i alpha-beta junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l  wen ana junky", ["Ana"]), "k'onti'l  wen ana junky").toBe(true);
    expect(againDeclineForCounterpart("k'onti'l yol tuky'i nan junky", ["Ana"]), "k'onti'l yol tuky'i nan junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l wen ana junky", ["Ana", "Marko"]), "k'onti'l wen ana junky").toBe(true);
    expect(againDeclineForCounterpart("k'onti'l wen ana marie junky", ["Ana"]), "k'onti'l wen ana marie junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l wen b'ixhon junky", ["Marko"]), "k'onti'l wen b'ixhon junky").toBe(false);
    expect(againDeclineForCounterpart("k'onti'l yol tuky'i josé junky", ["José"]), "k'onti'l yol tuky'i josé junky").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["gracias", "neutral", false],
      ["gracias junky", "neutral", false],
      ["gracias, b'an galan", "positive", false],
      ["k'onti'l web'en, wen junky", "neutral", false],
      ["k'onti'l web'en wen ana", "neutral", false],
      ["k'onti'l web'en, wen ana junky", "neutral", false],
      ["wen junky, per k'onti'l web'en", "neutral", false],
      ["k'onti'l web'en, per wen junky", "neutral", true],
      ["k'onti'l web'en, per wen ana junky", "neutral", true],
      ["pelikula galan", "neutral", false],
      ["pelikula b'a'n", "neutral", false],
      ["pelikula nya'tx galan", "neutral", false],
      ["pelikula b'an galan", "neutral", false],
      ["kape galan", "neutral", false],
      ["kape nya'tx galan", "neutral", false],
      ["oj b'an galan", "neutral", false],
      ["oj nya'tx galan", "neutral", false],
      ["chinab' galan", "neutral", false],
      ["a' nya'tx galan", "neutral", false],
      ["jay galan", "neutral", false],
      ["ichan tuj jay galan", "neutral", false],
      ["ichan tuj jay nya'tx galan", "neutral", false],
      ["chinab' nya'tx galan", "neutral", false],
      ["galan kape", "neutral", false],
      ["galan pelikula", "neutral", false],
      ["galan chinab'", "neutral", false],
      ["nya'tx galan kape", "neutral", false],
      ["nya'tx galan chinab'", "neutral", false],
      ["nya'tx galan oj", "neutral", false],
      ["wen pelikula junky", "neutral", false],
      ["yol tuky'i chinab' junky", "neutral", false],
      ["wen nan junky", "neutral", false],
      ["wen b'ixhon junky", "neutral", false],
      ["k'onti'l wen nan junky", "neutral", false],
      ["k'onti'l yol tuky'i nan junky", "neutral", false],
      ["k'onti'l b'is nk'u'j", "neutral", false],
      ["k'onti'l nya'tx galan ichan", "neutral", false],
      ["nchi'j aq'un", "neutral", false],
      ["nchi'j tuj jay", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
