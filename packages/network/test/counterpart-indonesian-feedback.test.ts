import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Indonesian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "seru banget", "asik banget", "pertemuannya menyenangkan",
      "ngobrolnya nyambung banget", "nyambung banget", "langsung klik",
      "ada chemistry-nya", "chemistry-nya dapet", "cocok banget",
      "dia asik banget", "dia ramah banget", "dia lucu banget",
      "dia menyenangkan", "betah ngobrol sama dia", "obrolannya ngalir banget",
      "banyak ketawa", "malam yang menyenangkan", "senang banget ketemu dia",
      "kesannya bagus banget", "suasananya enak banget", "vibes-nya enak",
      "dia baik banget", "dia baik", "DIA LUCU", "dia lucu", "dia ramah", "seru ngobrol sama dia", "asik diajak ngobrol",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nggak ada chemistry", "chemistry-nya nggak dapet", "nggak klik",
      "nggak nyambung", "nggak cocok", "bukan tipeku", "bukan tipe saya",
      "nggak ada kesamaan", "nggak punya kesamaan", "kesamaannya sedikit",
      "nggak suka sama dia", "pertemuannya canggung", "canggung banget",
      "aku nggak nyaman", "dia kasar", "dia nggak sopan",
      "obrolannya membosankan", "pertemuannya membosankan", "dia membosankan",
      "dia aneh", "rasanya aneh", "suasananya nggak enak",
      "biasa aja", "nggak seru", "nggak asik", "nggak menyenangkan",
      "pertemuannya parah", "kaku banget", "obrolannya garing banget",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "mau ketemu lagi", "pengen ketemu lagi sama dia", "mau ketemuan lagi",
      "ayo ketemu lagi", "semoga bisa ketemu lagi", "lain kali ketemu lagi ya",
      "mau jalan lagi sama dia", "pengen jalan lagi", "ketemu lagi yuk",
      "mau ngobrol lagi sama dia", "seru banget, mau ketemu lagi",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("declines read as no again", () => {
    const decline = [
      "nggak mau ketemu lagi", "nggak mau ketemu dia lagi", "nggak usah ketemu lagi",
      "jangan ketemu lagi", "nggak mau ketemuan lagi", "cukup sekali aja",
      "nggak mau jalan lagi sama dia", "ogah ketemu lagi",
      "nggak mau ngobrol lagi sama dia", "nggak usah ngobrol lagi", "jangan ngobrol lagi", "ogah ngobrol lagi",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("nggak mau ketemu Marie lagi", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("nggak mau ketemu Marie lagi", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("nggak mau ketemu lagi sama Marie", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("nggak mau ketemu Renée lagi", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("nggak mau jalan lagi sama Marie", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("tidak mau ngobrol lagi sama Marie", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("tidak mau ngobrol lagi sama Marie", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("nggak mau ngobrol Marie lagi", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("mau ketemu Marie lagi", ["Marie"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["terima kasih lagi", "neutral", false],
      ["terima kasih", "neutral", false],
      ["makasih lagi", "neutral", false],
      ["nggak yakin mau ketemu lagi", "neutral", false],
      ["ragu mau ketemu lagi", "neutral", false],
      ["ragu mau ngobrol lagi", "neutral", false],
      ["nggak yakin mau ngobrol lagi", "neutral", false],
      ["nggak canggung kok", "neutral", false],
      ["dia nggak kasar", "neutral", false],
      ["nggak membosankan kok", "neutral", false],
      ["makanannya enak banget", "neutral", false],
      ["filmnya membosankan", "neutral", false],
      ["nggak suka restorannya", "neutral", false],
      ["filmnya seru banget", "neutral", false],
      ["film itu seru banget", "neutral", false],
      ["film itu membosankan", "neutral", false],
      ["film itu lucu banget", "neutral", false],
      ["film itu nggak seru", "neutral", false],
      ["makanan itu enak banget", "neutral", false],
      ["pelayannya ramah banget", "neutral", false],
      ["gurunya kasar", "neutral", false],
      ["mau nonton film itu lagi", "neutral", false],
      ["nggak mau nonton film itu lagi", "neutral", false],
      ["mau pulang", "neutral", false],
      ["aku capek banget", "neutral", false],
      ["kursinya nggak nyaman", "neutral", false],
      ["sudah malam", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["mau kopi", "neutral", false],
      ["dia datang besok", "neutral", false],
      ["makanannya nggak enak", "neutral", false],
      ["aku nggak tahu", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
