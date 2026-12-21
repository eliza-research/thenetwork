import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Punjabi counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "ਬਹੁਤ ਵਧੀਆ ਸੀ", "ਬਹੁਤ ਵਧੀਆ ਲੱਗਾ",
      "ਬਹੁਤ ਮਜ਼ਾ ਆਇਆ", "ਤੁਹਾਨੂੰ ਮਿਲ ਕੇ ਖੁਸ਼ੀ ਹੋਈ",
      "ਗੱਲ ਕਰਨਾ ਸੌਖਾ ਸੀ", "ਗੱਲਾਂ ਬਹੁਤ ਵਧੀਆ ਸਨ",
      "ਸਾਡੀ ਬਹੁਤ ਬਣੀ", "ਸਾਡੇ ਵਿੱਚ ਬਹੁਤ ਕੁਝ ਸਾਂਝਾ ਹੈ",
      "ਅਸੀਂ ਬਹੁਤ ਹੱਸੇ", "ਉਹ ਬਹੁਤ ਦਿਆਲੂ ਹੈ",
      "ਉਹ ਬਹੁਤ ਦਿਲਚਸਪ ਹੈ", "ਮੈਨੂੰ ਆਰਾਮਦਾਇਕ ਲੱਗਾ",
      "ਸਮਾਂ ਬਹੁਤ ਜਲਦੀ ਲੰਘ ਗਿਆ", "ਬਹੁਤ ਵਧੀਆ ਸਮਾਂ ਲੰਘਿਆ",
      "ਮੁਲਾਕਾਤ ਬਹੁਤ ਵਧੀਆ ਸੀ", "ਗੱਲਾਂ ਦਿਲਚਸਪ ਸਨ",
      "ਗੱਲਬਾਤ ਆਰਾਮਦਾਇਕ ਸੀ", "ਅਸੀਂ ਇੱਕ ਦੂਜੇ ਲਈ ਢੁਕਵੇਂ ਹਾਂ",
      "ਸਾਂਝੀਆਂ ਦਿਲਚਸਪੀਆਂ ਹਨ", "ਉਸਨੂੰ ਮਿਲ ਕੇ ਖੁਸ਼ੀ ਹੋਈ",
      "ਮੈਨੂੰ ਬਹੁਤ ਵਧੀਆ ਲੱਗਾ", "ਤੁਹਾਨੂੰ ਮਿਲ ਕੇ ਬਹੁਤ ਖੁਸ਼ੀ ਹੋਈ",
      "ਉਹ ਬਹੁਤ ਚੰਗਾ ਇਨਸਾਨ ਹੈ", "ਸ਼ਾਨਦਾਰ ਸੀ",
      "ਵਧੀਆ ਸਮਾਂ ਲੰਘਿਆ",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ਸਾਡੀ ਨਹੀਂ ਬਣੀ", "ਸਾਡੇ ਵਿੱਚ ਕੁਝ ਵੀ ਸਾਂਝਾ ਨਹੀਂ",
      "ਕੋਈ ਕੈਮਿਸਟਰੀ ਨਹੀਂ", "ਸਾਡੇ ਵਿੱਚ ਕੋਈ ਕੈਮਿਸਟਰੀ ਨਹੀਂ",
      "ਸਾਂਝੀਆਂ ਦਿਲਚਸਪੀਆਂ ਨਹੀਂ ਹਨ", "ਗੱਲਾਂ ਵਧੀਆ ਨਹੀਂ ਸਨ",
      "ਉਹ ਮੇਰੀ ਕਿਸਮ ਦਾ ਨਹੀਂ", "ਮੇਰੀ ਕਿਸਮ ਦਾ ਨਹੀਂ",
      "ਮੇਰੀ ਸ਼ੈਲੀ ਨਹੀਂ", "ਮੈਨੂੰ ਬਿਲਕੁਲ ਪਸੰਦ ਨਹੀਂ ਆਇਆ",
      "ਮੈਨੂੰ ਕੁਝ ਵੀ ਪਸੰਦ ਨਹੀਂ ਆਇਆ", "ਗੱਲਾਂ ਉਕਾਊ ਸਨ",
      "ਮੁਲਾਕਾਤ ਉਕਾਊ ਸੀ", "ਉਕਾਊ ਸੀ",
      "ਮੈਨੂੰ ਅਸਹਿਜ ਲੱਗਾ", "ਮਾਹੌਲ ਅਜੀਬ ਸੀ",
      "ਸਥਿਤੀ ਅਜੀਬ ਸੀ", "ਉਹ ਨਿਮਰ ਨਹੀਂ ਸੀ",
      "ਉਹ ਬਦਤਮੀਜ਼ ਸੀ", "ਉਹ ਬਹੁਤ ਬਦਤਮੀਜ਼ ਸੀ",
      "ਮੁਲਾਕਾਤ ਬਹੁਤ ਮਾੜੀ ਸੀ", "ਠੀਕ-ਠਾਕ ਸੀ",
      "ਗੱਲ ਕਰਨ ਲਈ ਕੁਝ ਨਹੀਂ ਸੀ", "ਗੱਲਬਾਤ ਆਰਾਮਦਾਇਕ ਨਹੀਂ ਸੀ",
      "ਮੈਨੂੰ ਤਣਾਅ ਮਹਿਸੂਸ ਹੋਇਆ", "ਮੈਨੂੰ ਪਸੰਦ ਨਹੀਂ ਆਇਆ",
      "ਮੁਲਾਕਾਤ ਵਧੀਆ ਨਹੀਂ ਸੀ", "ਉਸ ਨਾਲ ਗੱਲ ਕਰਨਾ ਔਖਾ ਸੀ",
      "ਗੱਲਾਂ ਬਹੁਤ ਉਕਾਊ ਸਨ", "ਮੇਰੀ ਕਿਸਮ ਦੀ ਨਹੀਂ",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "ਖੁਸ਼ੀ ਨਾਲ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ",
      "ਫਿਰ ਗੱਲ ਕਰਨਾ ਚਾਹੁੰਦਾ ਹਾਂ", "ਉਸਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ",
      "ana ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "ana maria ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦੀ ਹਾਂ",
      "ਸੱਚਮੁੱਚ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "ਫਿਰ ਮਿਲੀਏ",
      "ਅਗਲੀ ਵਾਰ ਖੁਸ਼ੀ ਨਾਲ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "ਤੁਹਾਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ",
      "ana ਨਾਲ ਫਿਰ ਗੱਲ ਕਰਨਾ ਚਾਹੁੰਦਾ ਹਾਂ", "ਮੈਂ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ",
      "ਫਿਰ ਮਿਲਣਾ ਪਸੰਦ ਕਰਾਂਗਾ", "ਮੈਂ ana ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ",
      "ਸ਼ਾਇਦ, ਪਰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ",
      "ਭਰਾ ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ, ਪਰ ana ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", "ਮੁੜ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ",
      "ਫਿਰ ਗੱਲ ਕਰਨਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", "ਉਸਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ",
      "ਤੁਹਾਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", "ਇੱਕ ਵਾਰ ਹੀ ਕਾਫ਼ੀ ਹੈ",
      "ਮੇਰੇ ਲਈ ਇੱਕ ਵਾਰ ਹੀ ਕਾਫ਼ੀ ਹੈ", "ਫਿਰ ਮਿਲਣ ਦੀ ਕੋਈ ਯੋਜਨਾ ਨਹੀਂ",
      "ਉਸ ਨਾਲ ਫਿਰ ਗੱਲ ਕਰਨਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", "ਫਿਰ  ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ",
      "ਮੁੜ ਗੱਲ ਕਰਨਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", "ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦੀ",
      "ਮੈਂ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", "ਮੈਨੂੰ ਨਹੀਂ ਲੱਗਦਾ ਕਿ ਅਸੀਂ ਫਿਰ ਮਿਲਾਂਗੇ",
      "ਦੂਜੀ ਮੁਲਾਕਾਤ ਨਹੀਂ ਚਾਹੀਦੀ", "ਫਿਰ ਮੁਲਾਕਾਤ ਨਹੀਂ ਚਾਹੀਦੀ",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ਫਿਰ ana ਨੂੰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana ਨਾਲ ਫਿਰ ਗੱਲ ਕਰਨਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria ਨੂੰ ਮੁੜ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("josé ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("josé ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("josé ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robin ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jon ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ana ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ਫਿਰ ਫ਼ਿਲਮ ਦੇਖਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ਭਰਾ ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ਤੁਹਾਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("marko ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("minh ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("minh ਨਾਲ ਫਿਰ ਗੱਲ ਕਰਨਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("ਸ਼ਾਇਦ ana ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ਭੈਣ ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ਸ੍ਰੀ ana ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("O’Neil ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["O’Neil"])).toBe(true);
    expect(againDeclineForCounterpart("O’Neil ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["O'Neil"])).toBe(true);
    expect(againDeclineForCounterpart("O'Neil ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["O’Neil"])).toBe(true);
    expect(againDeclineForCounterpart("don't want to meet O’Neil again", ["O’Neil"])).toBe(true);
    expect(againDeclineForCounterpart("O’Neil ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Neil"])).toBe(false);
    expect(againDeclineForCounterpart("O’Neil ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["O’Nei"])).toBe(false);
    expect(againDeclineForCounterpart("josé ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Jose\u0301"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", ["Ana  Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ਭਰਾ ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ਧੰਨਵਾਦ", "neutral", false],
      ["ਬਹੁਤ ਧੰਨਵਾਦ", "neutral", false],
      ["ਤੁਹਾਡਾ ਬਹੁਤ ਧੰਨਵਾਦ", "neutral", false],
      ["ਫਿਰ ਧੰਨਵਾਦ", "neutral", false],
      ["ਸ਼ਾਇਦ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਸ਼ਾਇਦ, ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਸ਼ਾਇਦ, ਫਿਰ ਮਿਲੀਏ", "neutral", false],
      ["ਸ਼ਾਇਦ, ana ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਸ਼ਾਇਦ, ਫਿਰ ਗੱਲ ਕਰਨਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਸ਼ਾਇਦ, ਖੁਸ਼ੀ ਨਾਲ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਸ਼ਾਇਦ ਫਿਰ ਮਿਲੀਏ", "neutral", false],
      ["ਸ਼ਾਇਦ ਖੁਸ਼ੀ ਨਾਲ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਸ਼ਾਇਦ ana ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਪੱਕਾ ਨਹੀਂ, ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਪੱਕਾ ਨਹੀਂ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਪੱਕਾ ਨਹੀਂ, ana ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ, ਪਰ ਪੱਕਾ ਨਹੀਂ", "neutral", false],
      ["ਪੱਕਾ ਨਹੀਂ, ਫਿਰ ਗੱਲ ਕਰਨਾ ਚਾਹੁੰਦਾ ਹਾਂ ਕਿ ਨਹੀਂ", "neutral", false],
      ["ਸ਼ਾਇਦ ਫਿਰ ਗੱਲ ਕਰਨਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਪੱਕਾ ਨਹੀਂ, ਪਰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", true],
      ["ਪੱਕਾ ਨਹੀਂ, ਪਰ ana ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", true],
      ["ਕੌਫ਼ੀ ਬਹੁਤ ਵਧੀਆ ਸੀ", "neutral", false],
      ["ਖਾਣਾ ਬਹੁਤ ਵਧੀਆ ਸੀ", "neutral", false],
      ["ਫ਼ਿਲਮ ਬਹੁਤ ਵਧੀਆ ਸੀ", "neutral", false],
      ["ਫ਼ਿਲਮ ਉਕਾਊ ਸੀ", "neutral", false],
      ["ਸੰਗੀਤ ਬਹੁਤ ਵਧੀਆ ਸੀ", "neutral", false],
      ["ਮੌਸਮ ਬਹੁਤ ਵਧੀਆ ਸੀ", "neutral", false],
      ["ਮੌਸਮ ਬਹੁਤ ਮਾੜਾ ਸੀ", "neutral", false],
      ["ਸਟਾਫ਼ ਬਹੁਤ ਦਿਆਲੂ ਸੀ", "neutral", false],
      ["ਸਟਾਫ਼ ਬਹੁਤ ਬਦਤਮੀਜ਼ ਸੀ", "neutral", false],
      ["ਕਰਮਚਾਰੀ ਬਹੁਤ ਦਿਆਲੂ ਸੀ", "neutral", false],
      ["ਕਰਮਚਾਰੀ ਬਹੁਤ ਬਦਤਮੀਜ਼ ਸੀ", "neutral", false],
      ["ਰੈਸਟੋਰੈਂਟ ਬਹੁਤ ਵਧੀਆ ਸੀ", "neutral", false],
      ["ਰੈਸਟੋਰੈਂਟ ਬਹੁਤ ਮਾੜਾ ਸੀ", "neutral", false],
      ["ਕੁਰਸੀ ਬਹੁਤ ਸਖ਼ਤ ਸੀ", "neutral", false],
      ["ਮੈਨੂੰ ਕੌਫ਼ੀ ਪਸੰਦ ਹੈ", "neutral", false],
      ["ਮੈਨੂੰ ਕੌਫ਼ੀ ਪਸੰਦ ਨਹੀਂ", "neutral", false],
      ["ਮੈਨੂੰ ਸੰਗੀਤ ਪਸੰਦ ਹੈ", "neutral", false],
      ["ਸੰਗੀਤ ਸੁਣਨਾ ਪਸੰਦ ਹੈ", "neutral", false],
      ["ਫ਼ਿਲਮ ਦੇਖਣਾ ਪਸੰਦ ਹੈ", "neutral", false],
      ["ਫਿਰ ਫ਼ਿਲਮ ਦੇਖਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਭਰਾ ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", "neutral", false],
      ["ਭੈਣ ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਨਹੀਂ ਚਾਹੁੰਦਾ", "neutral", false],
      ["ਭਰਾ ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਭੈਣ ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦੀ ਹਾਂ", "neutral", false],
      ["ਭਰਾ ਨਾਲ ਫਿਰ ਗੱਲ ਕਰਨਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਭੈਣ ਨਾਲ ਫਿਰ ਗੱਲ ਕਰਨਾ ਚਾਹੁੰਦੀ ਹਾਂ", "neutral", false],
      ["ਭਰਾ ਨੂੰ ਖੁਸ਼ੀ ਨਾਲ ਫਿਰ ਮਿਲਣਾ ਚਾਹੁੰਦਾ ਹਾਂ", "neutral", false],
      ["ਭਰਾ ਨੂੰ ਫਿਰ ਮਿਲਣਾ ਪਸੰਦ ਕਰਾਂਗਾ", "neutral", false],
      ["ਗੱਲਾਂ ਉਕਾਊ ਨਹੀਂ ਸਨ", "neutral", false],
      ["ਮੈਨੂੰ ਅਸਹਿਜ ਨਹੀਂ ਲੱਗਾ", "neutral", false],
      ["ਉਹ ਬਦਤਮੀਜ਼ ਨਹੀਂ ਸੀ", "neutral", false],
      ["ਸਥਿਤੀ ਅਜੀਬ ਨਹੀਂ ਸੀ", "neutral", false],
      ["ਮੁਲਾਕਾਤ ਬਹੁਤ ਮਾੜੀ ਨਹੀਂ ਸੀ", "neutral", false],
      ["ਮੈਂ ਥੱਕਿਆ ਹਾਂ", "neutral", false],
      ["ਮੈਨੂੰ ਭੁੱਖ ਲੱਗੀ ਹੈ", "neutral", false],
      ["ਕੱਲ੍ਹ ਕੰਮ ਹੈ", "neutral", false],
      ["ਕੱਲ੍ਹ ਤੁਹਾਨੂੰ ਮਿਲਾਂਗਾ", "neutral", false],
      ["ਮੈਂ ਘਰ ਜਾ ਰਿਹਾ ਹਾਂ", "neutral", false],
      ["ਅੱਜ ਮੀਂਹ ਪੈ ਰਿਹਾ ਹੈ", "neutral", false],
      ["ਕੱਲ੍ਹ ਫਿਰ ਕੰਮ ਹੈ", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
