import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Uzbek counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "juda yaxshi bo'ldi", "menga juda yoqdi",
      "juda maroqli edi", "sen bilan tanishish yoqimli edi",
      "gaplashish oson edi", "suhbat juda yaxshi bo'ldi",
      "yaxshi tushunishdik", "ko'p umumiy narsalarimiz bor",
      "juda ko'p kuldik", "u juda mehribon",
      "u juda qiziqarli", "o'zimni qulay his qildim",
      "vaqt tez o'tdi", "juda ta'sirli edi",
      "uchrashuv juda yaxshi bo'ldi", "juda yoqimli edi",
      "suhbat yaxshi davom etdi", "bir-birimizga mos keldik",
      "umumiy qiziqishlarimiz bor", "u bilan tanishish yoqimli edi",
      "o'zimni juda yaxshi his qildim", "juda qiziqarli edi",
      "tanishganimizdan xursandman", "u juda yaxshi odam",
      "ajoyib edi",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "umuman tushunishmadik", "bir-birimizni tushunmadik",
      "kimyo yo'q", "oramizda kimyo yo'q",
      "umumiy hech narsamiz yo'q", "umumiy qiziqishlarimiz yo'q",
      "suhbat yaxshi bo'lmadi", "u mening tipim emas",
      "mening tipim emas", "mening uslubim emas",
      "menga umuman yoqmadi", "umuman zavqlanmadim",
      "suhbat zerikarli edi", "uchrashuv zerikarli edi",
      "zerikarli edi", "o'zimni noqulay his qildim",
      "g'alati muhit edi", "vaziyat g'alati edi",
      "u xushmuomala emas", "u qo'pol",
      "u juda qo'pol", "uchrashuv dahshatli edi",
      "o'rtacha edi", "gaplashadigan hech narsa yo'q edi",
      "suhbat yaxshi ketmadi", "o'zimni tarang his qildim",
      "menga yoqmadi", "uchrashuv yaxshi bo'lmadi",
      "u bilan gaplashish qiyin edi", "suhbat juda zerikarli edi",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "yana uchrashishni xohlayman", "mamnuniyat bilan yana uchrashaman",
      "yana gaplashishni xohlayman", "u bilan yana uchrashishni xohlayman",
      "ana bilan yana uchrashishni xohlayman", "ana maria bilan yana uchrashishni xohlayman",
      "haqiqatan ham yana uchrashishni xohlayman", "yana ko'rishishni xohlayman",
      "keling yana uchrashaylik", "keyingi safar mamnuniyat bilan uchrashaman",
      "sen bilan yana uchrashishni xohlayman", "ana bilan yana gaplashishni xohlayman",
      "yana u bilan uchrashishni xohlayman", "yana sen bilan gaplashishni istayman",
      "yana uchrashishni istayman", "yana uchrashaylik",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "yana uchrashishni xohlamayman", "boshqa uchrashishni xohlamayman",
      "yana uchrashishni istamayman", "yana ko'rishni xohlamayman",
      "sen bilan yana uchrashishni xohlamayman", "bir marta yetarli",
      "menga bir marta yetarli", "yana uchrashishni rejalashtirmayman",
      "u bilan yana uchrashishni xohlamayman", "yana  uchrashishni xohlamayman",
      "yana gaplashishni xohlamayman", "u bilan yana gaplashishni xohlamayman",
      "boshqa gaplashishni xohlamayman", "uni yana ko'rishni xohlamayman",
      "yana uchrashamiz deb o'ylamayman", "ikkinchi uchrashuvni xohlamayman",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana bilan yana uchrashishni xohlamayman", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana bilan yana uchrashishni xohlamayman", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko bilan yana uchrashishni xohlamayman", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("yana ana bilan uchrashishni xohlamayman", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana bilan yana gaplashishni xohlamayman", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria bilan yana uchrashishni xohlamayman", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria bilan yana uchrashishni xohlamayman", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria bilan boshqa uchrashishni xohlamayman", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("josé bilan yana uchrashishni xohlamayman", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("josé bilan yana uchrashishni xohlamayman", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("josé bilan yana uchrashishni xohlamayman", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robin bilan yana uchrashishni xohlamayman", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin bilan yana uchrashishni xohlamayman", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jon bilan yana uchrashishni xohlamayman", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ana bilan yana uchrashishni xohlayman", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("yana film tomosha qilishni xohlayman", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("akam bilan yana uchrashishni xohlamayman", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("sen bilan yana uchrashishni xohlamayman", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("marko bilan yana uchrashishni xohlamayman", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("minh bilan yana uchrashishni xohlamayman", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("minh bilan yana gaplashishni xohlamayman", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("balki ana bilan yana uchrashishni xohlayman", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("opam bilan yana uchrashishni xohlamayman", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("janob ana bilan yana uchrashishni xohlamayman", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("éva bilan yana uchrashishni xohlamayman", ["Éva"])).toBe(true);
    expect(againDeclineForCounterpart("éva bilan yana uchrashishni xohlamayman", ["Va"])).toBe(false);
    expect(againDeclineForCounterpart("éva bilan yana uchrashishni xohlamayman", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("yana éva bilan uchrashishni xohlamayman", ["Éva"])).toBe(true);
    expect(againDeclineForCounterpart("ана bilan yana uchrashishni xohlamayman", ["Ана"])).toBe(true);
    expect(againDeclineForCounterpart("ана bilan yana uchrashishni xohlamayman", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("yana ана bilan uchrashishni xohlamayman", ["Ана"])).toBe(true);
    expect(againDeclineForCounterpart("yana ана bilan uchrashishni xohlamayman", ["Marko"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["rahmat", "neutral", false],
      ["katta rahmat", "neutral", false],
      ["senga katta rahmat", "neutral", false],
      ["yana rahmat", "neutral", false],
      ["balki yana uchrashishni xohlayman", "neutral", false],
      ["balki yana uchrashishni istayman", "neutral", false],
      ["balki mamnuniyat bilan yana uchrashaman", "neutral", false],
      ["balki ana bilan yana uchrashishni xohlayman", "neutral", false],
      ["balki u bilan yana uchrashishni xohlayman", "neutral", false],
      ["balki sen bilan yana uchrashishni xohlayman", "neutral", false],
      ["balki u bilan yana gaplashishni istayman", "neutral", false],
      ["balki sen bilan boshqa gaplashishni xohlayman", "neutral", false],
      ["balki yana u bilan uchrashishni xohlayman", "neutral", false],
      ["ishonchim komil emas, u bilan yana uchrashishni xohlayman", "neutral", false],
      ["ishonchim komil emas, sen bilan yana gaplashishni istayman", "neutral", false],
      ["u bilan yana uchrashishni xohlayman, lekin ishonchim komil emas", "neutral", false],
      ["ishonchim komil emas, yana uchrashishni xohlayman", "neutral", false],
      ["ishonchim komil emas yana uchrashishni xohlayman", "neutral", false],
      ["ishonchim komil emas, ana bilan yana uchrashishni xohlayman", "neutral", false],
      ["yana uchrashishni xohlayman, lekin ishonchim komil emas", "neutral", false],
      ["ishonchim komil emas, yana gaplashishni xohlaymanmi yoki yo'q", "neutral", false],
      ["balki yana uchrashaylik", "neutral", false],
      ["ishonchim komil emas, lekin yana uchrashishni xohlayman", "neutral", true],
      ["ishonchim komil emas, lekin ana bilan yana uchrashishni xohlayman", "neutral", true],
      ["ishonchim komil emas, lekin u bilan yana uchrashishni xohlayman", "neutral", true],
      ["ishonchim komil emas, lekin sen bilan yana gaplashishni istayman", "neutral", true],
      ["qahva juda yaxshi edi", "neutral", false],
      ["ovqat juda yaxshi edi", "neutral", false],
      ["film juda yaxshi edi", "neutral", false],
      ["film zerikarli edi", "neutral", false],
      ["musiqa juda yaxshi edi", "neutral", false],
      ["ob-havo juda yaxshi edi", "neutral", false],
      ["ob-havo dahshatli edi", "neutral", false],
      ["ofitsiant juda mehribon edi", "neutral", false],
      ["ofitsiant juda qo'pol edi", "neutral", false],
      ["xodimlar juda mehribon edi", "neutral", false],
      ["xodimlar juda qo'pol edi", "neutral", false],
      ["restoran juda yaxshi edi", "neutral", false],
      ["restoran dahshatli edi", "neutral", false],
      ["stul juda qattiq edi", "neutral", false],
      ["qahvani yaxshi ko'raman", "neutral", false],
      ["qahvani yoqtirmayman", "neutral", false],
      ["musiqani yaxshi ko'raman", "neutral", false],
      ["musiqa tinglashni yaxshi ko'raman", "neutral", false],
      ["film tomosha qilishni yaxshi ko'raman", "neutral", false],
      ["yana film tomosha qilishni xohlayman", "neutral", false],
      ["akam bilan yana uchrashishni xohlamayman", "neutral", false],
      ["opam bilan yana uchrashishni xohlamayman", "neutral", false],
      ["suhbat zerikarli emas edi", "neutral", false],
      ["o'zimni noqulay his qilmadim", "neutral", false],
      ["u qo'pol emas edi", "neutral", false],
      ["vaziyat g'alati emas edi", "neutral", false],
      ["uchrashuv dahshatli emas edi", "neutral", false],
      ["charchadim", "neutral", false],
      ["ochman", "neutral", false],
      ["ertaga ishim bor", "neutral", false],
      ["ertaga seni ko'raman", "neutral", false],
      ["uyga ketyapman", "neutral", false],
      ["bugun yomg'ir yog'yapti", "neutral", false],
      ["ertaga yana ishim bor", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
