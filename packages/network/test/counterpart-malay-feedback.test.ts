import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Malay counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "pertemuan itu sangat menyeronokkan", "pertemuan itu menyeronokkan",
      "perjumpaan itu menyeronokkan", "perbualan itu menyeronokkan",
      "malam itu sangat menyeronokkan", "pertemuan itu hebat",
      "perjumpaan itu hebat", "perbualan itu hebat",
      "pertemuan itu sangat baik", "saya sangat menikmati pertemuan itu",
      "saya sangat menikmati perbualan itu", "saya menikmati masa bersama dengannya",
      "kami serasi", "ada keserasian antara kami",
      "kami mempunyai banyak persamaan", "saya rasa selesa dengannya",
      "kami mudah berbual", "senang berbual dengannya",
      "perbualan kami mengalir dengan lancar", "semuanya berjalan lancar",
      "pertemuan itu berjalan dengan baik", "dia sangat mesra",
      "dia seorang yang hebat", "saya seronok berjumpa dengannya",
      "saya gembira dapat berjumpa dengannya",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "kami tiada persamaan", "kami tidak mempunyai persamaan",
      "kami tiada apa-apa persamaan", "persamaan kami sangat sedikit",
      "kami tidak banyak persamaan", "tiada keserasian antara kami",
      "kami tidak serasi", "keserasian itu tiada",
      "dia bukan jenis saya", "bukan jenis saya",
      "saya tidak menikmati pertemuan itu", "pertemuan itu tidak menyeronokkan",
      "saya tidak seronok berjumpa dengannya", "kami tidak mudah berbual",
      "perbualan itu tidak mengalir dengan lancar", "dia biadab",
      "dia kasar", "saya rasa tidak selesa",
      "saya berasa tidak selesa", "pertemuan itu membosankan",
      "perbualan itu membosankan", "pertemuan itu kekok",
      "pertemuan itu sangat kekok", "pertemuan itu teruk",
      "pertemuan itu sangat teruk", "perjumpaan itu teruk",
      "suasana itu pelik", "pertemuan itu pelik",
      "pertemuan itu biasa-biasa sahaja", "perjumpaan itu biasa sahaja",
      "pertemuan itu tidak hebat", "pertemuan itu tidak berjalan dengan baik",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "saya nak jumpa awak lagi", "saya mahu berjumpa dengan awak lagi",
      "saya ingin berjumpa lagi", "saya nak jumpa ana lagi",
      "saya mahu berjumpa dengan ana lagi", "saya nak jumpa ana maria lagi",
      "saya mahu berjumpa dengan ana maria lagi", "kita jumpa lagi",
      "harap kita dapat berjumpa lagi", "saya harap kita berjumpa lagi",
      "harap dapat berjumpa lagi", "jom jumpa lagi",
      "saya ingin jumpa awak lagi", "saya nak jumpa alpha-beta lagi",
      "pertemuan itu hebat, saya nak jumpa awak lagi",
      "kita jumpa lagi tidak lama lagi", "saya nak berbual dengan awak lagi",
      "saya nak jumpa marko lagi", "saya mahu berjumpa dengan marko lagi",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "saya tak nak jumpa awak lagi", "saya tidak mahu berjumpa dengan awak lagi",
      "saya tidak berminat untuk berjumpa dengan awak lagi", "saya tidak berminat untuk berjumpa lagi",
      "kita tidak perlu berjumpa lagi", "sekali sudah cukup",
      "tidak perlu pertemuan kedua", "saya  tak nak jumpa awak lagi",
      "pertemuan itu berjalan dengan baik, tetapi saya tak nak jumpa awak lagi",
      "saya tak nak jumpa awak lagi dalam masa terdekat", "saya  tidak berminat untuk berjumpa lagi",
      "pertemuan itu hebat, tetapi saya tak nak jumpa awak lagi",
      "kami tiada persamaan, saya tak nak jumpa awak lagi",
      "saya tidak berminat untuk berjumpa dengan awak lagi dalam masa terdekat",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("saya tak nak jumpa ana lagi", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("saya tak nak jumpa ana lagi", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("saya tak nak jumpa marko lagi", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("saya tidak mahu berjumpa dengan ana lagi", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("saya tidak berminat untuk berjumpa dengan ana lagi", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("saya tidak berminat untuk berjumpa dengan ana maria lagi", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("saya tak nak jumpa ana maria lagi", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("saya tak nak jumpa ana maria lagi", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("saya tak nak jumpa josé lagi", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("saya tak nak jumpa josé lagi", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("saya tak nak jumpa josé lagi", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("saya tak nak jumpa robin lagi", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("saya tak nak jumpa robin lagi", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("saya tak nak jumpa jon lagi", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("saya nak jumpa ana lagi", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("saya nak tengok filem itu lagi", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("saya tak nak jumpa abang saya lagi", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("saya tak nak jumpa awak lagi", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("saya tak nak jumpa marko lagi", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("saya tidak pasti, saya nak jumpa ana lagi", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("saya tak nak jumpa alpha-beta lagi", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("saya tak nak jumpa alpha-beta lagi", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("saya tak nak jumpa alpha-beta lagi", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("saya tidak berminat untuk berjumpa dengan alpha-beta lagi", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("saya tidak berminat untuk berjumpa dengan alpha-beta lagi", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("saya  tak nak jumpa ana lagi", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("saya tak nak jumpa kakak saya lagi", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("saya tak nak jumpa ana lagi", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("saya tidak berminat untuk berjumpa dengan ana maria lagi", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("saya tak nak jumpa adik saya lagi", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["terima kasih", "neutral", false],
      ["terima kasih banyak", "neutral", false],
      ["sekali lagi terima kasih", "neutral", false],
      ["terima kasih sekali lagi", "neutral", false],
      ["saya tidak pasti, saya nak jumpa awak lagi", "neutral", false],
      ["mungkin kita jumpa lagi", "neutral", false],
      ["saya tidak pasti, saya nak jumpa ana lagi", "neutral", false],
      ["saya nak jumpa awak lagi, tetapi saya tidak pasti", "neutral", false],
      ["saya tidak pasti, tetapi saya nak jumpa awak lagi", "neutral", true],
      ["saya tidak pasti, tetapi saya nak jumpa ana lagi", "neutral", true],
      ["filem itu hebat", "neutral", false],
      ["filem itu membosankan", "neutral", false],
      ["filem itu menyeronokkan", "neutral", false],
      ["filem itu teruk", "neutral", false],
      ["kopi itu sedap", "neutral", false],
      ["kopi itu teruk", "neutral", false],
      ["makanan itu sedap", "neutral", false],
      ["makanan itu teruk", "neutral", false],
      ["muzik itu hebat", "neutral", false],
      ["cuaca itu teruk", "neutral", false],
      ["tempat itu hebat", "neutral", false],
      ["kakitangan itu mesra", "neutral", false],
      ["kakitangan itu biadab", "neutral", false],
      ["kerusi itu tidak selesa", "neutral", false],
      ["saya suka kopi itu", "neutral", false],
      ["saya tidak suka kopi itu", "neutral", false],
      ["saya suka filem itu", "neutral", false],
      ["saya suka muzik itu", "neutral", false],
      ["saya tidak suka filem itu", "neutral", false],
      ["saya nak tengok filem itu lagi", "neutral", false],
      ["saya nak dengar muzik itu lagi", "neutral", false],
      ["saya nak jumpa abang saya lagi", "neutral", false],
      ["saya nak jumpa kakak saya lagi", "neutral", false],
      ["saya tak nak jumpa abang saya lagi", "neutral", false],
      ["saya tak nak jumpa kakak saya lagi", "neutral", false],
      ["pertemuan itu tidak membosankan", "neutral", false],
      ["perbualan itu tidak membosankan", "neutral", false],
      ["dia tidak biadab", "neutral", false],
      ["pertemuan itu tidak pelik", "neutral", false],
      ["pertemuan itu tidak teruk", "neutral", false],
      ["pertemuan itu tidak kekok", "neutral", false],
      ["saya penat", "neutral", false],
      ["saya lapar", "neutral", false],
      ["saya bekerja esok", "neutral", false],
      ["kita jumpa esok", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
