import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Turkish counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "çok eğlendim", "buluşma harikaydı", "buluşma çok güzeldi",
      "sohbet çok güzeldi", "sohbet çok akıcıydı", "çok iyi anlaştık",
      "hemen kaynaştık", "aramızda kimya vardı", "kimyamız tuttu",
      "elektriğimiz tuttu", "çok güldük", "onunla konuşmak çok kolaydı",
      "o çok tatlıydı", "o çok kibardı", "o çok komikti",
      "çok keyif aldım", "iyi vakit geçirdim", "buluşma çok keyifliydi",
      "çok uyumluyduk", "çok ortak noktamız vardı", "akşam çok güzeldi",
      "onunla sohbet etmek çok keyifliydi", "tanıştığımıza çok sevindim",
      "buluşma çok iyi geçti",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "aramızda kimya yoktu", "kimya yoktu", "hiç anlaşamadık",
      "uyumlu değildik", "tipim değil", "ortak hiçbir şeyimiz yoktu",
      "ortak noktamız yoktu", "çok az ortak noktamız vardı",
      "ondan hoşlanmadım", "sohbet çok sıkıcıydı", "buluşma çok sıkıcıydı",
      "o çok sıkıcıydı", "kendimi garip hissettim",
      "kendimi rahatsız hissettim", "rahatsız oldum", "o çok kabaydı",
      "kaba davrandı", "o çok tuhaftı", "garip bir havası vardı",
      "idare ederdi", "öyle böyleydi", "buluşma berbattı",
      "buluşma çok kötüydü", "buluşma eğlenceli değildi",
      "buluşma güzel değildi", "buluşma iyi geçmedi", "buluşma çok gergindi",
      "bana karşı çok soğuktu", "hiç eğlenmedim",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "tekrar buluşmak isterim", "yine buluşalım", "tekrar görüşelim",
      "bir daha buluşalım", "onunla tekrar buluşmak istiyorum",
      "tekrar görüşmek isterim", "bir ara tekrar buluşalım",
      "umarım tekrar buluşuruz", "yine görüşmek isterim",
      "onunla tekrar görüşmek isterim", "çok eğlendim, tekrar buluşmak isterim",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("declines read as no again", () => {
    const decline = [
      "tekrar buluşmak istemiyorum", "onunla tekrar buluşmak istemiyorum",
      "bir daha buluşmak istemiyorum", "tekrar görüşmek istemiyorum",
      "bir daha görüşmeyelim", "tekrar buluşmayalım", "bir kez yeter",
      "onunla bir daha görüşmek istemiyorum",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("Marie ile tekrar buluşmak istemiyorum", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("Marie ile tekrar buluşmak istemiyorum", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("bir daha Marie ile buluşmak istemiyorum", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("Renée ile tekrar buluşmak istemiyorum", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("Marie'yle tekrar görüşmek istemiyorum", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("Marie ile tekrar buluşmak isterim", ["Marie"])).toBe(false);
    // Consonant-final names take the short 'la/'le suffix, in either order.
    expect(againDeclineForCounterpart("Can'la tekrar buluşmak istemiyorum", ["Can"])).toBe(true);
    expect(againDeclineForCounterpart("Can'la tekrar buluşmak istemiyorum", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("tekrar Can'la buluşmak istemiyorum", ["Can"])).toBe(true);
    expect(againDeclineForCounterpart("tekrar Can'la buluşmak istemiyorum", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("Can’la tekrar görüşmek istemiyorum", ["Can"])).toBe(true);
    expect(againDeclineForCounterpart("Can’la tekrar görüşmek istemiyorum", ["Jan"])).toBe(false);
    // Names with dotless ı fold to i in the body, so the lookup folds too.
    expect(againDeclineForCounterpart("Barış ile tekrar buluşmak istemiyorum", ["Barış"])).toBe(true);
    expect(againDeclineForCounterpart("Barış ile tekrar buluşmak istemiyorum", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("Işıl ile tekrar buluşmak istemiyorum", ["Işıl"])).toBe(true);
    expect(againDeclineForCounterpart("Işıl ile tekrar buluşmak istemiyorum", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("tekrar Barış'la buluşmak istemiyorum", ["Barış"])).toBe(true);
    expect(againDeclineForCounterpart("tekrar Barış'la buluşmak istemiyorum", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("Işıl'la tekrar buluşmak istemiyorum", ["Işıl"])).toBe(true);
    expect(againDeclineForCounterpart("Işıl'la tekrar buluşmak istemiyorum", ["Jan"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["tekrar teşekkürler", "neutral", false],
      ["teşekkürler", "neutral", false],
      ["yine teşekkür ederim", "neutral", false],
      ["tekrar buluşmak istediğimden emin değilim", "neutral", false],
      ["tekrar buluşmak konusunda kararsızım", "neutral", false],
      ["sohbet sıkıcı değildi", "neutral", false],
      ["o kaba değildi", "neutral", false],
      ["rahatsız olmadım", "neutral", false],
      ["yemek çok güzeldi", "neutral", false],
      ["film çok eğlenceliydi", "neutral", false],
      ["film çok sıkıcıydı", "neutral", false],
      ["garson çok kibardı", "neutral", false],
      ["öğretmen çok kabaydı", "neutral", false],
      ["filmi tekrar izlemek isterim", "neutral", false],
      ["hava çok güzeldi", "neutral", false],
      ["sandalye çok rahatsızdı", "neutral", false],
      ["çok yorgunum", "neutral", false],
      ["bir kahve daha isterim", "neutral", false],
      ["o yarın geliyor", "neutral", false],
      ["yemek çok kötüydü", "neutral", false],
      ["bilmiyorum", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["akşam yemeği çok güzeldi", "neutral", false],
      ["garip değildi", "neutral", false],
      ["kahve isterim", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
