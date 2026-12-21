import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Maithili counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "बहुत नीक लागल", "साँचो नीक लागल",
      "बहुत मजा आएल", "अहाँ सँ भेंट कए नीक लागल",
      "गप्प करब आसान छल", "बातचीत बहुत नीक लागल",
      "हमरा सभक बहुत मेल अछि", "हमरा सभक बीच बहुत मेल अछि",
      "हम सभ बहुत हँसलहुँ", "ओ बहुत दयालु छथि",
      "ओ बहुत मजेदार लोक छथि", "हमरा आराम लागल",
      "नीक समय बितल", "भेंट बहुत नीक लागल",
      "बातचीत मजेदार छल", "बातचीत आसान छल",
      "हम सभ नीक जोड़ी छी", "एके तरहक रुचि अछि",
      "हुनका सँ भेंट कए नीक लागल", "हम बहुत खुश भेलहुँ",
      "अहाँ सँ भेंट कए बहुत नीक लागल", "ओ बहुत नीक लोक छथि",
      "ई बहुत नीक छल", "बहुत नीक छल",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "हमरा सभक मेल नहि अछि", "किछु साझा नहि अछि",
      "कोनो मेल नहि अछि", "हमरा सभक बीच मेल नहि अछि",
      "साझा रुचि नहि अछि", "बातचीत नीक नहि लागल",
      "ओ हमर तरहक लोक नहि छथि", "हमर तरहक नहि",
      "हमर प्रकारक नहि", "हमरा बिल्कुल नीक नहि लागल",
      "हमरा कनेको नीक नहि लागल", "बातचीत उबाऊ छल",
      "भेंट उबाऊ छल", "उबाऊ लागल",
      "हमरा असहज लागल", "माहौल अजीब छल",
      "स्थिति अजीब छल", "ओ भद्र नहि छलाह",
      "ओ अभद्र छलाह", "ओ बहुत अभद्र छथि",
      "भेंट बहुत खराब छल", "साधारण छल",
      "गप्प करबा लेल किछु नहि छल", "बातचीत आसान नहि छल",
      "हमरा बहुत दबाव लागल", "हमरा नीक नहि लागल",
      "भेंट नीक नहि लागल", "हुनका संग गप्प करब कठिन छल",
      "बातचीत बहुत उबाऊ छल", "ओ हमर प्रकारक लोक नहि छथि",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "फेर भेंट करए चाहैत छी", "खुशी सँ फेर भेंट करए चाहैत छी",
      "फेर गप्प करए चाहैत छी", "हुनका सँ फेर भेंट करए चाहैत छी",
      "ana केँ फेर भेंट करए चाहैत छी", "ana maria केँ फेर भेंट करए चाहैत छी",
      "साँचो फेर भेंट करए चाहैत छी", "फेर भेंट करब",
      "अगिला बेर खुशी सँ भेंट करए चाहैत छी", "अहाँ सँ फेर भेंट करए चाहैत छी",
      "ana संग फेर गप्प करए चाहैत छी", "हम फेर भेंट करए चाहैत छी",
      "आर एक बेर भेंट करए चाहैत छी", "हम आर एक बेर भेंट करए चाहैत छी",
      "अहाँ सँ आर एक बेर भेंट करए चाहैत छी", "हुनका सँ फेर गप्प करए चाहैत छी",
      "alpha-beta केँ फेर भेंट करए चाहैत छी",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "फेर भेंट करए नहि चाहैत छी", "आर एक बेर भेंट करए नहि चाहैत छी",
      "फेर गप्प करए नहि चाहैत छी", "हुनका सँ फेर भेंट करए नहि चाहैत छी",
      "अहाँ सँ फेर भेंट करए नहि चाहैत छी", "एक बेर काफी अछि",
      "हमरा लेल एक बेर काफी अछि", "फेर भेंटक कोनो योजना नहि अछि",
      "हुनका संग फेर गप्प करए नहि चाहैत छी", "फेर  भेंट करए नहि चाहैत छी",
      "फेर गप्प करबाक इच्छा नहि अछि", "फेर भेंट करबाक इच्छा नहि अछि",
      "हम फेर भेंट करए नहि चाहैत छी", "हम सभ फेर भेंट करब से नहि सोचैत छी",
      "दोसर बेर भेंट करबाक जरूरत नहि अछि", "आर एक बेर भेंट करबाक जरूरत नहि अछि",
      "आर एक बेर भेंट करबाक इच्छा नहि अछि", "हुनका सँ फेर भेंट करबाक इच्छा नहि अछि",
      "अहाँ सँ फेर गप्प करबाक इच्छा नहि अछि", "हुनका संग फेर गप्प करबाक इच्छा नहि अछि",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana केँ फेर भेंट करए नहि चाहैत छी", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana केँ फेर भेंट करए नहि चाहैत छी", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko केँ फेर भेंट करए नहि चाहैत छी", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("फेर ana केँ भेंट करए नहि चाहैत छी", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana संग फेर गप्प करए नहि चाहैत छी", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria केँ फेर भेंट करए नहि चाहैत छी", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria केँ फेर भेंट करए नहि चाहैत छी", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria केँ आर एक बेर भेंट करए नहि चाहैत छी", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("josé केँ फेर भेंट करए नहि चाहैत छी", ["Jos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("josé केँ फेर भेंट करए नहि चाहैत छी", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("josé केँ फेर भेंट करए नहि चाहैत छी", ["Jos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("robin केँ फेर भेंट करए नहि चाहैत छी", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin केँ फेर भेंट करए नहि चाहैत छी", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jon केँ फेर भेंट करए नहि चाहैत छी", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ana केँ फेर भेंट करए चाहैत छी", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("फेर फिल्म देखए चाहैत छी", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("भाइ केँ फेर भेंट करए नहि चाहैत छी", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("अहाँ सँ फेर भेंट करए नहि चाहैत छी", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("marko केँ फेर भेंट करए नहि चाहैत छी", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("minh केँ फेर भेंट करए नहि चाहैत छी", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("minh संग फेर गप्प करए नहि चाहैत छी", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("शायद ana केँ फेर भेंट करए चाहैत छी", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("बहिन केँ फेर भेंट करए नहि चाहैत छी", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana बाबू केँ फेर भेंट करए नहि चाहैत छी", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-beta केँ फेर भेंट करए नहि चाहैत छी", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-beta केँ फेर भेंट करए नहि चाहैत छी", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-beta केँ फेर भेंट करए नहि चाहैत छी", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("फेर alpha-beta केँ भेंट करए नहि चाहैत छी", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("फेर alpha-beta केँ भेंट करए नहि चाहैत छी", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-beta संग फेर गप्प करए नहि चाहैत छी", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-beta संग फेर गप्प करए नहि चाहैत छी", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ana केँ फेर भेंट करबाक इच्छा नहि अछि", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana केँ फेर भेंट करबाक इच्छा नहि अछि", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("फेर ana केँ भेंट करबाक इच्छा नहि अछि", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("फेर ana केँ भेंट करबाक इच्छा नहि अछि", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko केँ फेर भेंट करबाक इच्छा नहि अछि", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("marko केँ फेर भेंट करबाक इच्छा नहि अछि", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana संग फेर गप्प करबाक इच्छा नहि अछि", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana संग फेर गप्प करबाक इच्छा नहि अछि", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("फेर ana संग गप्प करबाक इच्छा नहि अछि", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("फेर ana संग गप्प करबाक इच्छा नहि अछि", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria केँ फेर भेंट करबाक इच्छा नहि अछि", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria केँ फेर भेंट करबाक इच्छा नहि अछि", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("फेर ana maria केँ भेंट करबाक इच्छा नहि अछि", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("फेर ana maria केँ भेंट करबाक इच्छा नहि अछि", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria केँ आर एक बेर भेंट करबाक इच्छा नहि अछि", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("आर एक बेर ana केँ भेंट करबाक इच्छा नहि अछि", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("आर एक बेर ana केँ भेंट करबाक इच्छा नहि अछि", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ana बाबू केँ फेर भेंट करबाक इच्छा नहि अछि", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-beta केँ फेर भेंट करबाक इच्छा नहि अछि", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-beta केँ फेर भेंट करबाक इच्छा नहि अछि", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("फेर alpha-beta केँ भेंट करबाक इच्छा नहि अछि", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("फेर alpha-beta केँ भेंट करबाक इच्छा नहि अछि", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("josé केँ फेर भेंट करबाक इच्छा नहि अछि", ["Jos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("josé केँ फेर भेंट करबाक इच्छा नहि अछि", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("robin केँ फेर भेंट करबाक इच्छा नहि अछि", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin केँ फेर भेंट करबाक इच्छा नहि अछि", ["Rob"])).toBe(false);
    expect(feedbackOf("ana केँ फेर भेंट करबाक इच्छा नहि अछि").again).toBe(false);
    expect(feedbackOf("फेर ana केँ भेंट करबाक इच्छा नहि अछि").again).toBe(false);
    expect(againDeclineForCounterpart("ana केँ फेर भेंट करबाक इच्छा अछि", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("भाइ केँ फेर भेंट करबाक इच्छा नहि अछि", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("फेर भाइ केँ भेंट करबाक इच्छा नहि अछि", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("बहिन संग फेर गप्प करबाक इच्छा नहि अछि", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["धन्यवाद", "neutral", false],
      ["बहुत धन्यवाद", "neutral", false],
      ["अहाँ केँ बहुत धन्यवाद", "neutral", false],
      ["फेर धन्यवाद", "neutral", false],
      ["शायद फेर भेंट करए चाहैत छी", "neutral", false],
      ["शायद फेर भेंट करब", "neutral", false],
      ["शायद खुशी सँ फेर भेंट करए चाहैत छी", "neutral", false],
      ["शायद ana केँ फेर भेंट करए चाहैत छी", "neutral", false],
      ["निश्चित नहि, फेर भेंट करए चाहैत छी", "neutral", false],
      ["पक्का नहि, फेर भेंट करए चाहैत छी", "neutral", false],
      ["निश्चित नहि, ana केँ फेर भेंट करए चाहैत छी", "neutral", false],
      ["फेर भेंट करए चाहैत छी, मुदा निश्चित नहि", "neutral", false],
      ["निश्चित नहि, फेर गप्प करए चाहैत छी कि नहि चाहैत छी", "neutral", false],
      ["शायद फेर गप्प करए चाहैत छी", "neutral", false],
      ["शायद अहाँ सँ फेर भेंट करए चाहैत छी", "neutral", false],
      ["शायद हुनका सँ फेर गप्प करए चाहैत छी", "neutral", false],
      ["शायद हम अहाँ सँ फेर भेंट करए चाहैत छी", "neutral", false],
      ["निश्चित नहि, अहाँ सँ फेर भेंट करए चाहैत छी", "neutral", false],
      ["शायद साँचो फेर भेंट करए चाहैत छी", "neutral", false],
      ["शायद alpha-beta केँ फेर भेंट करए चाहैत छी", "neutral", false],
      ["निश्चित नहि, मुदा फेर भेंट करए चाहैत छी", "neutral", true],
      ["निश्चित नहि, मुदा ana केँ फेर भेंट करए चाहैत छी", "neutral", true],
      ["कफी बहुत नीक छल", "neutral", false],
      ["कफी बहुत नीक लागल", "neutral", false],
      ["कफी नीक लागल", "neutral", false],
      ["खाना बहुत नीक लागल", "neutral", false],
      ["संगीत बहुत नीक लागल", "neutral", false],
      ["फिल्म बहुत नीक लागल", "neutral", false],
      ["रेस्टोरेंट बहुत नीक लागल", "neutral", false],
      ["मौसम बहुत नीक लागल", "neutral", false],
      ["कफी बहुत मजेदार छल", "neutral", false],
      ["कफी उबाऊ छल", "neutral", false],
      ["खाना बहुत नीक छल", "neutral", false],
      ["फिल्म बहुत नीक छल", "neutral", false],
      ["फिल्म बहुत मजेदार छल", "neutral", false],
      ["फिल्म बहुत उबाऊ छल", "neutral", false],
      ["फिल्म उबाऊ छल", "neutral", false],
      ["संगीत बहुत नीक छल", "neutral", false],
      ["मौसम बहुत नीक छल", "neutral", false],
      ["मौसम बहुत खराब छल", "neutral", false],
      ["कर्मचारी बहुत दयालु छलाह", "neutral", false],
      ["कर्मचारी बहुत अभद्र छलाह", "neutral", false],
      ["भाइ संग फेर गप्प करए चाहैत छी", "neutral", false],
      ["बहिन संग फेर गप्प करए चाहैत छी", "neutral", false],
      ["रेस्टोरेंट बहुत नीक छल", "neutral", false],
      ["रेस्टोरेंट बहुत खराब छल", "neutral", false],
      ["कुर्सी बहुत कठोर छल", "neutral", false],
      ["हम कफी पसिन्न करैत छी", "neutral", false],
      ["हम कफी पसिन्न नहि करैत छी", "neutral", false],
      ["हम संगीत पसिन्न करैत छी", "neutral", false],
      ["संगीत सुनए चाहैत छी", "neutral", false],
      ["फिल्म देखए चाहैत छी", "neutral", false],
      ["फेर फिल्म देखए चाहैत छी", "neutral", false],
      ["भाइ केँ फेर भेंट करए नहि चाहैत छी", "neutral", false],
      ["बहिन केँ फेर भेंट करए नहि चाहैत छी", "neutral", false],
      ["भाइ केँ फेर भेंट करबाक इच्छा नहि अछि", "neutral", false],
      ["बहिन संग फेर गप्प करबाक इच्छा नहि अछि", "neutral", false],
      ["फेर भाइ केँ भेंट करबाक इच्छा नहि अछि", "neutral", false],
      ["फेर फिल्म देखबाक इच्छा नहि अछि", "neutral", false],
      ["बातचीत उबाऊ नहि छल", "neutral", false],
      ["हमरा असहज नहि लागल", "neutral", false],
      ["ओ अभद्र नहि छलाह", "neutral", false],
      ["स्थिति अजीब नहि छल", "neutral", false],
      ["भेंट बहुत खराब नहि छल", "neutral", false],
      ["हमरा थकान लागैत अछि", "neutral", false],
      ["हमरा भूख लागल अछि", "neutral", false],
      ["काल्हि काज अछि", "neutral", false],
      ["काल्हि अहाँ सँ भेंट करब", "neutral", false],
      ["हम घर जा रहल छी", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
