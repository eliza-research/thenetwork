import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Bhojpuri counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "मुलाकात बहुत बढ़िया रहल", "बातचीत बहुत बढ़िया रहल",
      "मुलाकात बहुत खास रहल", "सब बढ़िया रहल",
      "हमनी के सुर मिल गइल", "हमनी के आपस में खूब जमल",
      "मुलाकात से मन खुश हो गइल", "उनसे बात करे में आसानी भइल",
      "बातचीत आसान रहल", "बात करके बहुत नीमन लागल",
      "हमनी के बहुत मज़ा आइल", "हमरा बहुत मज़ा आइल",
      "बहुत मज़ा आइल", "बातचीत में मज़ा आइल",
      "हमनी के बहुत हँसी-मज़ाक भइल", "साथे समय बहुत नीमन बीतल",
      "समय बहुत नीमन बीतल", "मुलाकात नीमन रहल",
      "हमनी के बातचीत बहुत नीमन रहल", "बहुत नीमन लागल",
      "ऊ बहुत नीमन बाड़न", "ऊ बहुत नीमन बाड़ी",
      "ऊ बहुत हँसमुख बाड़न", "ऊ बहुत समझदार बाड़न",
      "ऊ बहुत मिलनसार बाड़ी", "ऊ हमरा बहुत पसन पड़लन",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "हमनी में कुछो साझे नइखे", "हमनी में कुछो मिलत-जुलत नइखे",
      "हमनी के बीच कुछु साझे ना रहल", "कवनो तालमेल नइखे",
      "कवनो जुड़ाव महसूस ना भइल", "हमनी के बात ना बनल",
      "कवनो बात ना बनल", "ऊ हमरा टाइप के नइखन",
      "ऊ हमरा टाइप के नइखी", "हमरा मज़ा ना आइल",
      "बातचीत में मज़ा ना आइल", "ऊ हमरा पसन ना पड़लन",
      "ऊ हमरा पसन ना पड़ली", "मन ना लागल",
      "ऊ बदतमीज़ रहलन", "ऊ बदतमीज़ रहली",
      "मुलाकात बढ़िया ना रहल", "मुलाकात नीमन ना रहल",
      "हमरा बेचैनी भइल", "हमरा असहज लागल",
      "मन बेचैन रहल", "मुलाकात बहुत खराब रहल",
      "सब कुछ बहुत खराब रहल", "बातचीत बहुत उबाऊ रहल",
      "मुलाकात बहुत उबाऊ रहल", "ऊ बहुत उबाऊ रहलन",
      "बातचीत ना जमल", "माहौल अजीब रहल",
      "बस ठीक-ठाक रहल",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "हम फेर मिले के चाहत बानी", "हमरा फेर मिले के मन बा",
      "फेर मिले के मन बा", "हम रउआ से फेर मिले के चाहत बानी",
      "हम तहरा से फेर मिले के चाहत बानी", "हम ana से फेर मिले के चाहत बानी",
      "हम ana maria से फेर मिले के चाहत बानी", "हम फेर ana से मिले के चाहत बानी",
      "हम ana के फेर देखल चाहत बानी", "आशा बा कि फेर भेंट होई",
      "फेर भेंट होखे", "हम फेर बात करे के चाहत बानी",
      "हम alpha-beta से फेर मिले के चाहत बानी",
      "बहुत मज़ा आइल, हम फेर मिले के चाहत बानी",
      "मुलाकात बहुत बढ़िया रहल, हम फेर मिले के चाहत बानी",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "हमरा फेर मिले के मन नइखे", "हमरा फेर मिले के कवनो मन नइखे",
      "हमरा फेर भेंट करे के मन नइखे", "हम फेर ना मिलब",
      "हम फेर मिलल नइखीं चाहत", "हम रउआ से फेर ना मिलब",
      "हम तहरा से फेर ना मिलब", "फेर मिले के जरूरत नइखे",
      "एके बेर काफी बा", "एक बेर काफी बा",
      "हमरा  फेर मिले के मन नइखे",
      "मुलाकात नीमन रहल बाकिर हमरा फेर मिले के मन नइखे",
      "बहुत मज़ा आइल बाकिर हम फेर ना मिलब",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("हमरा ana से फेर मिले के मन नइखे", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("हमरा ana से फेर मिले के मन नइखे", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("हमरा marko से फेर मिले के मन नइखे", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("हम ana से फेर ना मिलब", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("हम फेर ana से ना मिलब", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("हम ana के फेर ना देखब", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("हम ana के फेर ना देखब", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("हमरा ana से फेर भेंट करे के मन नइखे", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("हमरा ana maria से फेर मिले के मन नइखे", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("हमरा ana maria से फेर मिले के मन नइखे", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("हमरा josé से फेर मिले के मन नइखे", ["Jos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("हमरा josé से फेर मिले के मन नइखे", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("हमरा jose\u0301 से फेर मिले के मन नइखे", ["Jos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("हमरा robin से फेर मिले के मन नइखे", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("हमरा robin से फेर मिले के मन नइखे", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("हमरा jon से फेर मिले के मन नइखे", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("हम ana से फेर मिले के चाहत बानी", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("हम फिल्म फेर देखे के चाहत बानी", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("हमरा हमार भाई से फेर मिले के मन नइखे", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("हम रउआ से फेर ना मिलब", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("हमरा marko से फेर मिले के मन नइखे", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("हमरा पक्का नइखे, हम ana से फेर मिले के चाहत बानी", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("हमरा alpha-beta से फेर मिले के मन नइखे", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("हमरा alpha-beta से फेर मिले के मन नइखे", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("हमरा alpha-beta से फेर मिले के मन नइखे", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("हम alpha-beta से फेर ना मिलब", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("हम alpha-beta से फेर ना मिलब", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("हम ana maria से फेर ना मिलब", ["Ana Maria"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["बहुत धन्यवाद", "neutral", false],
      ["बहुत-बहुत धन्यवाद", "neutral", false],
      ["रउआ के बहुत धन्यवाद", "neutral", false],
      ["फेर से धन्यवाद", "neutral", false],
      ["हमरा पक्का नइखे, हम फेर मिले के चाहत बानी", "neutral", false],
      ["शायद फेर भेंट होई", "neutral", false],
      ["शायद, हम फेर मिले के चाहत बानी", "neutral", false],
      ["हमरा पक्का नइखे फेर मिले के बारे में", "neutral", false],
      ["हमरा पक्का नइखे, हम ana से फेर मिले के चाहत बानी", "neutral", false],
      ["हम फेर मिले के चाहत बानी, बाकिर हमरा पक्का नइखे", "neutral", false],
      ["हमरा पक्का नइखे बाकिर हम फेर मिले के चाहत बानी", "neutral", true],
      ["हमरा पक्का नइखे बाकिर हम ana से फेर मिले के चाहत बानी", "neutral", true],
      ["फिल्म बहुत बढ़िया रहल", "neutral", false],
      ["फिल्म बहुत उबाऊ रहल", "neutral", false],
      ["कॉफी नीमन रहल", "neutral", false],
      ["कॉफी खराब रहल", "neutral", false],
      ["खाना बढ़िया रहल", "neutral", false],
      ["गाना बहुत बढ़िया रहल", "neutral", false],
      ["मौसम खराब रहल", "neutral", false],
      ["जगह नीमन रहल", "neutral", false],
      ["कर्मचारी नीमन रहलन", "neutral", false],
      ["कर्मचारी बदतमीज़ रहलन", "neutral", false],
      ["कुर्सी बहुत कड़ा रहल", "neutral", false],
      ["हमरा कॉफी पसन पड़ल", "neutral", false],
      ["हमरा कॉफी पसन ना पड़ल", "neutral", false],
      ["हमरा फिल्म पसन पड़ल", "neutral", false],
      ["हमरा गाना पसन पड़ल", "neutral", false],
      ["हम फिल्म फेर देखे के चाहत बानी", "neutral", false],
      ["हम हमार भाई से फेर मिले के चाहत बानी", "neutral", false],
      ["हम हमार बहिन से फेर मिले के चाहत बानी", "neutral", false],
      ["हमरा हमार भाई से फेर मिले के मन नइखे", "neutral", false],
      ["हम हमार बहिन से फेर ना मिलब", "neutral", false],
      ["मुलाकात उबाऊ ना रहल", "neutral", false],
      ["माहौल अजीब ना रहल", "neutral", false],
      ["ऊ बदतमीज़ ना रहलन", "neutral", false],
      ["मुलाकात खराब ना रहल", "neutral", false],
      ["हम थाक गइल बानी", "neutral", false],
      ["हमरा भूख लागल बा", "neutral", false],
      ["काल्ह काम बा", "neutral", false],
      ["काल्ह भेंट होई", "neutral", false],
      ["हमरा फिल्म पसन ना पड़ल", "neutral", false],
      ["मौसम नीमन रहल", "neutral", false],
      ["हमरा खाना पसन पड़ल", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
