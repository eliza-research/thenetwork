import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Kannada counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "ತುಂಬಾ ಚೆನ್ನಾಗಿತ್ತು", "ತುಂಬಾ ಒಳ್ಳೆಯದಾಗಿತ್ತು",
      "ತುಂಬಾ ಮಜಾ ಬಂತು", "ನಿಮ್ಮನ್ನು ಭೇಟಿಯಾಗಿ ಸಂತೋಷವಾಯಿತು",
      "ಮಾತನಾಡುವುದು ಸುಲಭವಾಗಿತ್ತು", "ಮಾತುಕತೆ ತುಂಬಾ ಚೆನ್ನಾಗಿತ್ತು",
      "ನಾವು ಚೆನ್ನಾಗಿ ಹೊಂದಿಕೊಂಡೆವು", "ನಮ್ಮಲ್ಲಿ ತುಂಬಾ ಸಾಮ್ಯತೆ ಇದೆ",
      "ನಾವು ತುಂಬಾ ನಕ್ಕೆವು", "ಅವರು ತುಂಬಾ ದಯಾಳು",
      "ಅವರು ತುಂಬಾ ಆಸಕ್ತಿದಾಯಕ", "ನನಗೆ ಆರಾಮದಾಯಕ ಅನಿಸಿತು",
      "ಸಮಯ ಬೇಗ ಕಳೆಯಿತು", "ಒಳ್ಳೆಯ ಸಮಯ ಕಳೆಯಿತು",
      "ಭೇಟಿ ತುಂಬಾ ಚೆನ್ನಾಗಿತ್ತು", "ಮಾತುಕತೆ ಆಸಕ್ತಿದಾಯಕವಾಗಿತ್ತು",
      "ಮಾತುಕತೆ ಆರಾಮದಾಯಕವಾಗಿತ್ತು", "ನಾವು ಪರಸ್ಪರ ಸರಿಯಾಗಿದ್ದೇವೆ",
      "ಒಂದೇ ರೀತಿಯ ಆಸಕ್ತಿಗಳಿವೆ", "ಅವಳನ್ನು ಭೇಟಿಯಾಗಿ ಸಂತೋಷವಾಯಿತು",
      "ನನಗೆ ತುಂಬಾ ಚೆನ್ನಾಗಿ ಅನಿಸಿತು", "ನಿಮ್ಮನ್ನು ಭೇಟಿಯಾಗಿ ತುಂಬಾ ಸಂತೋಷವಾಯಿತು",
      "ಅವರು ತುಂಬಾ ಒಳ್ಳೆಯ ವ್ಯಕ್ತಿ", "ಅದ್ಭುತವಾಗಿತ್ತು",
      "ಚೆನ್ನಾಗಿ ಸಮಯ ಕಳೆಯಿತು",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ನಾವು ಹೊಂದಿಕೊಂಡಿಲ್ಲ", "ನಮ್ಮಲ್ಲಿ ಏನೂ ಸಾಮ್ಯತೆ ಇಲ್ಲ",
      "ಯಾವುದೇ ಕೆಮಿಸ್ಟ್ರಿ ಇಲ್ಲ", "ನಮ್ಮ ನಡುವೆ ಕೆಮಿಸ್ಟ್ರಿ ಇಲ್ಲ",
      "ಸಾಮಾನ್ಯ ಆಸಕ್ತಿಗಳಿಲ್ಲ", "ಮಾತುಕತೆ ಚೆನ್ನಾಗಿರಲಿಲ್ಲ",
      "ಅವನು ನನ್ನ ರೀತಿಯವನಲ್ಲ", "ನನ್ನ ರೀತಿಯವನಲ್ಲ",
      "ನನ್ನ ಶೈಲಿಯಲ್ಲ", "ನನಗೆ ಸ್ವಲ್ಪವೂ ಇಷ್ಟವಾಗಲಿಲ್ಲ",
      "ನನಗೆ ಏನೂ ಇಷ್ಟವಾಗಲಿಲ್ಲ", "ಮಾತುಕತೆ ಬೇಸರವಾಗಿತ್ತು",
      "ಭೇಟಿ ಬೇಸರವಾಗಿತ್ತು", "ಬೇಸರವಾಗಿತ್ತು",
      "ನನಗೆ ಅಸಹಜ ಅನಿಸಿತು", "ವಾತಾವರಣ ವಿಚಿತ್ರವಾಗಿತ್ತು",
      "ಪರಿಸ್ಥಿತಿ ವಿಚಿತ್ರವಾಗಿತ್ತು", "ಅವರು ವಿನಯವಂತರಾಗಿರಲಿಲ್ಲ",
      "ಅವರು ಒರಟಾಗಿದ್ದರು", "ಅವರು ತುಂಬಾ ಒರಟು",
      "ಭೇಟಿ ತುಂಬಾ ಕೆಟ್ಟದಾಗಿತ್ತು", "ಸಾಧಾರಣವಾಗಿತ್ತು",
      "ಮಾತನಾಡಲು ಏನೂ ಇರಲಿಲ್ಲ", "ಮಾತುಕತೆ ಆರಾಮದಾಯಕವಾಗಿರಲಿಲ್ಲ",
      "ನನಗೆ ಒತ್ತಡ ಅನಿಸಿತು", "ನನಗೆ ಇಷ್ಟವಾಗಲಿಲ್ಲ",
      "ಭೇಟಿ ಚೆನ್ನಾಗಿರಲಿಲ್ಲ", "ಅವರೊಂದಿಗೆ ಮಾತನಾಡುವುದು ಕಷ್ಟವಾಗಿತ್ತು",
      "ಮಾತುಕತೆ ತುಂಬಾ ಬೇಸರವಾಗಿತ್ತು", "ನನ್ನ ರೀತಿಯವಳಲ್ಲ",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ", "ಸಂತೋಷದಿಂದ ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ",
      "ಮತ್ತೆ ಮಾತನಾಡಲು ಬಯಸುತ್ತೇನೆ", "ಅವಳನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ",
      "ana ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ", "ana maria ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ",
      "ನಿಜವಾಗಿಯೂ ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ", "ಮತ್ತೆ ಭೇಟಿಯಾಗೋಣ",
      "ಮುಂದಿನ ಬಾರಿ ಸಂತೋಷದಿಂದ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ", "ನಿಮ್ಮನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ",
      "ana ಜೊತೆ ಮತ್ತೆ ಮಾತನಾಡಲು ಬಯಸುತ್ತೇನೆ", "ನಾನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ",
      "ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಇಷ್ಟಪಡುತ್ತೇನೆ", "ನಾನು ana ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", "ಪುನಃ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ",
      "ಮತ್ತೆ ಮಾತನಾಡಲು ಬಯಸುವುದಿಲ್ಲ", "ಅವಳನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ",
      "ನಿಮ್ಮನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", "ಒಮ್ಮೆ ಸಾಕು",
      "ನನಗೆ ಒಮ್ಮೆ ಸಾಕು", "ಮತ್ತೆ ಭೇಟಿಯಾಗುವ ಯೋಜನೆ ಇಲ್ಲ",
      "ಅವರೊಂದಿಗೆ ಮತ್ತೆ ಮಾತನಾಡಲು ಬಯಸುವುದಿಲ್ಲ", "ಮತ್ತೆ  ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ",
      "ಮತ್ತೆ ಮಾತನಾಡಲು ಇಷ್ಟವಿಲ್ಲ", "ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಇಷ್ಟವಿಲ್ಲ",
      "ನಾನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", "ನಾವು ಮತ್ತೆ ಭೇಟಿಯಾಗುತ್ತೇವೆ ಅಂತ ಅನಿಸುವುದಿಲ್ಲ",
      "ಎರಡನೇ ಭೇಟಿ ಬೇಡ", "ಮತ್ತೊಂದು ಭೇಟಿ ಬೇಡ",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ಮತ್ತೆ ana ಅವರನ್ನು ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana ಜೊತೆ ಮತ್ತೆ ಮಾತನಾಡಲು ಬಯಸುವುದಿಲ್ಲ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria ಅವರನ್ನು ಪುನಃ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("josé ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("josé ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("josé ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robin ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jon ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ana ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ಮತ್ತೆ ಸಿನಿಮಾ ನೋಡಲು ಬಯಸುತ್ತೇನೆ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ಸಹೋದರನನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ನಿಮ್ಮನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("marko ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("minh ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("minh ಜೊತೆ ಮತ್ತೆ ಮಾತನಾಡಲು ಬಯಸುವುದಿಲ್ಲ", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("ಬಹುಶಃ ana ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ಸಹೋದರಿಯನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ಶ್ರೀ ana ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ಧನ್ಯವಾದಗಳು", "neutral", false],
      ["ತುಂಬಾ ಧನ್ಯವಾದಗಳು", "neutral", false],
      ["ನಿಮಗೆ ತುಂಬಾ ಧನ್ಯವಾದಗಳು", "neutral", false],
      ["ಮತ್ತೆ ಧನ್ಯವಾದಗಳು", "neutral", false],
      ["ಬಹುಶಃ ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ", "neutral", false],
      ["ಬಹುಶಃ ಮತ್ತೆ ಭೇಟಿಯಾಗೋಣ", "neutral", false],
      ["ಬಹುಶಃ ಸಂತೋಷದಿಂದ ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ", "neutral", false],
      ["ಬಹುಶಃ ana ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ", "neutral", false],
      ["ಖಚಿತವಿಲ್ಲ, ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ", "neutral", false],
      ["ಖಚಿತವಿಲ್ಲ ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ", "neutral", false],
      ["ಖಚಿತವಿಲ್ಲ, ana ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ", "neutral", false],
      ["ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ, ಆದರೆ ಖಚಿತವಿಲ್ಲ", "neutral", false],
      ["ಖಚಿತವಿಲ್ಲ, ಮತ್ತೆ ಮಾತನಾಡಲು ಬಯಸುತ್ತೇನೆಯೋ ಇಲ್ಲವೋ", "neutral", false],
      ["ಬಹುಶಃ ಮತ್ತೆ ಮಾತನಾಡಲು ಬಯಸುತ್ತೇನೆ", "neutral", false],
      ["ಖಚಿತವಿಲ್ಲ, ಆದರೆ ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ", "neutral", true],
      ["ಖಚಿತವಿಲ್ಲ, ಆದರೆ ana ಅವರನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೇನೆ", "neutral", true],
      ["ಕಾಫಿ ತುಂಬಾ ಚೆನ್ನಾಗಿತ್ತು", "neutral", false],
      ["ಊಟ ತುಂಬಾ ಚೆನ್ನಾಗಿತ್ತು", "neutral", false],
      ["ಸಿನಿಮಾ ತುಂಬಾ ಚೆನ್ನಾಗಿತ್ತು", "neutral", false],
      ["ಸಿನಿಮಾ ಬೇಸರವಾಗಿತ್ತು", "neutral", false],
      ["ಸಂಗೀತ ತುಂಬಾ ಚೆನ್ನಾಗಿತ್ತು", "neutral", false],
      ["ಹವಾಮಾನ ತುಂಬಾ ಚೆನ್ನಾಗಿತ್ತು", "neutral", false],
      ["ಹವಾಮಾನ ತುಂಬಾ ಕೆಟ್ಟದಾಗಿತ್ತು", "neutral", false],
      ["ಸಿಬ್ಬಂದಿ ತುಂಬಾ ದಯಾಳು ಆಗಿದ್ದರು", "neutral", false],
      ["ಸಿಬ್ಬಂದಿ ತುಂಬಾ ಒರಟಾಗಿದ್ದರು", "neutral", false],
      ["ನೌಕರರು ತುಂಬಾ ದಯಾಳು ಆಗಿದ್ದರು", "neutral", false],
      ["ಸಹೋದರ ಜೊತೆ ಮತ್ತೆ ಮಾತನಾಡಲು ಬಯಸುತ್ತೇನೆ", "neutral", false],
      ["ರೆಸ್ಟೋರೆಂಟ್ ತುಂಬಾ ಚೆನ್ನಾಗಿತ್ತು", "neutral", false],
      ["ರೆಸ್ಟೋರೆಂಟ್ ತುಂಬಾ ಕೆಟ್ಟದಾಗಿತ್ತು", "neutral", false],
      ["ಕುರ್ಚಿ ತುಂಬಾ ಗಟ್ಟಿಯಾಗಿತ್ತು", "neutral", false],
      ["ನನಗೆ ಕಾಫಿ ಇಷ್ಟ", "neutral", false],
      ["ನನಗೆ ಕಾಫಿ ಇಷ್ಟವಿಲ್ಲ", "neutral", false],
      ["ನನಗೆ ಸಂಗೀತ ಇಷ್ಟ", "neutral", false],
      ["ಸಂಗೀತ ಕೇಳುವುದು ಇಷ್ಟ", "neutral", false],
      ["ಸಿನಿಮಾ ನೋಡುವುದು ಇಷ್ಟ", "neutral", false],
      ["ಮತ್ತೆ ಸಿನಿಮಾ ನೋಡಲು ಬಯಸುತ್ತೇನೆ", "neutral", false],
      ["ಸಹೋದರನನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", "neutral", false],
      ["ಸಹೋದರಿಯನ್ನು ಮತ್ತೆ ಭೇಟಿಯಾಗಲು ಬಯಸುವುದಿಲ್ಲ", "neutral", false],
      ["ಮಾತುಕತೆ ಬೇಸರವಾಗಿರಲಿಲ್ಲ", "neutral", false],
      ["ನನಗೆ ಅಸಹಜ ಅನಿಸಲಿಲ್ಲ", "neutral", false],
      ["ಅವರು ಒರಟಾಗಿರಲಿಲ್ಲ", "neutral", false],
      ["ಪರಿಸ್ಥಿತಿ ವಿಚಿತ್ರವಾಗಿರಲಿಲ್ಲ", "neutral", false],
      ["ಭೇಟಿ ತುಂಬಾ ಕೆಟ್ಟದಾಗಿರಲಿಲ್ಲ", "neutral", false],
      ["ನಾನು ಸುಸ್ತಾಗಿದ್ದೇನೆ", "neutral", false],
      ["ನನಗೆ ಹಸಿವಾಗಿದೆ", "neutral", false],
      ["ನಾಳೆ ಕೆಲಸ ಇದೆ", "neutral", false],
      ["ನಾಳೆ ನಿಮ್ಮನ್ನು ಭೇಟಿಯಾಗುತ್ತೇನೆ", "neutral", false],
      ["ನಾನು ಮನೆಗೆ ಹೋಗುತ್ತಿದ್ದೇನೆ", "neutral", false],
      ["ಇಂದು ಮಳೆ ಬರುತ್ತಿದೆ", "neutral", false],
      ["ನಾಳೆ ಮತ್ತೆ ಕೆಲಸ ಇದೆ", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
