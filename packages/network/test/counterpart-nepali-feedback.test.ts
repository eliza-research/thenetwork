import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Nepali counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "धेरै राम्रो थियो", "धेरै राम्ररी भयो",
      "धेरै रमाइलो थियो", "तपाईंलाई भेटेर खुसी लाग्यो",
      "कुरा गर्न सजिलो थियो", "कुराकानी धेरै राम्रो थियो",
      "हामी राम्ररी मिल्यौं", "हामीसँग धेरै समानता छ",
      "हामी धेरै हाँस्यौं", "उनी धेरै दयालु छन्",
      "उनी धेरै रमाइलो व्यक्ति हुन्", "मलाई सहज लाग्यो",
      "समय छिटो बित्यो", "राम्रो समय बितायौं",
      "भेट धेरै राम्रो थियो", "कुराकानी रमाइलो थियो",
      "कुराकानी सहज थियो", "हामी राम्रो जोडी हौं",
      "उस्तै रुचिहरू छन्", "उसलाई भेटेर खुसी लाग्यो",
      "म धेरै खुसी भएँ", "तपाईंलाई भेटेर धेरै खुसी लाग्यो",
      "उनी धेरै राम्रो व्यक्ति हुन्", "अद्भुत थियो",
      "राम्ररी समय बितायौं",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "हामी मिलेनौं", "साझा केही छैन",
      "कुनै केमिस्ट्री छैन", "हामीबीच केमिस्ट्री छैन",
      "साझा रुचिहरू छैनन्", "कुराकानी राम्रो थिएन",
      "ऊ मेरो टाइप होइन", "मेरो टाइप होइन",
      "मेरो शैली होइन", "मलाई पटक्कै मन परेन",
      "मलाई केही मन परेन", "कुराकानी दिक्कलाग्दो थियो",
      "भेट दिक्कलाग्दो थियो", "दिक्कलाग्दो थियो",
      "मलाई असहज लाग्यो", "वातावरण अनौठो थियो",
      "अवस्था अनौठो थियो", "उनी शिष्ट थिएनन्",
      "उनी अभद्र थिए", "उनी धेरै अभद्र थिए",
      "भेट धेरै नराम्रो थियो", "सामान्य थियो",
      "कुरा गर्न केही थिएन", "कुराकानी सहज थिएन",
      "मलाई तनाव लाग्यो", "मलाई मन परेन",
      "भेट राम्रो थिएन", "उनीसँग कुरा गर्न गाह्रो थियो",
      "कुराकानी धेरै दिक्कलाग्दो थियो", "ऊ मेरो शैली होइन",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "फेरि भेट्न चाहन्छु", "खुसीसाथ फेरि भेट्न चाहन्छु",
      "फेरि कुरा गर्न चाहन्छु", "उसलाई फेरि भेट्न चाहन्छु",
      "ana लाई फेरि भेट्न चाहन्छु", "ana maria लाई फेरि भेट्न चाहन्छु",
      "साँच्चै फेरि भेट्न चाहन्छु", "फेरि भेटौँला",
      "अर्को पटक खुसीसाथ भेट्न चाहन्छु", "तपाईंलाई फेरि भेट्न चाहन्छु",
      "anaसँग फेरि कुरा गर्न चाहन्छु", "म फेरि भेट्न चाहन्छु",
      "फेरि भेट्न मन छ", "म ana लाई फेरि भेट्न चाहन्छु",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "फेरि भेट्न चाहन्न", "फेरि पनि भेट्न चाहन्न",
      "फेरि कुरा गर्न चाहन्न", "उसलाई फेरि भेट्न चाहन्न",
      "तपाईंलाई फेरि भेट्न चाहन्न", "एक पटक नै पुग्यो",
      "मलाई एक पटक नै पुग्यो", "फेरि भेट्ने योजना छैन",
      "उनीसँग फेरि कुरा गर्न चाहन्न", "फेरि  भेट्न चाहन्न",
      "फेरि कुरा गर्न मन छैन", "फेरि भेट्न मन छैन",
      "म फेरि भेट्न चाहन्न", "हामी फेरि भेट्छौं जस्तो लाग्दैन",
      "दोस्रो भेट चाहिँदैन", "अर्को भेट चाहिँदैन",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana लाई फेरि भेट्न चाहन्न", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana लाई फेरि भेट्न चाहन्न", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko लाई फेरि भेट्न चाहन्न", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("फेरि ana लाई भेट्न चाहन्न", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("anaसँग फेरि कुरा गर्न चाहन्न", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria लाई फेरि भेट्न चाहन्न", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria लाई फेरि भेट्न चाहन्न", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria लाई फेरि पनि भेट्न चाहन्न", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("josé लाई फेरि भेट्न चाहन्न", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("josé लाई फेरि भेट्न चाहन्न", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("josé लाई फेरि भेट्न चाहन्न", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robin लाई फेरि भेट्न चाहन्न", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin लाई फेरि भेट्न चाहन्न", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jon लाई फेरि भेट्न चाहन्न", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ana लाई फेरि भेट्न चाहन्छु", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("फेरि फिल्म हेर्न चाहन्छु", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("दाजुलाई फेरि भेट्न चाहन्न", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("तपाईंलाई फेरि भेट्न चाहन्न", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("marko लाई फेरि भेट्न चाहन्न", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("minh लाई फेरि भेट्न चाहन्न", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("minhसँग फेरि कुरा गर्न चाहन्न", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("सायद ana लाई फेरि भेट्न चाहन्छु", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("दिदीलाई फेरि भेट्न चाहन्न", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("श्री ana लाई फेरि भेट्न चाहन्न", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["धन्यवाद", "neutral", false],
      ["धेरै धन्यवाद", "neutral", false],
      ["तपाईंलाई धेरै धन्यवाद", "neutral", false],
      ["फेरि धन्यवाद", "neutral", false],
      ["सायद फेरि भेट्न चाहन्छु", "neutral", false],
      ["सायद फेरि भेटौँला", "neutral", false],
      ["सायद खुसीसाथ फेरि भेट्न चाहन्छु", "neutral", false],
      ["सायद ana लाई फेरि भेट्न चाहन्छु", "neutral", false],
      ["निश्चित छैन, फेरि भेट्न चाहन्छु", "neutral", false],
      ["निश्चित छैन फेरि भेट्न चाहन्छु", "neutral", false],
      ["निश्चित छैन, ana लाई फेरि भेट्न चाहन्छु", "neutral", false],
      ["फेरि भेट्न चाहन्छु, तर निश्चित छैन", "neutral", false],
      ["निश्चित छैन, फेरि कुरा गर्न चाहन्छु कि चाहन्न", "neutral", false],
      ["सायद फेरि कुरा गर्न चाहन्छु", "neutral", false],
      ["निश्चित छैन, तर फेरि भेट्न चाहन्छु", "neutral", true],
      ["निश्चित छैन, तर ana लाई फेरि भेट्न चाहन्छु", "neutral", true],
      ["कफी धेरै राम्रो थियो", "neutral", false],
      ["खाना धेरै राम्रो थियो", "neutral", false],
      ["फिल्म धेरै राम्रो थियो", "neutral", false],
      ["फिल्म दिक्कलाग्दो थियो", "neutral", false],
      ["फिल्म धेरै रमाइलो थियो", "neutral", false],
      ["फिल्म धेरै दिक्कलाग्दो थियो", "neutral", false],
      ["संगीत धेरै राम्रो थियो", "neutral", false],
      ["मौसम धेरै राम्रो थियो", "neutral", false],
      ["मौसम धेरै नराम्रो थियो", "neutral", false],
      ["कर्मचारीहरू धेरै दयालु थिए", "neutral", false],
      ["कर्मचारीहरू धेरै अभद्र थिए", "neutral", false],
      ["दाजुसँग फेरि कुरा गर्न चाहन्छु", "neutral", false],
      ["भाइसँग फेरि कुरा गर्न चाहन्छु", "neutral", false],
      ["रेस्टुरेन्ट धेरै राम्रो थियो", "neutral", false],
      ["रेस्टुरेन्ट धेरै नराम्रो थियो", "neutral", false],
      ["कुर्सी धेरै कडा थियो", "neutral", false],
      ["मलाई कफी मन पर्छ", "neutral", false],
      ["मलाई कफी मन पर्दैन", "neutral", false],
      ["मलाई संगीत मन पर्छ", "neutral", false],
      ["संगीत सुन्न मन पर्छ", "neutral", false],
      ["फिल्म हेर्न मन पर्छ", "neutral", false],
      ["फेरि फिल्म हेर्न चाहन्छु", "neutral", false],
      ["दाजुलाई फेरि भेट्न चाहन्न", "neutral", false],
      ["दिदीलाई फेरि भेट्न चाहन्न", "neutral", false],
      ["कुराकानी दिक्कलाग्दो थिएन", "neutral", false],
      ["मलाई असहज लागेन", "neutral", false],
      ["उनी अभद्र थिएनन्", "neutral", false],
      ["अवस्था अनौठो थिएन", "neutral", false],
      ["भेट धेरै नराम्रो थिएन", "neutral", false],
      ["म थाकेको छु", "neutral", false],
      ["मलाई भोक लागेको छ", "neutral", false],
      ["भोलि काम छ", "neutral", false],
      ["भोलि तपाईंलाई भेट्छु", "neutral", false],
      ["म घर जाँदै छु", "neutral", false],
      ["आज पानी परिरहेको छ", "neutral", false],
      ["भोलि फेरि काम छ", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
